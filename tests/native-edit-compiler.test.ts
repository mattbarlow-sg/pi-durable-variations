/** What a changed transcript file becomes: Pi context edits that make the context exactly the file. */
import { afterEach, expect, it } from 'vitest';
import {
  encodeTranscript,
  normalizeItems,
  parseTranscript,
  renderTranscript,
  TranscriptLoadError,
  type TranscriptItem,
} from '../src/freehand/native-edit-compiler.js';
import { canonical } from '../src/freehand/json.js';
import { assistant, call, ctx, harness, result, user } from './fixtures/native-harness.js';

const open: Awaited<ReturnType<typeof harness>>[] = [];
afterEach(async () => {
  for (const one of open.splice(0)) await one.close();
});
const origin = { api: 'faux', provider: 'faux', model: 'faux-1' };
const bytes = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));

/** Two tool rounds and an answer: enough history to remove, shorten, reorder and add to. */
async function history() {
  const s = await harness();
  open.push(s);
  const ids = await s.append(
    user('find the bug'),
    assistant([{ type: 'thinking', thinking: 'look first', thinkingSignature: 'sig' }, call('a', 'ls -la /very/long/path')]),
    result('a', 'a.ts\nb.ts\n' + 'x'.repeat(500)),
    assistant([call('b', 'cat a.ts'), call('c', 'cat b.ts')]),
    result('b', 'content of a'),
    result('c', 'content of b'),
    assistant([{ type: 'text', text: 'It is in a.ts.' }]),
    user('fix it'),
  );
  /** Write `change(items)` as the file would hold it, adopt it, and return what is sent afterwards. */
  async function adopt(change: (items: any[]) => unknown[]) {
    const view = await s.c.context(ctx);
    const shown = renderTranscript(view);
    const edited = change(JSON.parse(encodeTranscript(shown.items)).items);
    const next = normalizeItems(parseTranscript(bytes({ items: edited })), origin, 7);
    const compiled = shown.compile(next);
    await s.append({ kind: 'test.edit', ...(compiled.edits.length ? { edits: compiled.edits } : {}), ...(compiled.extra.length ? { model: compiled.extra } : {}) });
    return { next, compiled, sent: await s.sent() };
  }
  return { ...s, ids, adopt };
}
const same = (a: readonly unknown[], b: readonly unknown[]) => expect(a.map(canonical)).toEqual(b.map(canonical));

it('reads {"items": [...]} or a bare list, and says upstream\'s words for anything else', () => {
  expect(parseTranscript(bytes({ items: [{ role: 'user' }] }))).toEqual([{ role: 'user' }]);
  expect(parseTranscript(bytes([{ role: 'user' }]))).toEqual([{ role: 'user' }]);
  for (const bad of [{ items: 'no' }, { items: [1] }, 'null', '7'])
    expect(() => parseTranscript(bytes(bad))).toThrow('expected {"items": [ {...}, ... ]}');
  expect(() => parseTranscript(bytes('{"items": ['))).toThrow(TranscriptLoadError);
});

it('writes the file as upstream writes it', () => {
  expect(encodeTranscript([user('hi')])).toBe('{\n "items": [\n  {\n   "role": "user",\n   "content": "hi",\n   "timestamp": 1\n  }\n ]\n}\n');
});

it('fills in what a message written by hand leaves out', () => {
  const items = normalizeItems(
    [
      { role: 'user', content: 'summary of the work so far' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'x', name: 'bash', arguments: { command: 'ls' } }] },
      { role: 'toolResult', toolCallId: 'x', content: 'a.ts' },
      { role: 'assistant', content: [{ type: 'text', text: 'note to self' }] },
    ],
    origin,
    7,
  );
  expect(items[0]).toEqual({ role: 'user', content: 'summary of the work so far', timestamp: 7 });
  expect(items[1]).toMatchObject({ ...origin, stopReason: 'toolUse', timestamp: 7, usage: { input: 0, output: 0 } });
  expect(items[2]).toEqual({ role: 'toolResult', toolCallId: 'x', toolName: 'bash', content: [{ type: 'text', text: 'a.ts' }], isError: false, timestamp: 7 });
  expect(items[3]).toMatchObject({ ...origin, stopReason: 'stop' });
});

it.each([
  [{ role: 'system', content: 'new rules' }, /role must be user, assistant or toolResult/],
  [{ role: 'user', content: [{ type: 'input_text', text: 'x' }] }, /item 0: a content part must have a type of text, image/],
  [{ role: 'user', content: [{ type: 'image', url: 'https://example.com/a.png' }] }, /an image part needs data \(base64\) and mimeType strings/],
  [{ role: 'toolResult', content: 'x' }, /a toolResult needs a toolCallId string/],
  [{ role: 'assistant', content: 'text' }, /content must be a list of parts/],
])('refuses only a message that cannot be sent at all: %j', (item, why) => {
  expect(() => normalizeItems([item], origin, 7)).toThrow(why);
});

it('changes nothing for a file that says what the context says', async () => {
  const s = await history();
  const { compiled, sent, next } = await s.adopt((items) => items);
  expect(compiled).toEqual({ edits: [], extra: [] });
  same(sent, next);
});

it('takes the edits upstream takes: shortened arguments and output, dropped reasoning, an added note', async () => {
  const s = await history();
  const { compiled, sent, next } = await s.adopt((items) => {
    items[1].content = [{ ...items[1].content[1], arguments: { command: 'ls' } }];
    items[2].content = [{ type: 'text', text: 'a.ts b.ts' }];
    items.splice(7, 0, { role: 'assistant', content: [{ type: 'text', text: 'Remember: the bug is on line 3.' }] });
    return items;
  });
  same(sent, next);
  // Only the entries around a change are written.
  expect(compiled.edits.map((edit) => edit.target)).toEqual([s.ids[1], s.ids[2], s.ids[6]]);
  expect(compiled.extra).toEqual([]);
});

it('removes whole rounds, and a round and its results stay a pair', async () => {
  const s = await history();
  const { compiled, sent, next } = await s.adopt((items) => [items[0], ...items.slice(6)]);
  same(sent, next);
  expect(compiled.edits).toEqual(s.ids.slice(1, 6).map((target) => ({ target, action: 'omit' })));
});

it('replaces everything with a summary', async () => {
  const s = await history();
  const { sent, next } = await s.adopt(() => [{ role: 'user', content: 'Summary: the bug is in a.ts; the person asked for a fix.' }]);
  same(sent, next);
  expect(sent).toHaveLength(1);
});

it('reorders messages and puts new ones first, in the middle and last', async () => {
  const s = await history();
  const { sent, next } = await s.adopt((items) => [
    { role: 'user', content: 'first' },
    items[7],
    items[0],
    { role: 'user', content: 'middle' },
    items[6],
    { role: 'assistant', content: [{ type: 'text', text: 'last' }] },
  ]);
  same(sent, next);
});

it('leaves a call without its result to Pi, which gives it one, as it does for every context', async () => {
  const s = await history();
  const { sent } = await s.adopt((items) => items.filter((_, i) => i !== 5));
  expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant', 'toolResult', 'toolResult', 'assistant', 'user']);
  expect(sent[5]).toMatchObject({ toolCallId: 'c', isError: true });
});

it('ends the transcript at an entry: later messages are the turn in progress and are not the file\'s', async () => {
  const s = await history();
  const view = await s.c.context(ctx);
  const shown = renderTranscript(view, s.ids[5]);
  expect(shown.items).toHaveLength(6);
  expect(shown.tail).toBe(2);
  const { edits } = shown.compile([shown.items[0] as TranscriptItem]);
  await s.append({ kind: 'test.edit', edits });
  expect((await s.sent()).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
});

it('stays quick on a long transcript rewritten from end to end', async () => {
  const s = await harness();
  open.push(s);
  await s.append(...Array.from({ length: 3000 }, (_, i) => user(`message ${i}`)));
  const shown = renderTranscript(await s.c.context(ctx));
  const started = performance.now();
  const next = shown.items.map((m, i) => (i % 2 ? m : user(`rewritten ${i}`)));
  const { edits } = shown.compile(next);
  expect(performance.now() - started).toBeLessThan(2000);
  expect(edits).toHaveLength(1500);
});
