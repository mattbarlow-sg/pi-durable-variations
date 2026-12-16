/**
 * The transcript file and what an edit of it becomes.
 *
 * Upstream FreeHand keeps one list of items, writes it to `transcript.json` after every turn, and
 * takes the file back whenever it changed: "your version is what gets sent next". Here Pi Durable
 * owns the history, so the file is Pi's effective messages at one entry, and a changed file is
 * turned into Pi's own context edits on the entries those messages came from. The first records
 * are never changed, and a fork made before an edit still sees the old context.
 *
 * Nothing here limits what the model may write, as nothing upstream does: any message can be
 * removed, shortened, reordered or added, in any role. The service the request goes to is what
 * refuses a transcript it cannot take, and that refusal puts the last accepted one back.
 */
import type { ContextEdit, ContextView, EntryId } from '@earendil-works/pi-durable';
import type { AssistantMessage, ImageContent, Message, TextContent, ToolResultMessage, Usage, UserMessage } from '@earendil-works/pi-ai';
import { canonical } from './json.js';

/** A message of the transcript file: every message the model is sent but the system prompt's. */
export type TranscriptItem = Exclude<Message, { role: 'system' }>;
/** A file that is not a transcript. Its message is what the model is told. */
export class TranscriptLoadError extends Error {}

export const encodeTranscript = (items: readonly Message[]): string => `${JSON.stringify({ items }, null, 1)}\n`;

/** `load_transcript_if_edited`: `{"items": [...]}` or a bare list, each item an object. */
export function parseTranscript(bytes: Uint8Array): unknown[] {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    throw new TranscriptLoadError(error instanceof Error ? error.message : String(error));
  }
  const items = Array.isArray(data) ? data : record(data) ? data.items : undefined;
  if (!Array.isArray(items) || !items.every(record)) throw new TranscriptLoadError('expected {"items": [ {...}, ... ]}');
  return items;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const zeroUsage = (): Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
/** What an assistant message the model wrote itself is said to come from. */
export type Origin = Pick<AssistantMessage, 'api' | 'provider' | 'model'>;

/**
 * Make each item of an edited file a message Pi can store and send. Only the shape is checked,
 * because a message of the wrong shape cannot be sent at all; what a message says is the model's.
 * A message the model wrote from nothing gets the fields it left out (a time, and for an
 * assistant message where it came from), so `{"role":"assistant","content":[{"type":"text",...}]}`
 * is enough.
 */
export function normalizeItems(raw: readonly unknown[], origin: Origin, now: number): TranscriptItem[] {
  const names = new Map<string, string>();
  let from = origin;
  return raw.map((value, index): TranscriptItem => {
    const fail = (why: string): never => {
      throw new TranscriptLoadError(`item ${index}: ${why}`);
    };
    if (!record(value)) return fail('expected an object');
    const timestamp = value.timestamp === undefined ? now : value.timestamp;
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return fail('timestamp must be a number');
    const parts = (content: unknown, allowed: readonly string[]) => {
      if (!Array.isArray(content)) return fail('content must be a list of parts');
      for (const part of content) {
        if (!record(part) || typeof part.type !== 'string' || !allowed.includes(part.type))
          return fail(`a content part must have a type of ${allowed.join(', ')}`);
        if (part.type === 'text' && typeof part.text !== 'string') return fail('a text part needs a text string');
        if (part.type === 'image' && (typeof part.data !== 'string' || typeof part.mimeType !== 'string'))
          return fail('an image part needs data (base64) and mimeType strings');
        if (part.type === 'thinking' && typeof part.thinking !== 'string')
          return fail('a thinking part needs a thinking string');
        if (
          part.type === 'toolCall' &&
          (typeof part.id !== 'string' || typeof part.name !== 'string' || !record(part.arguments))
        )
          return fail('a toolCall part needs id and name strings and an arguments object');
      }
      return content as unknown[];
    };
    switch (value.role) {
      case 'user': {
        const content = typeof value.content === 'string' ? value.content : parts(value.content, ['text', 'image']);
        return { ...value, role: 'user', content: content as UserMessage['content'], timestamp };
      }
      case 'assistant': {
        const content = parts(value.content, ['text', 'thinking', 'toolCall']) as AssistantMessage['content'];
        for (const part of content) if (part.type === 'toolCall') names.set(part.id, part.name);
        for (const key of ['api', 'provider', 'model'] as const)
          if (value[key] !== undefined && typeof value[key] !== 'string') return fail(`${key} must be a string`);
        const message = {
          stopReason: content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop',
          usage: zeroUsage(),
          ...from,
          ...value,
          role: 'assistant',
          content,
          timestamp,
        } as AssistantMessage;
        from = { api: message.api, provider: message.provider, model: message.model };
        return message;
      }
      case 'toolResult': {
        if (typeof value.toolCallId !== 'string') return fail('a toolResult needs a toolCallId string');
        const content =
          typeof value.content === 'string'
            ? [{ type: 'text' as const, text: value.content }]
            : (parts(value.content, ['text', 'image']) as (TextContent | ImageContent)[]);
        const toolName = value.toolName ?? names.get(value.toolCallId) ?? 'bash';
        if (typeof toolName !== 'string') return fail('toolName must be a string');
        const isError = value.isError ?? false;
        if (typeof isError !== 'boolean') return fail('isError must be true or false');
        return { ...value, role: 'toolResult', toolCallId: value.toolCallId, toolName, content, isError, timestamp } as ToolResultMessage;
      }
      default:
        return fail('role must be user, assistant or toolResult (the system prompt is not in the transcript)');
    }
  });
}

/** For each of `b`, the index in `a` of the equal string it keeps, or -1: a longest common subsequence
 * where that is cheap, and otherwise each next equal one in order. */
function keep(a: readonly string[], b: readonly string[]): Int32Array {
  const kept = new Int32Array(b.length).fill(-1);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) kept[start] = start++;
  let endA = a.length,
    endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) kept[--endB] = --endA;
  const n = endA - start,
    m = endB - start;
  if (!n || !m) return kept;
  if (n * m <= 4_000_000) {
    const width = m + 1,
      length = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        length[i * width + j] =
          a[start + i] === b[start + j]
            ? length[(i + 1) * width + j + 1]! + 1
            : Math.max(length[(i + 1) * width + j]!, length[i * width + j + 1]!);
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (a[start + i] === b[start + j]) kept[start + j++] = start + i++;
      else if (length[(i + 1) * width + j]! >= length[i * width + j + 1]!) i++;
      else j++;
    }
    return kept;
  }
  const places = new Map<string, number[]>();
  for (let i = start; i < endA; i++) {
    const list = places.get(a[i]!);
    if (list) list.push(i);
    else places.set(a[i]!, [i]);
  }
  for (let j = start, after = start - 1; j < endB; j++) {
    const found = places.get(b[j]!)?.find((i) => i > after);
    if (found !== undefined) kept[j] = after = found;
  }
  return kept;
}

/**
 * The transcript of a context view, and the compiler of a changed one.
 *
 * `items` are the view's messages as they are sent, without system messages, which are the
 * host's: the prompt, the tools, and what a host adds as instructions. An entry that holds a
 * system message is left as it is. A result Pi made up for a call that has none (a fork cut
 * between a call and its result) is in the file because it is sent, and belongs to no entry.
 *
 * With `through`, the transcript ends at that entry: the messages of later entries are the
 * `tail`, "the items of the current turn", which an edit of the file does not touch.
 */
export function renderTranscript(view: ContextView, through?: EntryId) {
  type Place = { id: EntryId; shown: Message[] };
  const places: Place[] = [],
    owner = new Map<Message, number>(),
    later = new Set<Message>();
  view.entries.forEach((entry, i) => {
    const messages = view.contributions[i]!;
    if (through !== undefined && entry.id > through) return void messages.forEach((m) => later.add(m));
    if (!messages.length || messages.some((m) => m.role === 'system')) return;
    for (const m of messages) owner.set(m, places.length);
    places.push({ id: entry.id, shown: [] });
  });
  // Pi keeps each contributed object in the messages it derives, also where it moves a result
  // behind its call. Never match by text: two entries may say the same.
  const sent = view.messages.filter((m): m is TranscriptItem => m.role !== 'system');
  const items = sent.filter((m) => !later.has(m));
  const tail = sent.length - items.length;
  const at = items.map((m) => owner.get(m) ?? -1);
  items.forEach((m, i) => at[i]! >= 0 && places[at[i]!]!.shown.push(m));
  const keys = items.map(canonical);

  /**
   * The edits that make the view's messages `next`, and messages no entry can take (`extra`,
   * when the view has no entry of its own to edit). A kept message stays in its entry. A new
   * one goes to the entry of a message removed at that place, or else to its neighbour's, so
   * that only the entries around a change are written. Pi puts each result behind its call and
   * drops a result without a call, as it does for every context.
   */
  function compile(next: readonly TranscriptItem[]): { edits: ContextEdit[]; extra: TranscriptItem[] } {
    const kept = keep(keys, next.map(canonical));
    const stays = new Set<number>();
    type Wanted = { from: number; order: number; message: Message };
    const wanted: Wanted[] = [];
    next.forEach((message, j) => {
      const i = kept[j]!;
      if (i < 0) return wanted.push({ from: -1, order: -1, message });
      stays.add(i);
      if (at[i]! >= 0) wanted.push({ from: at[i]!, order: i, message: items[i]! });
    });
    if (!places.length) return { edits: [], extra: wanted.map((w) => w.message as TranscriptItem) };
    // Results that came back out of call order lie in their own entries in the order they came.
    // Pi shows them in call order either way, so leave them where they are.
    for (let i = 0; i < wanted.length; ) {
      const start = i;
      while (i < wanted.length && wanted[i]!.from >= 0 && wanted[i]!.message.role === 'toolResult') i++;
      if (i === start) i++;
      else
        wanted
          .slice(start, i)
          .sort((x, y) => x.from - y.from || x.order - y.order)
          .forEach((w, k) => (wanted[start + k] = w));
    }
    // Entries render in order, so the places must not decrease: a kept message that now comes
    // before an earlier entry's shares that entry.
    const to = new Array<number>(wanted.length);
    for (let i = wanted.length - 1, last = places.length - 1; i >= 0; i--) {
      if (wanted[i]!.from >= 0) last = Math.min(last, wanted[i]!.from);
      to[i] = last;
    }
    const removedFrom = new Int32Array(items.length + 1).fill(items.length);
    for (let i = items.length - 1; i >= 0; i--) removedFrom[i] = at[i]! >= 0 && !stays.has(i) ? i : removedFrom[i + 1]!;
    for (let i = 0; i < wanted.length; ) {
      if (wanted[i]!.from >= 0) {
        i++;
        continue;
      }
      const start = i;
      while (i < wanted.length && wanted[i]!.from < 0) i++;
      const before = start ? wanted[start - 1]! : undefined,
        after = i < wanted.length ? wanted[i]! : undefined;
      const low = start ? to[start - 1]! : 0,
        high = after ? to[i]! : places.length - 1;
      const removed = removedFrom[(before?.order ?? -1) + 1]!;
      const place = removed < (after?.order ?? items.length) ? at[removed]! : before ? low : high;
      to.fill(Math.max(low, Math.min(high, place)), start, i);
    }
    const now = places.map((): Message[] => []);
    wanted.forEach((w, i) => now[to[i]!]!.push(w.message));
    const edits = places.flatMap((place, i): ContextEdit[] => {
      const messages = now[i]!;
      if (messages.length === place.shown.length && messages.every((m, k) => m === place.shown[k])) return [];
      return messages.length ? [{ target: place.id, action: 'replace', messages }] : [{ target: place.id, action: 'omit' }];
    });
    return { edits, extra: [] };
  }
  return { items, tail, compile };
}
