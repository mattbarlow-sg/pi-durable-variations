/**
 * What a person's host asks of a conversation: a message, a continue, the work still running.
 * The turn itself is Pi's run with the scheduler's hooks; this is upstream's `submit` around it.
 */
import type { Context } from '@earendil-works/chord/context';
import {
  ConversationBusy,
  defineDoc,
  defineDocFamily,
  LiveDoc,
  type CompactionResult,
  type Conversation,
  type ConversationCreateOptions,
  type ConversationId,
  type EntryId,
  type Harness,
  type SubmissionId,
} from '@earendil-works/pi-durable';
import type { Transcript } from './native-edit-writer.js';
import { fingerprint } from './json.js';

/** `source`: what the person wrote, when the text the model gets only tells of it (the RLM loop). */
type Action = { kind: 'input'; text: string; source?: string } | { kind: 'continue' };
/** The newest work this host admitted on the conversation. A fork starts without any: it inherits history, not work. */
const Head = defineDoc<{ id: SubmissionId | null }>({
  kind: 'pi-freehand.native-admission-head',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ id: null }),
  checkpointWhen: () => true,
});
/** A request ID and what it asked, so the same request sent twice is one request. */
const Requests = defineDocFamily<{ id: SubmissionId | null; hash: string }, null>({
  kind: 'pi-freehand.native-request',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  family: true,
  initial: () => ({ id: null, hash: '' }),
  checkpointWhen: () => true,
});
function validateKey(key: string) {
  if (!key.trim() || key.length > 256) throw new Error('Expected a nonempty request ID of at most 256 characters');
}

export class NativeAdmission {
  constructor(
    private readonly h: Harness,
    private readonly transcript: (id: ConversationId, ctx: Context) => Promise<Transcript>,
  ) {}
  private async conversation(ctx: Context, id: number) {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Expected a positive native conversation ID');
    const c = await this.h.conversation(id as ConversationId, ctx);
    if (!c) throw new Error(`Unknown native conversation ${id}`);
    return c;
  }
  private async busy(ctx: Context, c: Conversation) {
    const live = await this.h.snapshot(LiveDoc, c.id, ctx);
    return live?.run !== undefined;
  }
  async fork(
    ctx: Context,
    cid: number,
    at: number,
    options: ConversationCreateOptions = { ownership: { kind: 'ownerless' } },
  ) {
    const c = await this.conversation(ctx, cid);
    if (!Number.isSafeInteger(at) || at < 1) throw new Error('Expected a positive native entry ID');
    // The child's file is written at its first request; the parent's file is not the child's.
    return (await c.fork(at as EntryId, options, ctx)).id;
  }

  /**
   * Wait for a submission's run. `run_turn`: a request the service refused for something the harness can
   * repair (an edit it would not take, an image, reasoning of another model) is repaired and made again
   * in the same turn, as often as a repair changes something.
   */
  private async wait(ctx: Context, c: Conversation, first: SubmissionId, member?: string) {
    const settled = async (id: SubmissionId) => {
      const sub = await this.h.submission(id, ctx);
      if (!sub || (await sub.status(ctx)).conversationId !== c.id) throw new Error('Invalid branch submission pointer');
      return sub.wait(ctx);
    };
    let result = await settled(first);
    while (result.type !== 'write' && result.status === 'unanswered' && result.reason === 'model_error') {
      if (!(await (await this.transcript(c.id, ctx)).repair(ctx))) break;
      let next: SubmissionId;
      try {
        next = await c.commit(async (tx) => {
          const id = await c.admit(tx, { type: 'continue' });
          (await tx.doc(Head, c.id)).id = id;
          if (member !== undefined) (await tx.doc(Requests, c.id, member, null)).id = id;
          return id;
        }, ctx);
      } catch (error) {
        // Someone else already went on with the conversation; the transcript is repaired for them too.
        if (error instanceof ConversationBusy) break;
        throw error;
      }
      result = await settled(next);
    }
    // The end of the turn (the status line, the file) is the run's last step; let it finish.
    await c.waitForIdle(ctx);
    return { ...result, submissionId: result.id };
  }

  /** Changes of the conversation itself (reset, compact, configure) are made between turns. */
  async beforeControl(ctx: Context, cid: number) {
    const c = await this.conversation(ctx, cid);
    const live = await this.h.snapshot(LiveDoc, c.id, ctx);
    if (live?.run || live?.compactions?.length) throw new Error('Conversation is busy; wait for the running turn or interrupt it');
    const transcript = await this.transcript(c.id, ctx);
    // An edit made between turns is taken before the context it was made on is replaced.
    await transcript.sync(ctx, 'between turns');
    return { c, transcript };
  }

  async compact(ctx: Context, cid: number, instructions: string | undefined): Promise<CompactionResult> {
    const { c, transcript } = await this.beforeControl(ctx, cid);
    const task = await this.h.waitForTask(await c.compact(instructions, ctx), ctx);
    const outcome = task.state.outcome;
    if (outcome.status !== 'completed')
      throw new Error(`Compaction ${outcome.status}: ${'error' in outcome ? outcome.error.message : 'aborted'}`);
    if (outcome.result.submissionId !== undefined) {
      const placed = await (await this.h.submission(outcome.result.submissionId, ctx))?.wait(ctx);
      if (placed?.status !== 'done') throw new Error('Compaction summary not placed');
    }
    await c.waitForIdle(ctx);
    await transcript.sync(ctx, 'between turns');
    return outcome.result;
  }

  /** `fresh` runs once, before a request that was not made before is admitted. */
  async submit(ctx: Context, cid: number, key: string, action: Action, fresh?: () => Promise<void>) {
    validateKey(key);
    if (action.kind === 'input' && !action.text.trim()) throw new Error('Expected nonempty input');
    const c = await this.conversation(ctx, cid),
      hash = fingerprint(action),
      member = fingerprint(key);
    const old = await this.h.snapshot(Requests, c.id, member, ctx);
    if (old?.id) {
      if (old.hash !== hash) throw new Error('Request ID already used for different input or action');
      return this.wait(ctx, c, old.id, member);
    }
    await fresh?.();
    // `submit`: between turns the file is taken and the notes are told before the person's message.
    // During a turn the message is queued, and the model gets it with its next call.
    if (!(await this.busy(ctx, c))) await (await this.transcript(c.id, ctx)).sync(ctx, 'between turns');
    const id = await c.commit(async (tx) => {
      const request = await tx.doc(Requests, c.id, member, null),
        head = await tx.doc(Head, c.id);
      if (request.id) throw new Error('Concurrent native admission');
      const id = await c.admit(
        tx,
        action.kind === 'input'
          ? { type: 'input', content: action.text, whenBusy: 'steer', requestId: key }
          : { type: 'continue', requestId: key },
      );
      request.hash = hash;
      request.id = id;
      head.id = id;
      return id;
    }, ctx);
    return this.wait(ctx, c, id, member);
  }

  /** The work this host admitted and that has not ended: what a reopened session can wait for. */
  async pending(ctx: Context, cid: number) {
    const c = await this.conversation(ctx, cid);
    const id = (await this.h.snapshot(Head, c.id, ctx))?.id;
    const record = id ? await (await this.h.submission(id, ctx))?.status(ctx) : undefined;
    if (!record || record.status === 'done' || record.status === 'unanswered') return undefined;
    return { submissionId: record.id, type: record.type, status: record.status };
  }

  /** Wait for work admitted earlier, by its request ID or, without one, the newest. */
  async resume(ctx: Context, cid: number, key?: string) {
    const c = await this.conversation(ctx, cid);
    if (key === undefined) {
      const id = (await this.h.snapshot(Head, c.id, ctx))?.id;
      if (!id) throw new Error('Nothing to resume on this conversation');
      return this.wait(ctx, c, id);
    }
    validateKey(key);
    const member = fingerprint(key);
    const request = await this.h.snapshot(Requests, c.id, member, ctx);
    if (!request?.id) throw new Error('No such request ID on this conversation');
    return this.wait(ctx, c, request.id, member);
  }
}
