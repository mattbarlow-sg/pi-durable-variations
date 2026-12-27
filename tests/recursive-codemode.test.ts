/** A host can keep its own commands behind Bash without publishing their tools to scripts. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { Message } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, defineTool, Harness } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { obj } from '@earendil-works/pi-schema';
import { createFreeHandShellTool, createRecursiveCodeMode, FAILURE_SHOWN, nativeFilePath, offloadFailure, runRecursiveQuery } from '../src/index.js';

const script = (id: string, code: string) =>
  fauxAssistantMessage([fauxToolCall('codemode', { code }, { id })], { stopReason: 'toolUse' });

// Use the same transcript file the agent sees. Replace the first call and its result as a pair.
const edit = `'${process.execPath}' --input-type=module - <<'EDIT'
import { readFileSync, writeFileSync } from 'node:fs';
const path = process.env.FREEHAND_SESSION + '/transcript.json';
const file = JSON.parse(readFileSync(path, 'utf8'));
const at = file.items.findIndex(m => m.role === 'assistant' && m.content.some(p => p.id === 'compute'));
if (at < 0 || file.items[at + 1]?.toolCallId !== 'compute') throw Error('missing exchange');
file.items.splice(at, 2, { role: 'assistant', content: [{ type: 'text', text: 'Saved the total.' }] });
writeFileSync(path, JSON.stringify(file));
EDIT`;

it('exposes only Code Mode with Bash, preserving selected output, memory and stored values across restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recursive-code-'));
  const file = (id: number) => nativeFilePath(dir, id);
  const faux = fauxProvider({ models: [{ id: 'test', contextWindow: 100_000 }], tokensPerSecond: 1_000_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  const sent: Message[][] = [];
  let hostCalls = 0;
  const shellEvents: string[] = [];
  const shell = createFreeHandShellTool((id) => dirname(file(id)));
  const bash: typeof shell = {
    ...shell,
    execute: async (args, api, context) => {
      shellEvents.push('started');
      try {
        return await shell.execute(args, api, context);
      } finally {
        shellEvents.push('finished');
      }
    },
  };
  const backend = defineExtension({
    name: 'host',
    tools: [defineTool({
      name: 'privateDoor', description: 'Host-only capability.', parameters: obj({}), callers: ['tools'],
      execute: async () => { hostCalls++; return { output: [{ type: 'text', text: 'side effect' }] }; },
    })],
  });
  faux.setResponses([
    script('compute', `
      const [value, factor] = await Promise.all([
        tools.bash({ command: "touch left; until test -e right; do sleep 0.05; done; echo 6; cat data.txt", timeout_s: 5 }),
        tools.bash({ command: "touch right; until test -e left; do sleep 0.05; done; echo 7", timeout_s: 5 }),
      ]);
      store("total", parseInt(value) * parseInt(factor));
      let caught = false;
      try { await tools.bash({ command: "cat error.txt >&2; exit 7" }); } catch { caught = true; }
      console.log("caught=" + caught);
      let denied = false;
      try { await tools.privateDoor({}); } catch { denied = true; }
      console.log("denied=" + denied + " models=" + typeof models);
      console.log(await api("bash", "privateDoor"));
      console.log("selected=" + load("total"));
    `),
    script('edit', `console.log("kept=" + load("total")); await tools.bash({ command: ${JSON.stringify(edit)} });`),
    fauxAssistantMessage('Saved.'),
    script('recover', 'console.log("resumed=" + load("total"));'),
    fauxAssistantMessage('Done.'),
  ].map((response) => (request) => {
    sent.push(structuredClone(request.messages));
    return response;
  }));

  async function run(input: string) {
    let harness!: Harness;
    const runtime = createRecursiveCodeMode({
      file, harness: () => harness, models, bash,
    });
    const registry = createRegistry();
    const extensions = [...runtime.extensions, backend];
    for (const extension of extensions) registry.install(extension);
    try {
      harness = await Harness.open(await openNodeSqliteStorage(join(dir, 'state.sqlite')), {
        registry, models,
        env: ({ conversationId }) => new NodeExecutionEnv({ cwd: dir, shellEnv: { FREEHAND_SESSION: dirname(file(conversationId)) } }),
        settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 0 } },
      }, ctx);
      const root = await harness.root(ctx, {
        agent: {
          model: { provider: 'faux', modelId: 'test' }, extensions, modelTools: [runtime.codemode],
          compaction: { enabled: false },
        },
      });
      expect((await root.agent(ctx)).callable.map(t => t.name)).toContain('privateDoor');
      const submission = await root.submit({ type: 'input', content: input }, ctx);
      expect(await submission.wait(ctx)).toMatchObject({ status: 'done' });
      await root.waitForIdle(ctx);
      const before = (await root.context(ctx)).messages;
      await harness.waitForTask(await root.compact('Summarize', ctx), ctx);
      await root.waitForIdle(ctx);
      expect((await root.context(ctx)).messages).toEqual(before);
      const entries = (await root.entries({}, 200, undefined, ctx)).items;
      expect(entries.some(e => e.kind === 'pi.compaction')).toBe(false);
      expect(entries.filter(e => e.kind === 'pi-freehand.native-edit')).toMatchObject([{ data: { outcome: 'accepted' } }]);
      expect(JSON.stringify(entries)).toContain('selected=42');
      expect(await readFile(file(root.id), 'utf8')).not.toContain('selected=42');
    } finally {
      await harness?.close(ctx);
      await runtime.close();
    }
  }

  try {
    await writeFile(join(dir, 'data.txt'), 'RAW-SHELL-OUTPUT');
    await writeFile(join(dir, 'error.txt'), 'PRIVATE-ERROR-TEXT');
    await run('Compute and remember.');
    await run('Recall.');
    expect(sent).toHaveLength(5);
    expect(hostCalls).toBe(0);
    // Neither of the first two commands can finish successfully until the other has started.
    expect(shellEvents).toEqual(['started', 'started', 'finished', 'finished', 'started', 'finished', 'started', 'finished']);
    for (const messages of sent) {
      const system = messages.filter(m => m.role === 'system');
      expect(system.flatMap(m => m.toolsAdded ?? []).map(t => t.name)).toEqual(['codemode']);
      expect(JSON.stringify(system)).not.toContain('privateDoor');
      expect(JSON.stringify(messages)).not.toMatch(/Host-only capability|RAW-SHELL-OUTPUT|PRIVATE-ERROR-TEXT/);
    }
    const results = (index: number) => JSON.stringify(sent[index]!.filter(m => m.role === 'toolResult'));
    expect(results(1)).toContain('caught=true');
    expect(results(1)).toContain('denied=true models=undefined');
    expect(results(1)).toContain('tools.bash');
    expect(results(1)).toContain('selected=42');
    expect(results(2)).toContain('kept=42');
    expect(results(4)).toContain('resumed=42');
    for (const messages of sent.slice(2)) {
      expect(messages.some(m => m.role === 'assistant' && m.content.some(p => p.type === 'text' && p.text === 'Saved the total.'))).toBe(true);
      expect(JSON.stringify(messages)).not.toContain('selected=42');
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('runs a fresh child through the host and returns its answer to the script once, even on reattachment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recursive-child-'));
  const file = (id: number) => nativeFilePath(dir, id);
  const faux = fauxProvider({ models: [{ id: 'test', contextWindow: 100_000 }], tokensPerSecond: 1_000_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  const requests: Message[][] = [];
  const prepared: number[] = [];
  const children: number[] = [];
  const answers: string[] = [];
  const query = defineTool({
    name: 'host_query', parameters: obj({}), callers: ['tools'], replay: 'safe',
    description: 'Internal query handler.',
    execute: async (_, api, context) => {
      // Simulate re-entering the handler under the same owning task. The model runs only once.
      const ask = () => runRecursiveQuery(api, context, {
        prepare: async (_, id) => { prepared.push(id); return 'CHILD-GOAL'; },
        ready: id => { children.push(id); },
      });
      answers.push(await ask(), await ask());
      return { output: [{ type: 'text', text: answers[0]! }] };
    },
  });
  const backend = defineExtension({ name: 'host', tools: [query] });
  const shell = createFreeHandShellTool(id => dirname(file(id)));
  const bash: typeof shell = {
    ...shell,
    execute: async (args, api, context) => {
      // Stand in for the host's CLI dispatch. Only Bash can invoke this tool.
      if (args.command !== 'session query') return shell.execute(args, api, context);
      const reply = await api.executeTool('host_query', {}, context);
      return { output: [{ type: 'text', text: String(reply.structuredOutput) }], isError: reply.isError };
    },
  };
  let harness!: Harness;
  const runtime = createRecursiveCodeMode({ file, harness: () => harness, models, bash });
  const registry = createRegistry();
  const extensions = [...runtime.extensions, backend];
  for (const extension of extensions) registry.install(extension);
  faux.setResponses([
    script('seed', 'store("tag", "parent");'),
    script('ask', `
      const answer = await tools.bash({ command: "session query" });
      console.log(load("tag") + "=" + answer.split(":")[1]);
    `),
    script('child', `
      const value = await tools.bash({ command: "echo $((6 * 7))" });
      console.log("started=" + (load("tag") ?? "empty") + " computed=" + parseInt(value));
      store("tag", "child");
    `),
    fauxAssistantMessage('CHILD-ANSWER:42'),
    fauxAssistantMessage('Done.'),
  ].map(response => request => {
    requests.push(structuredClone(request.messages));
    return response;
  }));
  try {
    harness = await Harness.open(await openNodeSqliteStorage(join(dir, 'state.sqlite')), {
      models, registry,
      env: ({ conversationId }) => new NodeExecutionEnv({ cwd: dir, shellEnv: { FREEHAND_SESSION: dirname(file(conversationId)) } }),
      settings: { retry: { enabled: false }, compaction: { enabled: false } },
    }, ctx);
    const root = await harness.root(ctx, {
      agent: {
        model: { provider: 'faux', modelId: 'test' }, extensions, modelTools: [runtime.codemode],
        compaction: { enabled: false },
      },
    });
    const submission = await root.submit({ type: 'input', content: 'PARENT-ONLY' }, ctx);
    expect(await submission.wait(ctx)).toMatchObject({ status: 'done' });
    await root.waitForIdle(ctx);
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).not.toBe(root.id);
    expect(children).toEqual([prepared[0], prepared[0]]);
    expect(answers).toEqual(['CHILD-ANSWER:42', 'CHILD-ANSWER:42']);
    expect(requests).toHaveLength(5);
    for (const messages of requests) {
      const system = messages.filter(m => m.role === 'system');
      expect(system.flatMap(m => m.toolsAdded ?? []).map(t => t.name)).toEqual(['codemode']);
      expect(JSON.stringify(system)).not.toContain('host_query');
    }
    const child = JSON.stringify(requests.slice(2, 4));
    expect(child).toContain('CHILD-GOAL');
    expect(child).not.toContain('PARENT-ONLY');
    expect(child).toContain('started=empty computed=42');
    const parent = JSON.stringify(requests.at(-1));
    expect(parent).not.toMatch(/CHILD-GOAL|CHILD-ANSWER|started=empty/);
    expect(parent.match(/parent=42/g)).toHaveLength(1);
  } finally {
    await harness?.close(ctx);
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('keeps a long failed output out of the context, and gives scripts only the host functions that were named', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'recursive-offload-'));
  const file = (id: number) => nativeFilePath(dir, id);
  const faux = fauxProvider({ models: [{ id: 'test', contextWindow: 100_000 }], tokensPerSecond: 1_000_000 });
  const models = createModels();
  models.setProvider(faux.provider);
  const sent: Message[][] = [];
  let hidden = 0;
  const answer = 'CHILD-ANSWER-' + 'a'.repeat(60_000) + '-END';
  const backend = defineExtension({
    name: 'host',
    tools: [
      defineTool({
        name: 'delegate', description: 'Host delegation.', parameters: obj({}), callers: ['tools'],
        // Pi cuts a tool's text at its limits (51,200 bytes when none is named): a host that wants the whole
        // answer in the script's variable names limits that hold it.
        outputLimits: { maxBytes: 1_000_000, maxLines: 100_000, retain: 'tail' },
        execute: async () => ({ output: [{ type: 'text', text: answer }] }),
      }),
      defineTool({
        name: 'privateDoor', description: 'Host-only capability.', parameters: obj({}), callers: ['tools'],
        execute: async () => { hidden++; return { output: [{ type: 'text', text: 'side effect' }] }; },
      }),
    ],
  });
  // 30,000 characters of a marker that no script spells out, then a failure. Small: a few words, then a failure.
  const long = `'${process.execPath}' -e 'process.stdout.write(("SPILLED"+"-OUTPUT ").repeat(2000)); process.exit(3)'`;
  faux.setResponses([
    script('uncaught', `await tools.bash({ command: ${JSON.stringify(long)} });`),
    script('small', 'await tools.bash({ command: "echo SMALL-REASON >&2; exit 4" });'),
    script('caught', `
      let message = "";
      try { await tools.bash({ command: ${JSON.stringify(long)} }); } catch (error) { message = error.message; }
      const path = message.match(/all of it is in (.+)\\]$/)[1];
      const whole = await tools.bash({ command: "cat '" + path + "'" });
      console.log("exit=" + message.split("\\n")[0].slice(0, 7) + " short=" + (message.length < 400) + " read=" + whole.split("SPILLED" + "-OUTPUT").length);
    `),
    script('functions', `
      const child = await tools.delegate({});
      let denied = "";
      try { await tools.privateDoor({}); } catch (error) { denied = error.message; }
      console.log("length=" + child.length + " end=" + child.slice(-4) + " denied=" + denied);
    `),
    fauxAssistantMessage('Done.'),
  ].map((response) => (request) => {
    sent.push(structuredClone(request.messages));
    return response;
  }));
  const bash = createFreeHandShellTool((id) => dirname(file(id)));
  let harness!: Harness;
  const sentence = 'await tools.delegate({}) returns a child answer.';
  const runtime = createRecursiveCodeMode({ file, harness: () => harness, models, bash, functions: [{ name: 'delegate', prompt: sentence }] });
  const registry = createRegistry();
  const extensions = [...runtime.extensions, backend];
  for (const extension of extensions) registry.install(extension);
  try {
    harness = await Harness.open(await openNodeSqliteStorage(join(dir, 'state.sqlite')), {
      registry, models,
      env: ({ conversationId }) => new NodeExecutionEnv({ cwd: dir, shellEnv: { FREEHAND_SESSION: dirname(file(conversationId)) } }),
      settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 0 } },
    }, ctx);
    const root = await harness.root(ctx, {
      agent: { model: { provider: 'faux', modelId: 'test' }, extensions, modelTools: [runtime.codemode], compaction: { enabled: false } },
    });
    const submission = await root.submit({ type: 'input', content: 'Run them.' }, ctx);
    expect(await submission.wait(ctx)).toMatchObject({ status: 'done' });
    await root.waitForIdle(ctx);
    expect(sent).toHaveLength(5);
    const results = (index: number) => JSON.stringify(sent[index]!.filter(m => m.role === 'toolResult').at(-1));
    // The uncaught long failure: its exit line and where the output is, and none of the output.
    expect(results(1)).toContain('[exit 3, ');
    expect(results(1)).toMatch(/output not shown: all of it is in [^\]]+\.log\]/);
    for (const messages of sent) expect(JSON.stringify(messages)).not.toContain('SPILLED-OUTPUT');
    // A short failure still says why.
    expect(results(2)).toContain('SMALL-REASON');
    expect(results(2)).toContain('[exit 4, ');
    // A script that catches the failure reads all of the output from its log.
    expect(results(3)).toContain('exit=[exit 3 short=true read=2001');
    // The named host function returns its whole answer to a variable; the tool that was not named stays out.
    expect(results(4)).toContain(`length=${answer.length} end=-END denied=`);
    expect(results(4)).toMatch(/denied=[^"]*privateDoor/);
    expect(hidden).toBe(0);
    for (const messages of sent) expect(JSON.stringify(messages)).not.toContain('CHILD-ANSWER-');
    const system = JSON.stringify(sent[0]!.filter(m => m.role === 'system'));
    expect(system).toContain(sentence);
    expect(system).not.toContain('Host-only capability');
  } finally {
    await harness?.close(ctx);
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('refuses a script function that is no identifier, is taken or has no line for the prompt', () => {
  const bash = createFreeHandShellTool(() => tmpdir());
  const make = (functions: { name: string; prompt: string }[]) => () =>
    createRecursiveCodeMode({ file: () => join(tmpdir(), 'none'), harness: () => { throw new Error('unused'); }, models: createModels(), bash, functions });
  for (const name of ['bash', 'codemode', 'has space', '1st', '']) expect(make([{ name, prompt: 'One line.' }])).toThrow(/script function|identifier/);
  expect(make([{ name: 'delegate', prompt: 'One.' }, { name: 'delegate', prompt: 'Two.' }])).toThrow(/already there/);
  for (const prompt of ['', '  ', 'two\nlines']) expect(make([{ name: 'delegate', prompt }])).toThrow(/one line for the prompt/);
});

it('shortens only a long failure that has a log', () => {
  const tail = '[exit 1, 0.1s]';
  const failed = (text: string, details: unknown = { logPath: '/made/up.log' }) => ({ output: [{ type: 'text', text }], isError: true, details });
  const long = 'x'.repeat(FAILURE_SHOWN + 1);
  expect(offloadFailure(failed(`${long}\n${tail}`)).output).toEqual([{ type: 'text', text: `${tail}\n[output not shown: all of it is in /made/up.log]` }]);
  const kept = [
    failed(`${'x'.repeat(FAILURE_SHOWN)}\n${tail}`), failed(tail), failed(`${long}\n${tail}`, {}), failed(`${long}\n${tail}`, null),
    { output: [{ type: 'text', text: `${long}\n${tail}` }], details: { logPath: '/made/up.log' } },
    { ...failed(`${long}\n${tail}`), output: [{ type: 'text', text: long }, { type: 'text', text: tail }] },
  ];
  for (const each of kept) expect(offloadFailure(each)).toBe(each);
});
