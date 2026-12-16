import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { LiveState, EntryRecord } from '@earendil-works/pi-durable';
import type { NativeHost } from '../native-host.js';
import { branchUsage, formatCost, NATIVE_METER } from '../usage.js';
import { NATIVE_EDIT, NATIVE_NOTE, NATIVE_RECOVERY } from '../freehand/native-edit-writer.js';
import { NOTE_PREFIX } from '../freehand/upstream.js';
import type { Row } from './types.js';

function text(parts: string | readonly { type: string; text?: string }[]) {
  return typeof parts === 'string'
    ? parts
    : parts.map((part) => (part.type === 'text' ? part.text : part.type === 'image' ? '[image]' : '')).join('');
}

/** The sub-calls a `repl` call's details count, for its row. */
function subcalls(details: unknown, plain: boolean, running: boolean): Row['subcalls'] {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const { subcalls: count, subcallsDone: done } = details as Record<string, unknown>;
  if (typeof count !== 'number' || count < 1) return undefined;
  return { count, plain, ...(running && typeof done === 'number' ? { done } : {}) };
}

/**
 * `shown`: what stands on the screen in place of a message's own text (the RLM loop). `rlm.plain`: the root's
 * sub-calls are plain model calls (depth 0), not sub-agents.
 */
function render(entries: EntryRecord[], live: LiveState, id: number, shown: ReadonlyMap<string, string> = new Map(), rlm?: { plain: boolean }) {
  const rows: Row[] = [];
  const tools = new Map<string, Row>();
  const meter = branchUsage(entries, id);
  const usage = meter ? `${meter.contextEstimate}/${meter.window ?? '?'} tokens · ${formatCost(meter)}` : '';
  for (const entry of entries) {
    const d = entry.data;
    if (d && typeof d === 'object' && !Array.isArray(d)) {
      // What happened to an edit of the transcript file, and why, in the words the model is told it in.
      if (entry.kind === NATIVE_EDIT)
        rows.push(
          d.outcome === 'accepted'
            ? { kind: 'edit', text: `Transcript edit loaded (${d.itemsBefore} -> ${d.itemsAfter} items)` }
            : { kind: 'edit', text: `Transcript edit not loaded: ${d.diagnostic}` },
        );
      if (entry.kind === NATIVE_RECOVERY)
        rows.push({
          kind: 'edit',
          text:
            d.outcome === 'reverted'
              ? `Transcript edit rejected by the API (HTTP ${d.status}); the last accepted transcript was restored`
              : d.outcome === 'images-removed'
                ? `Images removed from the transcript: the API rejected one (HTTP ${d.status})`
                : `Reasoning removed from the transcript: the API rejected it (HTTP ${d.status})`,
        });
    }
    // Notes and status lines are the harness speaking to the model; the footer shows the numbers.
    if (entry.kind === NATIVE_METER || entry.kind === NATIVE_NOTE) continue;
    for (const m of entry.model ?? []) {
      if (m.role === 'user') {
        const told = text(m.content);
        // With the RLM loop a person's message is never sent as it is, so a harness note among them is the loop's.
        if (rlm && told.startsWith(NOTE_PREFIX)) rows.push({ kind: 'info', text: told });
        else rows.push({ kind: 'user', text: shown.get(`user:${told}`) ?? told });
      }
      if (m.role === 'assistant') {
        tools.clear();
        const reply = shown.get(`answer:${entry.id}`) ?? text(m.content);
        if (reply) rows.push({ kind: 'assistant', text: reply });
        for (const part of m.content)
          if (part.type === 'toolCall') {
            // The RLM loop's tool takes code where bash takes a command.
            const command = part.arguments.command ?? part.arguments.code;
            const row: Row = { kind: 'tool', text: typeof command === 'string' ? command : part.name, ...(part.name === 'repl' ? { python: true } : {}) };
            tools.set(part.id, row);
            rows.push(row);
          }
      }
      if (m.role === 'toolResult') {
        const tool = tools.get(m.toolCallId);
        if (tool) {
          const made = tool.python ? subcalls(m.details, rlm?.plain ?? false, false) : undefined;
          Object.assign(tool, { output: text(m.content), failed: m.isError }, made ? { subcalls: made } : {});
        }
      }
    }
  }
  for (const slot of live.tools ?? []) {
    const tool = tools.get(slot.callId);
    if (tool && slot.status !== 'done') {
      // A cell that waits for sub-agents says so while it runs: nothing else of them reaches this screen.
      const made = tool.python ? subcalls(slot.details, rlm?.plain ?? false, true) : undefined;
      Object.assign(tool, { running: true, output: slot.output ?? '' }, made ? { subcalls: made } : {});
    }
  }
  const partial = live.generation?.message;
  if (partial) {
    const reply = text(partial.content);
    if (reply) rows.push({ kind: 'assistant', text: reply });
  }
  if (live.generation?.retry) rows.push({ kind: 'info', text: `Retrying: ${live.generation.retry.error}` });
  return { rows, usage };
}

/** A watch is local to the same writer as input. Retain history across Pi window rotations. */
export async function follow(
  host: NativeHost,
  id: number,
  update: (rows: Row[], usage: string) => void,
): Promise<() => Promise<void>> {
  const transcript = await host.transcriptRenderer(id, { pageSize: 256 });
  const watch = await host.watch(id, { min: 256 });
  let stopped = false;
  const shown = new Map<string, string>();
  /**
   * The RLM loop: a person's message is a variable and the model is told of it, and an answer may be a variable
   * the reply only names. The screen shows the message and the answer. An answer is read once its turn has ended.
   */
  async function resolve(entries: EntryRecord[], live: LiveState) {
    if (host.config.loop !== 'rlm') return;
    for (const entry of entries)
      for (const m of entry.model ?? []) {
        if (m.role === 'user') {
          const told = text(m.content);
          if (!shown.has(`user:${told}`)) shown.set(`user:${told}`, await host.said(id, told));
        }
        const key = `answer:${entry.id}`;
        if (m.role !== 'assistant' || live.run || shown.has(key) || m.content.some((part) => part.type === 'toolCall')) continue;
        const reply = text(m.content);
        if (!/FINAL(_VAR)?\(/.test(reply)) continue;
        const answer = await host.final(id, entry.id);
        // A reply that named a variable that was not there was sent back to the model: it stays as written.
        shown.set(key, answer.startsWith(`Error: ${NOTE_PREFIX}`) ? reply : answer);
      }
  }
  async function publish(value: typeof watch.value) {
    let view = transcript.merge(value);
    while (!stopped) {
      const missing = view.items.find((i) => i.kind !== 'entry');
      if (!missing) break;
      view =
        missing.kind === 'earlier' ? await transcript.loadEarlier(ctx) : await transcript.fillGap(missing, ctx);
    }
    if (stopped) return;
    const entries = view.items.flatMap((i) => (i.kind === 'entry' ? [i.entry] : []));
    const live = (view.docs['pi.live'] as LiveState) ?? {};
    await resolve(entries, live);
    if (stopped) return;
    const { rows, usage } = render(entries, live, id, shown, host.config.loop === 'rlm' ? { plain: host.config.rlmDepth === 0 } : undefined);
    update(rows, usage);
  }
  let current = publish(watch.value);
  try {
    await current;
  } catch (err) {
    await watch.stop();
    throw err;
  }
  watch.start(async (call) => {
    if (call.kind === 'value') await (current = publish(call.value));
  });
  return async () => {
    stopped = true;
    await watch.stop();
    await current;
  };
}

export async function interrupt(host: NativeHost, id: number) {
  await host.interrupt(id);
}
