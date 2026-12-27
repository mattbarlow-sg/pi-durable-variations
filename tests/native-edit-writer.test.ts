/** The transcript file kept in step with Pi's history, on a real session without a model. */
import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, expect, it } from 'vitest';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { NATIVE_EDIT, NATIVE_NOTE, NATIVE_RECOVERY, type WriterCheckpoint } from '../src/freehand/native-edit-writer.js';
import { NATIVE_METER } from '../src/usage.js';
import { IMAGE_REMOVED } from '../src/freehand/upstream.js';
import { assistant, call, ctx, harness, result, user } from './fixtures/native-harness.js';

const open: Awaited<ReturnType<typeof harness>>[] = [];
afterEach(async () => {
  for (const one of open.splice(0)) await one.close();
});
async function session() {
  const s = await harness();
  open.push(s);
  const ids = await s.append(user('find the bug'), assistant([call('a', 'ls')]), result('a', 'a.ts'), assistant([{ type: 'text', text: 'In a.ts.' }]));
  const items = async () => JSON.parse(await readFile(s.path, 'utf8')).items as any[];
  const change = async (edit: (items: any[]) => unknown) => {
    const all = await items();
    const next = edit(all) ?? all;
    await writeFile(s.path, JSON.stringify({ items: next }));
  };
  const kinds = async () => (await s.rows()).map((row) => row.kind).filter((kind) => kind.startsWith('pi-freehand.'));
  const said = async () =>
    (await s.sent()).flatMap((m) => (m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('[harness] ') ? [m.content] : []));
  const failed = (errorMessage: string) => ({ ...assistant([]), stopReason: 'error', errorMessage }) as AssistantMessage;
  return { ...s, ids, items, change, kinds, said, failed };
}

it('writes the file as what the next call sends, and does nothing when nothing changed', async () => {
  const s = await session();
  const t = s.transcript();
  expect(await t.sync(ctx, 'between turns')).toBe(false);
  expect((await s.items()).map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
  const before = await s.rows();
  expect(await t.sync(ctx, 'between turns')).toBe(false);
  expect(await s.rows()).toEqual(before);
});

it('takes an edited file, says so in upstream\'s words, and writes the file again', async () => {
  const s = await session();
  const t = s.transcript();
  await t.sync(ctx, 'between turns');
  await s.change((items) => [items[0], items[3]]);
  expect(await t.sync(ctx, 'between turns')).toBe(true);
  expect(await s.said()).toEqual(['[harness] loaded your edited transcript.json (4 -> 2 items).']);
  expect((await s.sent()).map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
  expect(await s.items()).toEqual(JSON.parse(JSON.stringify(await s.sent())));
  const edit = (await s.rows()).find((row) => row.kind === NATIVE_EDIT)!;
  expect(edit.data).toMatchObject({ when: 'between turns', outcome: 'accepted', itemsBefore: 4, itemsAfter: 2, tail: 0, tokensBefore: 100 });
  // The first records are as they were written: a fork from before the edit sees the old context.
  const fork = await s.c.fork(s.ids[3]!, { ownership: { kind: 'ownerless' } }, ctx);
  expect((await fork.context(ctx)).messages.filter((m) => m.role !== 'system')).toHaveLength(4);
});

it('keeps what was appended since the file was written after an edit made during the turn', async () => {
  const s = await session();
  const t = s.transcript();
  await t.sync(ctx, 'before the call');
  await s.change((items) => void (items[2].content = [{ type: 'text', text: 'short' }]));
  const [answer] = await s.append(assistant([call('b', 'edit the transcript')]), result('b', '[exit 0, 0.1s]'));
  await t.sync(ctx, 'mid-turn', { answer: answer! });
  const sent = await s.sent();
  expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant', 'assistant', 'toolResult', 'user', 'user']);
  expect(sent[2]).toMatchObject({ content: [{ type: 'text', text: 'short' }] });
  expect(await s.said()).toEqual([
    '[harness] loaded your edited transcript.json (4 -> 4 items; the 2 items of the current turn were appended after them).',
    '[harness] turn 1 | context 100 / 128,000 tokens | total in 0 (cached 0) out 0 | $0.00 | 0.0 min elapsed',
  ]);
});

it('puts images the model only added during the turn after the turn\'s own output', async () => {
  const s = await session();
  const t = s.transcript();
  await t.sync(ctx, 'before the call');
  const image = { role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: 'aGk=' }] };
  await s.change((items) => void items.push(image));
  const [answer] = await s.append(assistant([call('b', 'view the image')]), result('b', '[exit 0, 0.1s]'));
  await t.sync(ctx, 'mid-turn', { answer: answer! });
  const sent = await s.sent();
  // The image follows the call that added it and its result, not the transcript as the file had it.
  expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant', 'assistant', 'toolResult', 'user', 'user', 'user']);
  expect(sent[6]).toMatchObject(image);
  expect((await s.said())[0]).toBe('[harness] loaded your edited transcript.json (4 -> 5 items).');
  expect(await s.items()).toEqual(JSON.parse(JSON.stringify(sent)));

  // Between turns, or with anything else changed, the edit is the file as a whole, as before.
  const other = await session();
  const u = other.transcript();
  await u.sync(ctx, 'before the call');
  await other.change((items) => void items.push(image, { role: 'user', content: 'and a word' }));
  const [next] = await other.append(assistant([call('b', 'view the image')]), result('b', '[exit 0, 0.1s]'));
  await u.sync(ctx, 'mid-turn', { answer: next! });
  expect((await other.sent()).map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant', 'user', 'user', 'assistant', 'toolResult', 'user', 'user']);
  expect((await other.said())[0]).toBe('[harness] loaded your edited transcript.json (4 -> 6 items; the 2 items of the current turn were appended after them).');
});

it('adds one status line for a turn, however often its end is repeated', async () => {
  const s = await session();
  const t = s.transcript();
  await t.sync(ctx, 'mid-turn', { answer: s.ids[3]! });
  await t.sync(ctx, 'mid-turn', { answer: s.ids[3]! });
  expect(await s.kinds()).toEqual([NATIVE_METER]);
  const meter = (await s.rows()).at(-1)!;
  expect(meter.data).toMatchObject({ turn: 1, assistant: s.ids[3], contextEstimate: 100, window: 128_000, costEstimated: false });
});

it.each([
  ['{"items": [', /^\[harness\] transcript\.json was edited but could not be loaded \(.*JSON.*\); the previous transcript is used\.$/],
  ['{"items": 3}', /could not be loaded \(expected \{"items": \[ \{\.\.\.\}, \.\.\. \]\}\); the previous transcript is used\.$/],
  ['{"items": [{"role": "system", "content": "x"}]}', /could not be loaded \(item 0: role must be user, assistant or toolResult/],
])('tells the model when the file does not load, and uses the previous transcript: %s', async (text, note) => {
  const s = await session();
  const t = s.transcript();
  await t.sync(ctx, 'between turns');
  await writeFile(s.path, text);
  expect(await t.sync(ctx, 'between turns')).toBe(true);
  const said = await s.said();
  expect(said).toHaveLength(1);
  expect(said[0]).toMatch(note);
  expect((await s.sent()).slice(0, 4).map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
  expect((await s.rows()).find((row) => row.kind === NATIVE_EDIT)?.data).toMatchObject({ outcome: 'invalid-kept' });
  // The file is whole again, and the same bytes are not reported twice.
  expect(await s.items()).toHaveLength(5);
  expect(await t.sync(ctx, 'between turns')).toBe(false);
});

it('writes the file again when it is gone', async () => {
  const s = await session();
  const t = s.transcript();
  await t.sync(ctx, 'between turns');
  const { rm } = await import('node:fs/promises');
  await rm(s.path);
  expect(await t.sync(ctx, 'between turns')).toBe(false);
  expect(await s.items()).toHaveLength(4);
});

it.each<WriterCheckpoint>(['committed', 'before-rename', 'after-rename'])(
  'does a step again that a stop at "%s" cut short, without taking its own file for an edit',
  async (point) => {
    const s = await session();
    await s.transcript().sync(ctx, 'between turns');
    await s.change((items) => [items[0], items[3]]);
    let armed = true;
    const stopping = s.transcript((at) => {
      if (armed && at === point) throw new Error(`stopped at ${at}`);
    });
    await expect(stopping.sync(ctx, 'between turns')).rejects.toThrow(`stopped at ${point}`);
    armed = false;
    // A new process: nothing is remembered but what is stored.
    await s.transcript().sync(ctx, 'between turns');
    await s.transcript().sync(ctx, 'between turns');
    expect(await s.kinds()).toEqual([NATIVE_EDIT, NATIVE_NOTE]);
    expect(await s.said()).toEqual(['[harness] loaded your edited transcript.json (4 -> 2 items).']);
    expect(await s.items()).toEqual(JSON.parse(JSON.stringify(await s.sent())));
  },
);

it('refuses a file that shows a context a reset has replaced, and says why', async () => {
  const s = await session();
  const t = s.transcript();
  await t.sync(ctx, 'between turns');
  await s.change((items) => [items[0]]);
  await s.append({ kind: 'pi.reset', head: 'self', model: [user('start over')] });
  await t.sync(ctx, 'between turns');
  expect(await s.said()).toEqual([
    '[harness] transcript.json was edited but could not be loaded (the context was replaced since this file was written); the previous transcript is used.',
  ]);
  expect((await s.items()).map((m) => m.content)).toEqual(['start over', (await s.said())[0]]);
});

it('puts the last accepted transcript back when the API rejects an edit, and keeps the turn', async () => {
  const s = await session();
  const t = s.transcript();
  await t.sync(ctx, 'between turns');
  const original = await s.sent();
  // Two edits before any answer: both are undone, as upstream's last accepted file undoes both.
  await s.change((items) => [items[0], items[2], items[3]]);
  await t.sync(ctx, 'between turns');
  await s.change((items) => void (items[0].content = 'find something else'));
  await t.sync(ctx, 'between turns');
  await s.append(user('go on'));
  const body = '{"error":{"type":"invalid_request_error","message":"No tool call found for function call output with call_id a."}}';
  await t.responded(ctx, s.failed(`OpenAI API error (400): ${body}`));
  expect(await t.repair(ctx)).toBe(true);
  expect(await t.repair(ctx)).toBe(false);
  await t.sync(ctx, 'before the call');
  const sent = await s.sent();
  expect(JSON.parse(JSON.stringify(sent.slice(0, 4)))).toEqual(JSON.parse(JSON.stringify(original)));
  expect(sent.at(-2)).toMatchObject({ role: 'user', content: 'go on' });
  expect((await s.said()).at(-1)).toBe(
    `[harness] the API rejected your edited transcript (HTTP 400); the last accepted transcript was restored. Error: ${body}`,
  );
  expect((await s.rows()).find((row) => row.kind === NATIVE_RECOVERY)?.data).toMatchObject({ outcome: 'reverted', status: 400 });
});

it('accepts an edit with the first good answer: a later failure is not blamed on it', async () => {
  const s = await session();
  const t = s.transcript();
  await t.sync(ctx, 'between turns');
  await s.change((items) => [items[0], items[3]]);
  await t.sync(ctx, 'between turns');
  await t.responded(ctx, assistant([{ type: 'text', text: 'fine' }]));
  await t.responded(ctx, s.failed('OpenAI API error (400): {"error":{"message":"bad request"}}'));
  expect(await t.repair(ctx)).toBe(false);
  expect(await s.kinds()).toEqual([NATIVE_EDIT, NATIVE_NOTE]);
});

it.each(['OpenAI API error (401): invalid API key', 'OpenAI API error (400): reasoning_effort xhigh is not supported', 'OpenAI API error (500): boom'])(
  'changes nothing for a failure a rewrite cannot repair: %s',
  async (detail) => {
    const s = await session();
    const t = s.transcript();
    await t.sync(ctx, 'between turns');
    await s.change((items) => [items[0], items[3]]);
    await t.sync(ctx, 'between turns');
    const before = await s.rows();
    await t.responded(ctx, s.failed(detail));
    expect(await t.repair(ctx)).toBe(false);
    expect(await s.rows()).toEqual(before);
  },
);

it('removes every image when the API rejects one, and says so', async () => {
  const s = await session();
  const t = s.transcript();
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'AAAA' };
  await s.append(user([{ type: 'text', text: 'look' }, image]), user([image]));
  await t.sync(ctx, 'between turns');
  await t.responded(ctx, s.failed('OpenAI API error (400): {"error":{"code":"invalid_image","message":"input[4].content[1] invalid image data"}}'));
  expect(await t.repair(ctx)).toBe(true);
  await t.sync(ctx, 'before the call');
  const sent = await s.sent();
  expect(sent[4]).toMatchObject({ content: [{ type: 'text', text: 'look' }, { type: 'text', text: IMAGE_REMOVED }] });
  expect(sent[5]).toMatchObject({ content: [{ type: 'text', text: IMAGE_REMOVED }] });
  expect((await s.said())[0]).toMatch(/^\[harness\] the API rejected an attached image \(HTTP 400\), so every image attached so far was removed from your transcript\. Inspect such files with bash before viewing them\. Error: /);
  // Nothing is left to remove: the same failure again is not repaired again.
  await t.responded(ctx, s.failed('OpenAI API error (400): invalid image data'));
  expect(await t.repair(ctx)).toBe(false);
});

it('removes reasoning the API no longer takes, and says so', async () => {
  const s = await session();
  const t = s.transcript();
  await s.append(
    assistant([{ type: 'thinking', thinking: 'hm', thinkingSignature: 'enc' }, { type: 'text', text: 'so' }]),
    assistant([{ type: 'thinking', thinking: 'only thought', thinkingSignature: 'enc' }]),
    user('go on'),
  );
  await t.sync(ctx, 'between turns');
  await t.responded(ctx, s.failed('OpenAI API error (400): {"error":{"message":"The encrypted content for item rs_1 could not be verified."}}'));
  expect(await t.repair(ctx)).toBe(true);
  await t.sync(ctx, 'before the call');
  const sent = await s.sent();
  expect(sent.some((m) => m.role === 'assistant' && m.content.some((part) => part.type === 'thinking'))).toBe(false);
  expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'assistant', 'assistant', 'user', 'user']);
  expect((await s.said())[0]).toMatch(/^\[harness\] the API rejected earlier reasoning items \(HTTP 400\), so they were removed from your transcript\. Error: /);
});
