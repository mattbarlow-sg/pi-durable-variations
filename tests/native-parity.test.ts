/**
 * Upstream FreeHand's behavior, seen from outside: a real host with real bash and SQLite, and a local
 * service that records every request body. What the model is sent next is what is checked.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BASH_DESCRIPTION_ARGUMENT, renderPrompt } from '../src/freehand/upstream.js';
import { edit, loopback, node, notes, respond, texts, until, type Body } from './fixtures/native-loopback.js';

const open: Awaited<ReturnType<typeof loopback>>[] = [];
afterEach(async () => {
  for (const one of open.splice(0)) await one.close();
});
async function start(...args: Parameters<typeof loopback>) {
  const s = await loopback(...args);
  open.push(s);
  return s;
}
const STATUS = /^\[harness\] turn (\d+) \| context [\d,]+ \/ [\d,]+ tokens \| total in [\d,]+ \(cached [\d,]+\) out [\d,]+ \| \$\d+\.\d\d \| \d+\.\d min elapsed$/;
const outputs = (body: Body) => body.input.filter((item) => item.type === 'function_call_output').map((item) => item.output);
const items = async (path: string) => JSON.parse(await readFile(path, 'utf8')).items as any[];

it('sends upstream\'s prompt and bash tool, and a status line after every turn', async () => {
  const s = await start((n) => (n === 1 ? { command: 'echo hello; exit 3' } : 'done'));
  expect((await s.host.input(s.root, 'k', 'say hello')).status).toBe('done');
  const [first, second] = s.requests as [Body, Body];
  // `Responses.body`: the prompt is `instructions`, the tool is `tools`, the effort is `reasoning.effort`,
  // and the input is the transcript and nothing else.
  expect(first.instructions).toBe(renderPrompt(s.file()));
  expect(first.tools).toEqual([
    {
      type: 'function',
      name: 'bash',
      description: expect.stringMatching(/^Run a bash command \(bash -lc\) as /),
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout_s: { type: 'integer', description: 'seconds before the command is killed' },
          description: { type: 'string', description: BASH_DESCRIPTION_ARGUMENT },
        },
        required: ['command', 'description'],
        additionalProperties: false,
      },
    },
  ]);
  expect(first.parallel_tool_calls).toBe(true);
  // Upstream's default effort; a session asks for reasoning summaries, as upstream's does.
  expect(first.reasoning).toEqual({ effort: 'high', summary: 'auto' });
  expect(first.input).toEqual([{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'say hello' }] }]);
  // `digest`: the model's own call comes back with upstream's fields, without `id` or `status`.
  expect(second.input.find((item) => item.type === 'function_call')).toEqual({
    type: 'function_call',
    call_id: expect.any(String),
    name: 'bash',
    arguments: expect.any(String),
  });
  for (const body of [first, second])
    expect(body.input.filter((item) => item.type === 'additional_tools' || item.type === 'configuration_update')).toEqual([]);
  // The result is the output and upstream's last line, with nothing of the harness around it.
  expect(outputs(second)).toEqual([expect.stringMatching(/^hello\n\[exit 3, \d+\.\ds\]$/)]);
  // The status line is the harness speaking: a developer message, after the round's results.
  const line = texts(second).at(-1)!;
  expect(line.role).toBe('developer');
  expect(line.text).toMatch(STATUS);
  // The file is exactly what the next call sends: the final answer and its status line included.
  const file = await items(s.file());
  expect(file.map((m) => m.role)).toEqual(['user', 'assistant', 'toolResult', 'user', 'assistant', 'user']);
  expect(file.at(-1).content).toMatch(/^\[harness\] turn 2 \|/);
  expect(await s.host.usage(s.root)).toMatchObject({ input: 24, output: 6, contextEstimate: 12, window: 272_000 });
});

it('takes an edit made during the turn and tells the model what it loaded', async () => {
  const s = await start((n) =>
    n === 1
      ? { command: edit('items[0].content="shorter";items.push({role:"assistant",content:[{type:"text",text:"note to self"}]})') }
      : 'done',
  );
  expect((await s.host.input(s.root, 'k', 'a long question')).status).toBe('done');
  const sent = texts(s.requests[1]!);
  expect(sent.map((item) => `${item.role}: ${item.text}`)).toEqual([
    'user: shorter',
    'assistant: note to self',
    expect.stringMatching(/^developer: \[harness\] loaded your edited transcript\.json \(1 -> 2 items; /),
    expect.stringMatching(/^developer: \[harness\] turn 1 \|/),
  ]);
  expect(notes(s.requests[1]!)[0]).toBe(
    '[harness] loaded your edited transcript.json (1 -> 2 items; the 2 items of the current turn were appended after them).',
  );
  // The call that made the edit and its result are kept after the edited items.
  expect(s.requests[1]!.input.filter((item) => item.type === 'function_call')).toHaveLength(1);
  expect(outputs(s.requests[1]!)).toHaveLength(1);
});

it('tells the model when its edit does not load, keeps the previous transcript, and goes on', async () => {
  const s = await start((n) => (n === 1 ? { command: node('require("node:fs").writeFileSync(process.env.T,"{\\"items\\": [")') } : 'done'));
  expect((await s.host.input(s.root, 'k', 'the question')).status).toBe('done');
  const second = s.requests[1]!;
  expect(notes(second)[0]).toMatch(/^\[harness\] transcript\.json was edited but could not be loaded \(.+\); the previous transcript is used\.$/);
  expect(texts(second)[0]).toEqual({ role: 'user', text: 'the question' });
  expect((await items(s.file()))[0].content).toBe('the question');
});

it('restores the last accepted transcript when the API rejects an edit, and makes the call again', async () => {
  const rejection = { error: { type: 'invalid_request_error', message: 'input[1]: unknown item' } };
  const s = await start((n) =>
    n === 1 ? { command: edit('items[0].content="rewritten"') } : n === 2 ? { status: 400, body: rejection } : n === 3 ? 'Recovered' : 'Second',
  );
  const done = await s.host.input(s.root, 'k', 'the original question');
  expect(done.status, JSON.stringify(done)).toBe('done');
  expect(texts(s.requests[1]!)[0]!.text).toBe('rewritten');
  const third = s.requests[2]!;
  expect(texts(third)[0]!.text).toBe('the original question');
  expect(outputs(third)).toHaveLength(1);
  expect(notes(third).at(-1)).toBe(
    `[harness] the API rejected your edited transcript (HTTP 400); the last accepted transcript was restored. Error: ${JSON.stringify(rejection.error)}`,
  );
  // The same request sent twice is one request, and the branch takes the next message.
  expect(await s.host.input(s.root, 'k', 'the original question')).toMatchObject({ status: 'done', answer: done.answer });
  expect(s.requests).toHaveLength(3);
  expect((await s.host.input(s.root, 'k2', 'next')).status).toBe('done');
  expect(texts(s.requests[3]!).filter((item) => item.role === 'user').map((item) => item.text)).toEqual(['the original question', 'next']);
});

it('leaves the branch usable after an error it cannot repair', async () => {
  const s = await start((n) => (n === 1 ? { status: 401, body: { error: { message: 'invalid API key' } } } : 'Hello'));
  const failed = await s.host.input(s.root, 'k1', 'first');
  expect(failed).toMatchObject({ status: 'unanswered', reason: 'model_error' });
  expect(s.requests).toHaveLength(1);
  const done = await s.host.input(s.root, 'k2', 'second');
  expect(done.status, JSON.stringify(done)).toBe('done');
  expect(texts(s.requests[1]!).filter((item) => item.role === 'user').map((item) => item.text)).toEqual(['first', 'second']);
  // A continue after a failure asks again on the context as it is.
  expect(await s.host.pending(s.root)).toBeUndefined();
});

it('makes a call again that failed for a passing reason, as upstream retries it', async () => {
  const s = await start((n) => (n === 1 ? { status: 500, body: { error: { message: 'server error' } } } : 'Hello'));
  expect((await s.host.input(s.root, 'k', 'first')).status).toBe('done');
  expect(s.requests).toHaveLength(2);
  expect(s.requests[1]!.input.filter((item) => item.role === 'user')).toHaveLength(1);
});

it('takes an edit a person makes between turns before their next message', async () => {
  const s = await start(() => 'ok');
  await s.host.input(s.root, 'k1', 'first');
  const file = await items(s.file());
  await writeFile(s.file(), JSON.stringify({ items: [{ role: 'user', content: 'what was said before, in short' }] }));
  await s.host.input(s.root, 'k2', 'second');
  expect(texts(s.requests[1]!)).toEqual([
    { role: 'user', text: 'what was said before, in short' },
    { role: 'developer', text: `[harness] loaded your edited transcript.json (${file.length} -> 1 items).` },
    { role: 'user', text: 'second' },
  ]);
});

it('gives each fork its own file, and a fork from before an edit the context of that time', async () => {
  const s = await start((n) => (n === 1 ? { command: edit('items[0].content="rewritten"') } : 'ok'));
  await s.host.input(s.root, 'k', 'the original question');
  const rows = (await s.host.transcript(s.root)).entries;
  const loaded = rows.find((row) => row.kind === 'pi-freehand.native-edit')!;
  const before = (await s.host.fork(s.root, rows[rows.indexOf(loaded) - 1]!.id)).conversationId;
  const after = (await s.host.fork(s.root, rows.at(-1)!.id)).conversationId;
  await s.host.input(before, 'kb', 'on the old branch');
  await s.host.input(after, 'ka', 'on the new branch');
  const [old, edited] = s.requests.slice(2) as [Body, Body];
  // Pi tells a fork what changed in its prompt: the file it now has is its own.
  expect(texts(old).at(-1)!.text).toMatch(/^Updated system prompt section "runtime":/);
  expect(texts(old).at(-1)!.text).toContain(`Your editable context is stored in ${s.file(before)}.`);
  expect(texts(old).filter((item) => item.role === 'user').map((item) => item.text)).toEqual(['the original question', 'on the old branch']);
  expect(texts(edited).filter((item) => item.role === 'user').map((item) => item.text)).toEqual(['rewritten', 'on the new branch']);
  expect((await items(s.file(before)))[0].content).toBe('the original question');
  expect((await items(s.file(after)))[0].content).toBe('rewritten');
  expect((await items(s.file()))[0].content).toBe('rewritten');
  // A fork's count and clock are its own: what it inherits is the history.
  expect((await s.host.usage(before))?.input).toBe(12);
});

it('cuts a long output in the middle and names the file that has all of it', async () => {
  const s = await start((n) => (n === 1 ? { command: node('process.stdout.write("é".repeat(30000)+"M".repeat(5)+"z".repeat(30000))') } : 'ok'));
  await s.host.input(s.root, 'k', 'print');
  const [output] = outputs(s.requests[1]!) as [string];
  const cut = /^(é{20000})\n…\[20005 chars truncated; full output: (\S+\.log)\]…\n(z{20000})\n\[exit 0, \d+\.\ds\]$/.exec(output);
  expect(cut, output.slice(19_990, 20_090)).not.toBeNull();
  expect(cut![2]!.startsWith(join(s.session, 'sessions', String(s.root), 'outputs'))).toBe(true);
  expect(await readFile(cut![2]!, 'utf8')).toBe('é'.repeat(30000) + 'M'.repeat(5) + 'z'.repeat(30000));
});

it('kills a command at its timeout and says so in upstream\'s words', async () => {
  const s = await start((n) => (n === 1 ? { command: 'echo started; sleep 30', timeout_s: 1 } : 'ok'));
  await s.host.input(s.root, 'k', 'wait');
  expect(outputs(s.requests[1]!)).toEqual(['started\n[killed after 1s timeout]']);
});

it('delivers a message typed during a turn with the model\'s next call', async () => {
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  const s = await start((n) => (n === 1 ? (res) => void held.then(() => respond(res, 1, { command: 'echo hi', description: 'Say hi' })) : 'done'));
  const first = s.host.input(s.root, 'k1', 'first');
  await until(() => s.requests.length === 1, 'the first request');
  const second = s.host.input(s.root, 'k2', 'also this');
  await until(async () => (await s.host.pending(s.root))?.status === 'queued', 'the message to be queued');
  release();
  expect((await first).status).toBe('done');
  expect((await second).status).toBe('done');
  expect(s.requests).toHaveLength(2);
  const sent = s.requests[1]!.input.flatMap((item) =>
    item.type === 'function_call_output' ? ['result'] : texts({ input: [item] }).map((one) => one.text),
  );
  expect(sent).toEqual(['first', 'result', expect.stringMatching(/^\[harness\] turn 1 \|/), 'also this']);
});

it('tells the model that the person stopped its turn, and what the stopped call says', async () => {
  const s = await start((n) => (n === 1 ? { command: 'echo started > marker; sleep 30' } : 'ok'));
  const stopped = s.host.input(s.root, 'k1', 'take your time');
  await until(() => readFile(join(s.workspace, 'marker'), 'utf8').then(() => true, () => false), 'the command to start');
  await s.host.interrupt(s.root);
  expect(await stopped).toMatchObject({ status: 'unanswered', reason: 'aborted' });
  expect((await s.host.input(s.root, 'k2', 'never mind')).status).toBe('done');
  const second = s.requests[1]!;
  expect(outputs(second)).toEqual(['[interrupted by the user before this finished]']);
  expect(notes(second)).toEqual(['[harness] the user interrupted your previous turn.']);
  expect(texts(second).filter((item) => item.role === 'user').map((item) => item.text)).toEqual(['take your time', 'never mind']);
});

it('goes on with a turn that a closed session left running, without the request ID and without running a tool twice', async () => {
  const s = await start((n) => (n === 1 ? { command: 'echo ran >> marker' } : n === 2 ? () => {} : 'ok'));
  const cut = s.host.input(s.root, 'k1', 'do it once').catch((error: unknown) => error);
  await until(() => s.requests.length === 2, 'the request after the tool');
  await s.host.close();
  await cut;
  const host = await s.reopen();
  expect(await host.pending(s.root)).toMatchObject({ type: 'input', status: 'placed' });
  expect((await host.resume(s.root)).status).toBe('done');
  expect(await host.pending(s.root)).toBeUndefined();
  expect(await readFile(join(s.workspace, 'marker'), 'utf8')).toBe('ran\n');
  expect(outputs(s.requests[2]!)).toEqual([expect.stringMatching(/^\[exit 0, /)]);
  await expect(host.resume((await host.fork(s.root, (await host.transcript(s.root)).entries.at(-1)!.id)).conversationId)).rejects.toThrow(/Nothing to resume/);
});

it('keeps the file in step with a reset and a compaction', async () => {
  const s = await start((n, body) => (JSON.stringify(body).includes('<conversation>') ? 'SUMMARY OF THE WORK' : `answer ${n}`), { keepRecentTokens: 1 });
  await s.host.input(s.root, 'k1', 'first');
  await s.host.input(s.root, 'k2', 'second');
  await s.host.compact(s.root);
  const compacted = await items(s.file());
  expect(JSON.stringify(compacted)).toContain('SUMMARY OF THE WORK');
  expect(JSON.stringify(compacted)).not.toContain('"first"');
  await s.host.reset(s.root, 'start again from here');
  expect((await items(s.file())).map((m) => m.content)).toEqual(['start again from here']);
  await s.host.input(s.root, 'k3', 'third');
  expect(texts(s.requests.at(-1)!).filter((item) => item.role === 'user').map((item) => item.text)).toEqual(['start again from here', 'third']);
});

it('compacts as the last resort when the context no longer fits, and makes the call again', async () => {
  const overflow = { error: { code: 'context_length_exceeded', message: "Requested token count exceeds the model's maximum context length of 20000 tokens" } };
  let failed = false;
  const s = await start(
    (n, body) => {
      if (JSON.stringify(body).includes('<conversation>')) return 'SUMMARY OF THE WORK';
      if (n === 3 && !failed) return (failed = true), { status: 400, body: overflow };
      return `answer ${n}`;
    },
    { keepRecentTokens: 1 },
  );
  await s.host.input(s.root, 'k1', 'first');
  await s.host.input(s.root, 'k2', 'second');
  const done = await s.host.input(s.root, 'k3', 'third');
  expect(done.status, JSON.stringify(done)).toBe('done');
  expect(failed).toBe(true);
  expect(JSON.stringify(s.requests.at(-1))).toContain('SUMMARY OF THE WORK');
  expect(JSON.stringify(await items(s.file()))).toContain('SUMMARY OF THE WORK');
});

it('does not take a context that no longer fits for a rejected edit: the edit stays', async () => {
  const overflow = { error: { code: 'context_length_exceeded', message: "Requested token count exceeds the model's maximum context length of 20000 tokens" } };
  let failed = false;
  const s = await start(
    (n, body) => {
      if (JSON.stringify(body).includes('<conversation>')) return 'SUMMARY OF THE WORK';
      if (n === 1) return { command: edit('items[0].content="rewritten"') };
      if (!failed) return (failed = true), { status: 400, body: overflow };
      return `answer ${n}`;
    },
    { keepRecentTokens: 1 },
  );
  const done = await s.host.input(s.root, 'k', 'the original question');
  expect(done.status, JSON.stringify(done)).toBe('done');
  expect(failed).toBe(true);
  // Upstream looks for an overflow before it looks for a rejected edit, so nothing is restored and nothing says so.
  const all = JSON.stringify(s.requests.slice(2));
  expect(all).not.toContain('the API rejected your edited transcript');
  expect(all).not.toContain('the original question');
});

it('gives a reply the output limit cut another call, with upstream\'s note', async () => {
  const cut = (res: import('node:http').ServerResponse) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let seq = 0;
    const emit = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: seq++, ...data })}\n\n`);
    const item = { id: 'msg_1', type: 'message', role: 'assistant', status: 'incomplete', content: [{ type: 'output_text', text: 'The answer is', annotations: [] }] };
    const response = { id: 'resp_1', model: 'gpt-6-sol', output: [], status: 'in_progress' };
    emit('response.created', { response });
    emit('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
    emit('response.output_text.delta', { output_index: 0, content_index: 0, item_id: item.id, delta: 'The answer is' });
    emit('response.output_item.done', { output_index: 0, item });
    emit('response.incomplete', {
      response: { ...response, output: [item], status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } },
    });
    res.end();
  };
  const s = await start((n) => (n === 1 ? cut : ' 42.'));
  const done = await s.host.input(s.root, 'k', 'what is it');
  expect(done.status, JSON.stringify(done)).toBe('done');
  expect(s.requests).toHaveLength(2);
  expect(texts(s.requests[1]!)).toEqual([
    { role: 'user', text: 'what is it' },
    { role: 'assistant', text: 'The answer is' },
    { role: 'developer', text: '[harness] the model response was cut off: {"reason":"max_output_tokens"}' },
  ]);
});

it('runs a command that comes without a description, as upstream does: only the command is needed', async () => {
  const s = await start((n) => (n === 1 ? (res) => respond(res, 1, { command: 'echo ran' }) : 'ok'));
  await s.host.input(s.root, 'k', 'run it');
  expect(outputs(s.requests[1]!)).toEqual([expect.stringMatching(/^ran\n\[exit 0, /)]);
  // The model is still asked for one.
  expect(JSON.stringify(s.requests[0]!.tools)).toContain('"required":["command","description"]');
});

it('runs headless as upstream\'s runtime does: no window in the status line and no reasoning summary', async () => {
  const s = await start((n) => (n === 1 ? { command: 'echo hello' } : 'done'), { headless: true });
  expect((await s.host.input(s.root, 'k', 'say hello')).status).toBe('done');
  const [first, second] = s.requests as [Body, Body];
  expect(first.reasoning).toEqual({ effort: 'high' });
  // `tool_specs(interactive=False)`: no person reads a description, so bash asks for none.
  expect((first.tools as any[])[0].parameters).toEqual({
    type: 'object',
    properties: { command: { type: 'string' }, timeout_s: { type: 'integer', description: 'seconds before the command is killed' } },
    required: ['command'],
    additionalProperties: false,
  });
  expect(outputs(second)).toEqual([expect.stringMatching(/^hello\n\[exit 0, /)]);
  expect(texts(second).at(-1)).toEqual({
    role: 'developer',
    text: expect.stringMatching(
      /^\[harness\] turn 1 \| context [\d,]+ tokens \| total in [\d,]+ \(cached [\d,]+\) out [\d,]+ \| \$\d+\.\d\d \| \d+\.\d min elapsed$/,
    ),
  });
  expect((await items(s.file())).at(-1).content).toMatch(/^\[harness\] turn 2 \| context [\d,]+ tokens \|/);
});

it('refuses a timeout outside upstream\'s range in upstream\'s words, without running the command', async () => {
  const s = await start((n) => (n === 1 ? { command: 'echo ran', timeout_s: 0 } : 'ok'));
  await s.host.input(s.root, 'k', 'run it');
  expect(outputs(s.requests[1]!)).toEqual(['bash: timeout_s must be between 1 and 86400 seconds, got 0; the command was not run']);
});
