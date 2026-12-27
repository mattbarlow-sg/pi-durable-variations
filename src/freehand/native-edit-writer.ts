/**
 * One conversation's `transcript.json`, kept in step with Pi's history the way upstream FreeHand
 * keeps its file in step with its list of items (`runtime/agent.py`, named by function below).
 *
 * Upstream's loop does four things around every model call, and this does the same four on Pi's
 * records: take the file back when it changed (`load_transcript_if_edited`), tell the model what the
 * harness has to say (`flush_notes`), add the status line (`status_line`), and write the file so that
 * it is exactly what the next call sends (`save_transcript`). An edit becomes Pi context edits on the
 * entries the changed messages came from, so the first records stay as they were written and a fork
 * made before the edit still sees the old context.
 *
 * Nothing here refuses work. A file that does not load is said in a note and the previous transcript
 * is used; a step a crash cut short is done again by the next call, which finds what the first left.
 */
import type { Context } from '@earendil-works/chord/context';
import type { AssistantMessage, Message, UserMessage } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  defineDoc,
  UsageDoc,
  type ContextEdit,
  type ContextView,
  type Conversation,
  type EntryDraft,
  type EntryId,
  type EntryRecord,
  type Harness,
  type SubmissionId,
} from '@earendil-works/pi-durable';
import { NATIVE_METER } from '../usage.js';
import { canonical } from './json.js';
import {
  encodeTranscript,
  normalizeItems,
  parseTranscript,
  renderTranscript,
  TranscriptLoadError,
  type Origin,
} from './native-edit-compiler.js';
import { byteHash, readNativeFile, TRANSCRIPT_FILE, writeNativeFile, type TranscriptLinks } from './native-export-file.js';
import {
  effortRejected,
  overflow,
  estimateTokens,
  IMAGE_REMOVED,
  imageRejected,
  modelFailure,
  NOTES,
  reasoningRejected,
  rejectsTranscriptEdit,
  statusLine,
} from './upstream.js';

/** An adopted edit of the file, or a file that did not load (`data.outcome`). */
export const NATIVE_EDIT = 'pi-freehand.native-edit';
/** Harness notes, as one message. */
export const NATIVE_NOTE = 'pi-freehand.native-note';
/** What a refused request made the harness put back or take out. */
export const NATIVE_RECOVERY = 'pi-freehand.native-recovery';

/** Upstream's three moments an edit is found at. */
export type When = 'before the call' | 'mid-turn' | 'between turns';
export type WriterCheckpoint = 'committed' | 'before-rename' | 'after-rename';

type State = {
  /** The entry the file on disk shows the context at, and that context's head. */
  base: EntryId | null;
  head: EntryId | null;
  /** The file's bytes as last written or last looked at (`transcript_sha`). */
  sha: string;
  /** The entry a write of the file is owed for: set with the entries, cleared with the write. */
  pending: EntryId | null;
  /** The first adopted edit no answer has accepted yet (`edited_pending`). */
  edit: EntryId | null;
  /** Notes for the next call (`notes`). */
  notes: string[];
  turn: number;
  started: number;
  /** The answer the last status line was written for, so a repeated boundary adds none. */
  boundary: EntryId | null;
  /** The error of the last model call, until a call succeeds or the error is looked at. */
  failure: string | null;
  /** The first input of the run last seen, to know a new run and how the last one ended. */
  run: SubmissionId | null;
  /** Answers in a row that the output limit cut. */
  cuts: number;
};
const initial = (): State => ({
  base: null,
  head: null,
  sha: '',
  pending: null,
  edit: null,
  notes: [],
  turn: 0,
  started: 0,
  boundary: null,
  failure: null,
  run: null,
  cuts: 0,
});
/** A fork starts its own file, clock and count: what it inherits is the history, not the session. */
export const TranscriptState = defineDoc<State>({
  kind: 'pi-freehand.native-transcript',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial,
  checkpointWhen: () => true,
});

/** A note is a user message that starts with `[harness] `; the Responses APIs get it as a developer message. */
const note = (text: string, timestamp: number): UserMessage => ({ role: 'user', content: text, timestamp });

/** `last_context_tokens`: the real input of a request, from the answer to it. */
const requestTokens = (m: AssistantMessage) => m.usage.input + m.usage.cacheRead + m.usage.cacheWrite;
const lastAssistant = (messages: readonly Message[]) =>
  messages.findLast((m): m is AssistantMessage => m.role === 'assistant');

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** `_image_message`: a message of the person's that holds an image, with or without text, and nothing else. */
const imageMessage = (m: Message) =>
  m.role === 'user' &&
  typeof m.content !== 'string' &&
  m.content.some((part) => part.type === 'image') &&
  m.content.every((part) => part.type === 'image' || part.type === 'text');

export class Transcript {
  private line: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly h: Harness,
    readonly c: Conversation,
    readonly path: string,
    private readonly models: Pick<Models, 'getModel'>,
    private readonly checkpoint?: (point: WriterCheckpoint) => void,
    private readonly links: TranscriptLinks = 'follow',
    /** `context_window`: whether the status line names the model's window. A headless run names none. */
    private readonly showWindow = true,
  ) {}

  /** One step at a time: a hook of the run and a call of the host never work on the file together. */
  private alone<T>(work: () => Promise<T>): Promise<T> {
    const next = this.line.then(work, work);
    this.line = next.catch(() => undefined);
    return next;
  }
  private async state(ctx: Context): Promise<State> {
    return (await this.h.snapshot(TranscriptState, this.c.id, ctx)) ?? initial();
  }
  private change(ctx: Context, change: (state: State) => void) {
    return this.c.commit(async (tx) => change(await tx.doc(TranscriptState, this.c.id)), ctx);
  }
  private latest(ctx: Context) {
    return this.c.commit((tx) => tx.latestEntryId(this.c.id), ctx);
  }
  private async entry(ctx: Context, id: EntryId): Promise<EntryRecord | undefined> {
    return (await this.c.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, ctx)).items[0];
  }
  private async read(): Promise<{ sha: string; bytes?: Buffer; problem?: string } | undefined> {
    try {
      const bytes = await readNativeFile(this.path, this.links);
      return bytes && { sha: byteHash(bytes), bytes };
    } catch (error) {
      const problem = message(error);
      return { sha: `unreadable:${problem}`, problem };
    }
  }

  /** `save_transcript`, the half a crash can separate from its record: the file for `at`, then the record of it. */
  private async write(ctx: Context, at: EntryId) {
    const view = await this.c.context(ctx, { at });
    const text = encodeTranscript(renderTranscript(view).items);
    await writeNativeFile(this.path, text, this.checkpoint);
    const sha = byteHash(text);
    await this.change(ctx, (state) => {
      if (state.pending !== at) return;
      state.base = at;
      state.head = view.head?.id ?? null;
      state.sha = sha;
      state.pending = null;
    });
  }
  /** A write that was owed when the process stopped: either it happened and only its record is missing, or it did not. */
  private async settle(ctx: Context): Promise<State> {
    const state = await this.state(ctx);
    const at = state.pending;
    if (at === null) return state;
    const file = await this.read();
    let written: { head: EntryId | null; sha: string } | undefined;
    if (file?.bytes && file.sha !== state.sha) {
      const view = await this.c.context(ctx, { at });
      if (byteHash(encodeTranscript(renderTranscript(view).items)) === file.sha)
        written = { head: view.head?.id ?? null, sha: file.sha };
    }
    await this.change(ctx, (s) => {
      if (s.pending !== at) return;
      if (written) Object.assign(s, { base: at, ...written });
      s.pending = null;
    });
    return this.state(ctx);
  }

  /** Where an assistant message the model wrote from nothing is said to come from. */
  private async origin(ctx: Context, view: ContextView): Promise<Origin> {
    const last = lastAssistant(view.messages);
    if (last) return { api: last.api, provider: last.provider, model: last.model };
    const model = (await this.c.agent(ctx)).model;
    const known = model && this.models.getModel(model.provider, model.modelId);
    return { api: known?.api ?? 'openai-responses', provider: model?.provider ?? 'openai', model: model?.modelId ?? '' };
  }

  /**
   * The top of upstream's loop, and its end of a round. Takes an edited file, tells the notes, adds the
   * status line when `boundary` names the answer a turn ended with, and writes the file. Returns whether
   * the context changed, so that the caller of a request in flight sends the new one.
   */
  sync(ctx: Context, when: When, boundary?: { answer: EntryId }): Promise<boolean> {
    return this.alone(async () => {
      const state = await this.settle(ctx);
      const latest = await this.latest(ctx);
      if (latest === undefined) return false;
      const now = Date.now();
      const drafts: EntryDraft[] = [];
      const notes = [...state.notes];
      // load_transcript_if_edited
      const file = await this.read();
      const changed = file !== undefined && file.sha !== state.sha;
      let adopted = false;
      if (changed) {
        try {
          if (file.problem !== undefined) throw new TranscriptLoadError(file.problem);
          const raw = parseTranscript(file.bytes!);
          const view = await this.c.context(ctx, { at: latest });
          // The file shows a context that a compaction or a reset has since replaced: putting it back
          // would undo that, and what upstream writes after compacting is the compacted transcript.
          if (state.base !== null && (view.head?.id ?? null) !== state.head)
            throw new TranscriptLoadError('the context was replaced since this file was written');
          const shown = renderTranscript(view, state.base ?? latest);
          const next = normalizeItems(raw, await this.origin(ctx, view), now);
          // An edit made during the turn that only adds images to the end, the way the prompt says to view
          // one: they follow the turn's own output, which keeps the prefix the model's reasoning was made on.
          const added = next.slice(shown.items.length);
          const viewing =
            when === 'mid-turn' &&
            added.length > 0 &&
            added.every(imageMessage) &&
            shown.items.every((m, i) => canonical(m) === canonical(next[i]!));
          const { edits, extra } = viewing ? { edits: [], extra: added } : shown.compile(next);
          const last = lastAssistant(view.messages);
          const tokens = estimateTokens(last ? requestTokens(last) : 0, shown.items, next);
          drafts.push({
            kind: NATIVE_EDIT,
            ...(edits.length ? { edits } : {}),
            ...(extra.length ? { model: extra } : {}),
            data: {
              when,
              outcome: 'accepted',
              itemsBefore: shown.items.length,
              itemsAfter: next.length,
              tail: shown.tail,
              bytesAfter: file.bytes!.length,
              tokensBefore: last ? requestTokens(last) : null,
              tokensAfterEstimate: tokens.estimate,
              imagesBefore: tokens.imagesBefore,
              imagesAfter: tokens.imagesAfter,
            },
          });
          notes.push(NOTES.loaded(TRANSCRIPT_FILE, shown.items.length, next.length, viewing ? 0 : shown.tail));
          adopted = true;
        } catch (error) {
          if (!(error instanceof TranscriptLoadError)) throw error;
          drafts.push({ kind: NATIVE_EDIT, data: { when, outcome: 'invalid-kept', diagnostic: error.message } });
          notes.push(NOTES.notLoaded(TRANSCRIPT_FILE, error.message));
        }
      }
      // flush_notes
      if (notes.length) drafts.push({ kind: NATIVE_NOTE, model: [note(notes.join('\n'), now)] });
      const answer = boundary && boundary.answer !== state.boundary ? await this.entry(ctx, boundary.answer) : undefined;
      const answered = answer?.model?.find((m): m is AssistantMessage => m.role === 'assistant');
      if (!drafts.length && !answered && latest === state.base && file !== undefined && state.started) return false;

      const done = await this.c.commit(async (tx) => {
        const s = await tx.doc(TranscriptState, this.c.id);
        const usage = await tx.doc(UsageDoc, this.c.id);
        let end = await tx.latestEntryId(this.c.id);
        if (s.sha !== state.sha || s.base !== state.base) throw new Error('The transcript changed while it was read');
        if (!s.started) s.started = now;
        let count = 0;
        for (const draft of drafts) {
          const entry = await tx.appendEntry(this.c.id, draft);
          if (draft.kind === NATIVE_EDIT && adopted) s.edit ??= entry.id;
          end = entry.id;
          count++;
        }
        if (changed) s.sha = file.sha;
        s.notes = [];
        if (answered && boundary) {
          // status_line
          s.turn += 1;
          s.boundary = boundary.answer;
          let input = 0,
            cached = 0,
            output = 0,
            cost = 0,
            priced = true,
            reported = true;
          for (const [key, spent] of Object.entries(usage.models)) {
            input += spent.input + spent.cacheRead + spent.cacheWrite;
            cached += spent.cacheRead;
            output += spent.output;
            cost += spent.cost.total;
            if (spent.cost.totalFromProvider === true) continue;
            reported = false;
            const cut = key.indexOf('/');
            const model = this.models.getModel(key.slice(0, cut), key.slice(cut + 1));
            if (!model || !Object.values(model.cost).some((v) => typeof v === 'number' && v > 0)) priced = false;
          }
          const model = this.models.getModel(answered.provider, answered.model);
          const window = this.showWindow && model && model.contextWindow > 0 ? model.contextWindow : null;
          const context = requestTokens(answered);
          const elapsedMs = Math.max(0, now - s.started);
          const text = statusLine({
            turn: s.turn,
            lastContextTokens: context,
            contextWindow: window,
            inputTokens: input,
            cachedTokens: cached,
            outputTokens: output,
            costUsd: priced ? cost : null,
            elapsedMs,
          });
          const entry = await tx.appendEntry(this.c.id, {
            kind: NATIVE_METER,
            model: [note(text, now)],
            data: {
              turn: s.turn,
              assistant: boundary.answer,
              contextEstimate: context,
              window,
              input,
              cached,
              output,
              cost: priced ? cost : null,
              costEstimated: !reported,
              elapsedMs,
              line: text,
            },
          });
          end = entry.id;
          count++;
        }
        // The file is owed whenever it does not show the newest entry, or is not there.
        if (end !== undefined && (end !== s.base || file === undefined)) s.pending = end;
        return { owed: s.pending, appended: count > 0 };
      }, ctx);
      this.checkpoint?.('committed');
      if (done.owed !== null) await this.write(ctx, done.owed);
      return done.appended;
    });
  }

  /** A note for the next call. */
  tell(ctx: Context, text: string): Promise<void> {
    return this.alone(() => this.change(ctx, (state) => void state.notes.push(text)));
  }

  /**
   * A run's first request. `interrupted`: when the run before this one was stopped by the person, the
   * model is told so, as upstream tells it, whoever stopped it and through whichever host.
   */
  begin(ctx: Context, first: SubmissionId | null): Promise<void> {
    return this.alone(async () => {
      const state = await this.state(ctx);
      if (first === null || state.run === first) return;
      let stopped = false;
      if (state.run !== null) {
        const before = await (await this.h.submission(state.run, ctx))?.status(ctx);
        stopped = before?.status === 'unanswered' && before.reason === 'aborted';
      }
      await this.change(ctx, (s) => {
        s.run = first;
        if (stopped) s.notes.push(NOTES.interrupted);
      });
    });
  }

  /** Every answer of the model, good or not. A good one accepts what was sent (`edited_pending = False`). */
  responded(ctx: Context, answer: AssistantMessage): Promise<void> {
    return this.alone(async () => {
      const state = await this.state(ctx);
      const failure = answer.stopReason === 'error' ? (answer.errorMessage ?? '') : null;
      const cuts = answer.stopReason === 'length' ? state.cuts + 1 : 0;
      const edit = failure === null ? null : state.edit;
      if (state.failure === failure && state.cuts === cuts && state.edit === edit) return;
      await this.change(ctx, (s) => {
        s.failure = failure;
        s.cuts = cuts;
        s.edit = edit;
      });
    });
  }
  /** How many answers in a row the output limit has cut. */
  async cuts(ctx: Context): Promise<number> {
    return (await this.state(ctx)).cuts;
  }

  /**
   * `run_turn`, the branches after a failed model call, in upstream's order. Changes the transcript so
   * that the same request can be made again, and returns whether it did; a failure it can do nothing
   * about is left to whoever reads the run's error. Each failure is looked at once.
   *
   * Upstream puts its last accepted file back and, after it, the items of the turn the edit was made in
   * (`_edit_tail`). Here only the edit is undone, which leaves the same: the turn's own records were
   * never the model's to write, so they stay.
   */
  repair(ctx: Context): Promise<boolean> {
    return this.alone(async () => {
      const state = await this.settle(ctx);
      if (state.failure === null) return false;
      const failure = modelFailure(state.failure);
      const latest = await this.latest(ctx);
      let edits: ContextEdit[] = [];
      let said: string | undefined;
      let outcome: 'reverted' | 'images-removed' | 'reasoning-removed' | undefined;
      // `run_turn` looks for an overflow before anything else it could repair, and repairs nothing for one: the
      // context is made to fit (Pi's compaction, where the host has it on) or the run ends with the error.
      if (latest !== undefined && !effortRejected(failure) && !overflow(failure)) {
        const view = await this.c.context(ctx, { at: latest });
        if (state.edit !== null && rejectsTranscriptEdit(failure)) {
          edits = await this.undo(ctx, state.edit, latest);
          outcome = 'reverted';
          said = NOTES.rejected(
            failure.status === 400 || failure.status === 422 ? `HTTP ${failure.status}` : 'stream validation',
            failure.body,
          );
        }
        if (!outcome && imageRejected(failure)) {
          edits = rewrite(view, (m) => {
            if ((m.role !== 'user' && m.role !== 'toolResult') || typeof m.content === 'string') return m;
            if (!m.content.some((part) => part.type === 'image')) return m;
            const content = m.content.map((part) =>
              part.type === 'image' ? { type: 'text' as const, text: IMAGE_REMOVED } : part,
            );
            return { ...m, content } as Message;
          });
          if (edits.length) {
            outcome = 'images-removed';
            // A rejection inside a stream is repaired without a word, as upstream repairs it.
            if (failure.status === 400 || failure.status === 422) said = NOTES.imagesRemoved(failure.status, failure.body);
          }
        }
        if (!outcome && reasoningRejected(failure)) {
          edits = rewrite(view, (m) => {
            if (m.role !== 'assistant' || !m.content.some((part) => part.type === 'thinking')) return m;
            const content = m.content.filter((part) => part.type !== 'thinking');
            return content.length ? { ...m, content } : undefined;
          });
          if (edits.length) {
            outcome = 'reasoning-removed';
            said = NOTES.reasoningRemoved(failure.body);
          }
        }
      }
      await this.c.commit(async (tx) => {
        const s = await tx.doc(TranscriptState, this.c.id);
        if (s.failure !== state.failure) return;
        s.failure = null;
        if (!outcome) return;
        const entry = await tx.appendEntry(this.c.id, {
          kind: NATIVE_RECOVERY,
          ...(edits.length ? { edits } : {}),
          data: { outcome, status: failure.status, error: failure.body.slice(0, 1500) },
        });
        if (outcome === 'reverted') s.edit = null;
        if (said !== undefined) s.notes.push(said);
      }, ctx);
      return outcome !== undefined;
    });
  }
  /** What every entry changed since `from` contributed before it: the edits that put the last accepted transcript back. */
  private async undo(ctx: Context, from: EntryId, latest: EntryId): Promise<ContextEdit[]> {
    const targets = new Set<EntryId>();
    let cursor;
    do {
      const page = await this.c.entries({ minEntryId: from, maxEntryId: latest, order: 'ascending' }, 128, cursor, ctx);
      for (const row of page.items) {
        if (row.kind !== NATIVE_EDIT || row.conversationId !== this.c.id) continue;
        for (const edit of row.edits ?? []) targets.add(edit.target);
        if (row.model?.length) targets.add(row.id);
      }
      cursor = page.next;
    } while (cursor !== undefined);
    const previous = (await this.c.entries({ maxEntryId: (from - 1) as EntryId, order: 'descending' }, 1, undefined, ctx))
      .items[0];
    const before = previous && (await this.c.context(ctx, { at: previous.id }));
    return [...targets]
      .sort((a, b) => a - b)
      .map((target): ContextEdit => {
        const at = before ? before.entries.findIndex((entry) => entry.id === target) : -1;
        const messages = at < 0 ? [] : before!.contributions[at]!;
        return messages.length ? { target, action: 'replace', messages: [...messages] } : { target, action: 'omit' };
      });
  }
}

/** The edits that make every message of the view `change(message)`; an entry of system messages is not touched. */
function rewrite(view: ContextView, change: (message: Message) => Message | undefined): ContextEdit[] {
  return view.entries.flatMap((entry, i): ContextEdit[] => {
    const messages = view.contributions[i]!;
    if (!messages.length || messages.some((m) => m.role === 'system')) return [];
    const next = messages.map(change);
    if (next.every((m, k) => m === messages[k])) return [];
    const kept = next.filter((m): m is Message => m !== undefined);
    return kept.length ? [{ target: entry.id, action: 'replace', messages: kept }] : [{ target: entry.id, action: 'omit' }];
  });
}
