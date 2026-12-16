import { mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { follow } from '../src/interactive/live.js';
import { transcript } from '../src/interactive/screen.js';
import type { Row } from '../src/interactive/types.js';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { NativeHost, ROOT_CONVERSATION_ID as root, type NativeHostConfig } from '../src/index.js';
import { runNativeCli } from '../src/cli.js';
import { runJob } from '../src/benchmark/worker.js';
import { plan } from '../src/benchmark/runner.js';
import { contextMessage, parseFinal, rlmPrompt, textMeta } from '../src/rlm/prompt.js';

const paths: string[] = [];
const hosts: NativeHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.close()));
  await Promise.all(paths.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
async function setup(extra: Partial<NativeHostConfig> = {}) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'rlm-test-'))); paths.push(workspace);
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  const models = createModels(); models.setProvider(faux.provider);
  const session = join(workspace, 'session');
  const host = await NativeHost.open(session, { create: { workspace, model: 'faux/faux-1', loop: 'rlm', ...extra }, models }); hosts.push(host);
  /** One turn: the submission, and the answer its reply stands for. */
  const turn = async (prompt: string, key = 'first') => {
    const submission = await host.input(root, key, prompt);
    if (submission.type === 'write' || submission.status !== 'done') throw new Error(`Turn not done: ${JSON.stringify(submission)}`);
    return host.final(root, submission.answer);
  };
  return { workspace, session, faux, models, host, turn };
}
const cell = (code: string, timeout_s?: number) =>
  fauxAssistantMessage([fauxToolCall('repl', { code, ...(timeout_s ? { timeout_s } : {}) })], { stopReason: 'toolUse' });
type Request = Parameters<Extract<Parameters<ReturnType<typeof fauxProvider>['setResponses']>[0][number], Function>>[0];
const toolsOf = (request: Request) => request.messages.flatMap((m) => m.role === 'system' ? m.toolsAdded ?? [] : []).map((t) => t.name);
const results = (request: Request) => request.messages.filter((m) => m.role === 'toolResult').map((m) => JSON.stringify(m.content));
const users = (request: Request) => request.messages.filter((m) => m.role === 'user')
  .map((m) => typeof m.content === 'string' ? m.content : m.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n'));
/** What a sub-agent is told its context begins with, or a plain call's whole prompt. */
const asked = (request: Request) => /It begins:\n([\s\S]*?)\n\n/.exec(users(request)[0]!)?.[1] ?? users(request)[0]!;

describe('FreeHand with the RLM loop', () => {
  it('offers only the REPL, keeps the message out of the context, and keeps FreeHand around it', async () => {
    const { faux, session, turn } = await setup();
    const prompt = `What is the magic number? ${'filler '.repeat(200)}The magic number is 4711.`;
    faux.setResponses([
      (request) => {
        expect(toolsOf(request)).toEqual(['repl']);
        const sent = JSON.stringify(request.messages);
        expect(sent).toContain(`Your context is a str with ${prompt.length} total characters`);
        expect(sent).toContain('What is the magic number?');
        expect(sent).not.toContain('4711');
        // FreeHand's prompt, with the REPL where its bash was.
        expect(sent).toContain('You are a coding agent. You run inside a minimal framework');
        expect(sent).toContain('Tool: repl.');
        expect(sent).not.toContain('Tool: bash.');
        expect(sent).toContain(join(session, 'sessions', '1', 'transcript.json'));
        return cell('import re\nnumber = re.search(r"number is (\\d+)", context).group(1)\nlen(context)');
      },
      (request) => {
        expect(results(request)[0]).toContain(String(prompt.length));
        // FreeHand's status line follows the turn, as with its own loop.
        expect(users(request).join('\n')).toContain('[harness] turn 1');
        expect(JSON.stringify(request.messages)).not.toContain('4711');
        return cell('doubled = int(number) * 2\nprint("ok")');
      },
      fauxAssistantMessage('FINAL_VAR(doubled)'),
    ]);
    expect(await turn(prompt)).toBe('9422');
    const transcript = JSON.parse(await readFile(join(session, 'sessions', '1', 'transcript.json'), 'utf8'));
    expect(JSON.stringify(transcript)).toContain('FINAL_VAR(doubled)');
  });

  it('has bash as a function whose output is a value, run as a Pi tool call', async () => {
    const { faux, workspace, host, turn } = await setup();
    faux.setResponses([
      cell('run = bash("printf %s $((1234 * 5678)); printf made > made.txt; exit 3", timeout_s=5)\nprint(run.exit_code, run.is_error, len(run))'),
      (request) => {
        expect(results(request)[0]).toContain('3 True');
        expect(JSON.stringify(request.messages)).not.toContain('7006652');
        return cell('slow = bash("sleep 30", timeout_s=1)\nprint(slow)\nprint(sorted(n for n in ("bash", "llm_query", "rlm_query", "repl") if n in globals()))');
      },
      (request) => {
        expect(results(request)[1]).toContain('[killed after 1s timeout]');
        expect(results(request)[1]).toContain("['bash', 'llm_query', 'rlm_query']");
        return fauxAssistantMessage('FINAL_VAR(run)');
      },
    ]);
    expect(await turn('Use bash')).toBe('7006652\n[exit 3, 0.0s]');
    expect(await readFile(join(workspace, 'made.txt'), 'utf8')).toBe('made');
    // The model called one tool; bash ran below it, with FreeHand's log beside the transcript.
    const { entries } = await host.transcript(root);
    const calls = entries.flatMap((e) => e.model ?? []).flatMap((m) => m.role === 'assistant' ? m.content.filter((p) => p.type === 'toolCall').map((p) => p.name) : []);
    expect(calls).toEqual(['repl', 'repl']);
    expect((await readdir(join(host.directory, 'sessions', '1', 'outputs'))).length).toBe(2);
  });

  it('lets the model edit its transcript from the REPL', async () => {
    const { faux, turn } = await setup();
    faux.setResponses([
      cell('import json, os\npath = os.path.join(os.environ["FREEHAND_SESSION"], "transcript.json")\ndoc = json.load(open(path))\ndoc["items"].insert(1, {"role": "user", "content": "NOTE-TO-SELF"})\njson.dump(doc, open(path, "w"))\nprint(len(doc["items"]))'),
      (request) => {
        const sent = users(request).join('\n');
        expect(sent).toContain('[harness] loaded your edited transcript.json');
        expect(sent).toContain('NOTE-TO-SELF');
        return fauxAssistantMessage('FINAL(edited)');
      },
    ]);
    expect(await turn('Edit')).toBe('edited');
  });

  it('gives a sub-agent what the root has: a REPL, bash, a transcript and a context of its own', async () => {
    const { faux, session, host, turn } = await setup();
    faux.setResponses([
      cell('answer = llm_query("Summarize: " + "The quick brown fox. " * 40)\nprint(len(answer))'),
      (request) => {
        expect(toolsOf(request)).toEqual(['repl']);
        expect(JSON.stringify(request.messages)).toContain(join(session, 'sessions'));
        expect(users(request)[0]).toContain('Your context is a str with 851 total characters');
        expect(asked(request)).toContain('Summarize: The quick brown fox.');
        return cell('where = bash("pwd").splitlines()[0]\nmine = llm_query("leaf")\ndeep = rlm_query([1, 2], "Count")\nsummary = f"SECRET-{len(context)}-{mine}-{deep[:9]}"');
      },
      // The sub-agent is at the last level: what it asks is a plain model call.
      (request) => { expect(toolsOf(request)).toEqual([]); expect(JSON.stringify(request.messages)).not.toContain('REPL'); return fauxAssistantMessage('LEAF'); },
      (request) => { expect(toolsOf(request)).toEqual([]); return fauxAssistantMessage(`flat:${users(request)[0]}`); },
      fauxAssistantMessage('FINAL_VAR(summary)'),
      (request) => {
        expect(results(request)[0]).toContain('25');
        expect(JSON.stringify(request.messages)).not.toContain('SECRET-');
        return fauxAssistantMessage('FINAL_VAR(answer)');
      },
    ]);
    expect(await turn('Delegate')).toBe('SECRET-851-LEAF-flat:Coun');
    // Every conversation of the session, the sub-agent's included, counts in its usage and has its own files.
    const { conversations } = await host.inspect();
    expect(conversations).toHaveLength(4);
    const files = await Promise.all(conversations.map((c) => readdir(join(session, 'sessions', String(c.id))).catch((): string[] => [])));
    expect(files.filter((names) => names.includes('transcript.json'))).toHaveLength(2);
  });

  it('with depth 0 asks plain model calls, a batch in order', async () => {
    const { faux, turn } = await setup({ rlmDepth: 0 });
    const echo = (request: Request) => { expect(toolsOf(request)).toEqual([]); return fauxAssistantMessage(`echo:${users(request)[0]}`); };
    faux.setResponses([
      cell('batch = llm_query_batched(["a", "b", "c"])\ndeep = rlm_query([1, 2], "Count")\nprint(batch, deep)'),
      echo, echo, echo, echo,
      (request) => {
        expect(results(request)[0]).toContain("['echo:a', 'echo:b', 'echo:c']");
        expect(results(request)[0]).toContain('echo:Count\\n\\nContext:\\n[1, 2]');
        return fauxAssistantMessage('FINAL(done)');
      },
    ]);
    expect(await turn('Batch')).toBe('done');
  });

  it('shows a prefix of long output with its length, and keeps all of it in a log', async () => {
    const { faux, host, turn } = await setup();
    faux.setResponses([
      cell('print("x" * 50000 + "END")'),
      (request) => {
        const shown = results(request)[0]!;
        expect(shown.length).toBeLessThan(21_000);
        expect(shown).not.toContain('END');
        expect(shown).toContain('the first 20000 of 50004 characters');
        return fauxAssistantMessage('FINAL(ok)');
      },
    ]);
    await turn('Long');
    const result = (await host.transcript(root)).entries.flatMap((e) => e.model ?? []).find((m) => m.role === 'toolResult');
    if (result?.role !== 'toolResult') throw new Error('No tool result');
    const log = await readFile((result.details as { logPath: string }).logPath, 'utf8');
    expect(log.length).toBe(50_004); expect(log.endsWith('END\n')).toBe(true);
  });

  it('reports errors, interrupts a cell that runs too long, keeps the REPL, and sends back a missing FINAL_VAR', async () => {
    const { faux, turn } = await setup();
    faux.setResponses([
      cell('import subprocess\nkept = 7\nsubprocess.run("printf from-shell", shell=True)\n1 / 0'),
      (request) => {
        const shown = results(request)[0]!;
        expect(shown).toContain('from-shell'); expect(shown).toContain('ZeroDivisionError');
        expect(shown).not.toContain('_run');
        return cell('import time\nprint("started", flush=True)\ntime.sleep(30)', 1);
      },
      (request) => {
        const shown = results(request)[1]!;
        expect(shown).toContain('started'); expect(shown).toContain('Timed out after 1 seconds');
        return cell('print(kept + 1)');
      },
      (request) => { expect(results(request)[2]).toContain('8'); return fauxAssistantMessage('FINAL_VAR(missing)'); },
      (request) => {
        expect(users(request).join('\n')).toContain("Variable 'missing' not found");
        return fauxAssistantMessage('Plain reply');
      },
    ]);
    expect(await turn('Errors')).toBe('Plain reply');
  });

  it('makes each message the context, once', async () => {
    const { faux, host, turn } = await setup();
    faux.setResponses([
      cell('first = context'),
      fauxAssistantMessage('FINAL_VAR(first)'),
      (request) => {
        expect(users(request).join('\n')).toContain('Second message');
        return cell('print(first, "|", context)');
      },
      (request) => { expect(results(request).at(-1)).toContain('First message | Second message'); return fauxAssistantMessage('FINAL_VAR(context)'); },
    ]);
    expect(await turn('First message', 'one')).toBe('First message');
    expect(await turn('Second message', 'two')).toBe('Second message');
    // A request made before is the same request: it does not make its message the context again.
    expect(await host.input(root, 'one', 'First message')).toMatchObject({ status: 'done' });
    expect(faux.state.callCount).toBe(4);
    faux.setResponses([fauxAssistantMessage('FINAL_VAR(context)')]);
    expect(await host.final(root, (await host.continue(root, 'three') as { answer: number }).answer)).toBe('Second message');
  });
});

it('shows a person what they wrote and the answer a reply stands for in the terminal', async () => {
  const { faux, host, turn } = await setup();
  let rows: Row[] = [];
  const stop = await follow(host, root, (r) => { rows = r; });
  try {
    faux.setResponses([
      cell('report = "The report, " + context[-5:]'),
      fauxAssistantMessage('FINAL_VAR(missing)'),
      fauxAssistantMessage('FINAL_VAR(report)'),
      fauxAssistantMessage('FINAL(Second answer)'),
    ]);
    const long = `Write the report. ${'x'.repeat(400)} 12345`;
    expect(await turn(long, 'one')).toBe('The report, 12345');
    await turn('And again', 'two');
    await vi.waitFor(() => {
      expect(rows.filter((r) => r.kind === 'user').map((r) => r.text)).toEqual([long, 'And again']);
      // The reply that was sent back stays as the model wrote it; the answers are what they stand for.
      expect(rows.filter((r) => r.kind === 'assistant').map((r) => r.text)).toEqual(['FINAL_VAR(missing)', 'The report, 12345', 'Second answer']);
      expect(rows.find((r) => r.kind === 'tool')).toMatchObject({ text: 'report = "The report, " + context[-5:]', output: '(no output)' });
    });
    expect(JSON.stringify(rows)).not.toContain('Your context is a str');
  } finally { await stop(); }
});

it('sends back a sub-agent reply without FINAL, and gives its caller an error if none comes', async () => {
  const { faux, turn } = await setup();
  faux.setResponses([
    cell('good = llm_query("first")'),
    fauxAssistantMessage('I will look at the context now.'),
    (request) => {
      // The sub-agent is told that its reply was not returned.
      expect(users(request).at(-1)).toMatch(/^\[harness\] Your reply has no FINAL\(\.\.\.\) or FINAL_VAR/);
      return fauxAssistantMessage('FINAL(marked)');
    },
    cell('bad = llm_query("second")'),
    fauxAssistantMessage('Chatter 1'), fauxAssistantMessage('Chatter 2'), fauxAssistantMessage('Chatter 3'), fauxAssistantMessage('Chatter 4'),
    cell('both = good + " | " + bad'),
    // The root's own plain reply would stand; here it names the variable.
    fauxAssistantMessage('FINAL_VAR(both)'),
  ]);
  expect(await turn('Delegate twice')).toBe('marked | Error: the sub-agent ended without FINAL(...) or FINAL_VAR(...). Its last reply began: Chatter 4');
});

it('shows a cell as Python and the sub-agents it started, also while it runs', async () => {
  const { faux, host, turn } = await setup();
  let rows: Row[] = [];
  const seen: NonNullable<Row['subcalls']>[] = [];
  const stop = await follow(host, root, (r) => {
    rows = r;
    for (const row of r) if (row.running && row.subcalls) seen.push(row.subcalls);
  });
  try {
    faux.setResponses([
      cell('parts = llm_query_batched(["one", "two"])'),
      fauxAssistantMessage('FINAL(A)'),
      fauxAssistantMessage('FINAL(B)'),
      cell('n = 1'),
      fauxAssistantMessage('FINAL(done)'),
    ]);
    await turn('Delegate');
    await vi.waitFor(() => {
      const tools = rows.filter((r) => r.kind === 'tool');
      expect(tools[0]).toMatchObject({ python: true, subcalls: { count: 2, plain: false } });
      expect(tools[0]!.subcalls).not.toHaveProperty('done');
      // A cell without sub-calls says nothing of them.
      expect(tools[1]).toMatchObject({ python: true, text: 'n = 1' });
      expect(tools[1]).not.toHaveProperty('subcalls');
    });
    // While the cell waited, the screen was told of its two sub-agents.
    expect(seen.some((s) => s.count === 2)).toBe(true);
    const text = transcript({ rows, footer: '', busy: false, queued: 0, theme: 'auto' }, 100, false).lines.join('\n');
    expect(text).toContain('Ran 2 Python cells · 2 sub-agents');
    expect(transcript({ rows, footer: '', busy: false, queued: 0, theme: 'auto' }, 100, true).lines.join('\n')).toContain('>>> parts = llm_query_batched');
  } finally { await stop(); }
});

it('reopens with the variables that can be saved and tells the model what was lost', async () => {
  const { workspace, session, faux, host, models } = await setup();
  faux.setResponses([
    cell('import json\ndata = {"n": 41}\ndef helper():\n    return 1\nprint("saved")'),
    cell('open("marker", "a").write("x")\nimport time\ntime.sleep(30)'),
  ]);
  const waiting = host.input(root, 'first', 'Reopen').catch(() => undefined);
  await expect.poll(async () => readFile(join(workspace, 'marker'), 'utf8').catch(() => '')).toBe('x');
  await host.close(); await waiting;
  faux.setResponses([
    cell('print(json.dumps(data), "helper" in globals(), len(context))'),
    (request) => {
      const shown = results(request).at(-1)!;
      expect(shown).toContain('The REPL process was restarted');
      expect(shown).toMatch(/again: context, data/);
      expect(shown).toContain('Lost: helper');
      expect(shown).toContain('{\\"n\\": 41} False 6');
      return fauxAssistantMessage('FINAL_VAR(data)');
    },
  ]);
  const reopened = await NativeHost.open(session, { models }); hosts.push(reopened);
  expect(reopened.config).toMatchObject({ loop: 'rlm' });
  const resumed = await reopened.resume(root, 'first');
  if (resumed.type === 'write' || resumed.status !== 'done') throw new Error(JSON.stringify(resumed));
  expect(await reopened.final(root, resumed.answer)).toBe("{'n': 41}");
  expect(await readFile(join(workspace, 'marker'), 'utf8')).toBe('x');
});

it('runs as a benchmark arm on the FreeHand host, with sub-calls under the same request budget', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'rlm-bench-')); paths.push(parent);
  const directory = join(parent, 'trial'), workspace = join(parent, 'workspace');
  await mkdir(directory); await mkdir(workspace);
  const faux = fauxProvider({ tokensPerSecond: 100_000 });
  const models = createModels(); models.setProvider(faux.provider);
  faux.setResponses([
    cell('body = llm_query("Write the file body")\nbash(f"printf %s {body!r} > solution.mjs")'),
    fauxAssistantMessage('FINAL(export const fixed = true;)'),
    fauxAssistantMessage('FINAL(Fixed.)'),
  ]);
  const report = await runJob({ directory, workspace, provider: 'faux', model: 'faux-1', profile: 'rlm', thinking: 'off', prompt: 'Fix it',
    limits: { maxRequests: 8, maxOutputTokens: 2048, maxTurns: 8, deadlineMs: 10_000, maxCostUsd: 2 } }, models);
  expect(report).toMatchObject({ completed: true, answer: 'Fixed.', error: null });
  expect(report.dispatch.dispatches).toBe(3);
  expect(await readFile(join(workspace, 'solution.mjs'), 'utf8')).toBe('export const fixed = true;');
  expect(JSON.parse(await readFile(join(directory, 'session/native-host.json'), 'utf8'))).toMatchObject({ loop: 'rlm' });
  expect(plan({ tasks: ['ledger'], profiles: ['rlm', 'freehand'], repetitions: 1, seed: 1 }).map((t) => t.profile).sort()).toEqual(['freehand', 'rlm']);
});

describe('the RLM loop: options and prompt', () => {
  it('is chosen when a session is made, and FreeHand without it is as before', async () => {
    const workspace = await realpath(await mkdtemp(join(tmpdir(), 'rlm-cli-'))); paths.push(workspace);
    const models = createModels(); models.setProvider(fauxProvider().provider);
    const create = { workspace, model: 'faux/faux-1' };
    await expect(NativeHost.open(join(workspace, 'a'), { create: { ...create, loop: 'other' as never }, models })).rejects.toThrow(/react or rlm/);
    await expect(NativeHost.open(join(workspace, 'b'), { create: { ...create, rlmDepth: 2 }, models })).rejects.toThrow(/rlm loop/);
    await expect(NativeHost.open(join(workspace, 'c'), { create: { ...create, loop: 'rlm', rlmDepth: -1 }, models })).rejects.toThrow(/rlmDepth/);
    const session = join(workspace, 'cli');
    await runNativeCli(['init', '--session', session, '--workspace', workspace, '--model', 'openai/gpt-6-sol', '--loop', 'rlm', '--rlm-depth', '2']);
    const view = await NativeHost.open(session, { readOnly: true }); hosts.push(view);
    expect(view.config).toMatchObject({ loop: 'rlm', rlmDepth: 2 });
  });
  it('reads the final answer as the paper writes it', () => {
    expect(parseFinal('FINAL(42)')).toEqual({ kind: 'text', text: '42' });
    expect(parseFinal('So:\nFINAL(f(x) = (a + b))')).toEqual({ kind: 'text', text: 'f(x) = (a + b)' });
    expect(parseFinal('FINAL_VAR(final_answer)')).toEqual({ kind: 'variable', name: 'final_answer' });
    expect(parseFinal('FINAL_VAR("buffer")')).toEqual({ kind: 'variable', name: 'buffer' });
    expect(parseFinal(' no tags ')).toEqual({ kind: 'text', text: 'no tags' });
  });
  it('tells a short context whole and a long one by its beginning, in FreeHand\'s prompt', () => {
    expect(contextMessage(textMeta('Hi'))).toContain('That is all of it');
    const long = contextMessage(textMeta('a'.repeat(500)));
    expect(long).toContain('[500]'); expect(long).toContain('You have not seen the rest'); expect(long).not.toContain('a'.repeat(201));
    const prompt = rlmPrompt('/s/transcript.json');
    expect(prompt).toContain('Your editable context is stored in /s/transcript.json.');
    expect(prompt).toContain('FINAL_VAR(variable_name)');
    expect(prompt).not.toMatch(/\$\{|\{transcript_path\}|\{image_part\}|undefined/);
  });
});
