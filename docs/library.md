# Using `pi-freehand` as a library

The package root exports an ESM API with TypeScript declarations. Importing it does not launch either CLI, start a session or load the terminal UI. `NativeHost` is the same implementation the JSON commands and terminal use. There is no separate library session format.

## Install a local build

Use Node.js 22.19.0 or newer. From a checkout, run `npm ci` and `npm pack` (the `prepack` script builds `dist`). In a separate application, run `npm install /absolute/path/to/pi-freehand-0.1.0.tgz`, using the filename printed by `npm pack`. The package is private; no registry publication is needed. Use `.mjs`, `.mts` or `"type": "module"`. For TypeScript, install Node types and use `module: NodeNext`.

### Create a session and inspect it from the CLI

Run this in your application, in a trusted workspace. It creates an empty session without a provider call. Choose a new directory on first use. Add `.sessions/` to your application's `.gitignore` before running these examples. Session files can contain prompts and full command output.

```js
import { NativeHost, ROOT_CONVERSATION_ID as root } from 'pi-freehand';

const host = await NativeHost.open('.sessions/example', {
  create: { workspace: process.cwd(), model: 'openai/gpt-6-sol' },
});
try {
  console.log(host.directory, root, await host.settings(root));
} finally {
  await host.close();
}
```

Now use the executable installed by the same package:

```sh
./node_modules/.bin/pi-freehand inspect --session .sessions/example
./node_modules/.bin/pi-freehand interactive --session .sessions/example
```

Use Ctrl-D to exit before opening the session for writing again. The terminal defaults to the root conversation; pass `--conversation ID` to choose a fork. The workspace recorded at creation is used on reopen.

### Submit a turn from TypeScript

This example **requests inference**. Set provider credentials in the environment, never the prompt. Calls may cost money. The agent can run Bash without approval and modify files; use external isolation for untrusted work.

```ts
import { randomUUID } from 'node:crypto';
import { NativeHost, ROOT_CONVERSATION_ID as root, type BranchUsage } from 'pi-freehand';

const host = await NativeHost.open('.sessions/example', { expectedWorkspace: process.cwd() });
try {
  await host.checkAccess(root);
  const requestId = randomUUID(); // persist this before submitting if you need recovery
  const result = await host.input(root, requestId, 'Explain the files in this workspace.');
  if (result.status === 'done' && result.type !== 'write') {
    const { entries } = await host.transcript(root, result.answer);
    console.log(entries.at(-1)?.model);
  } else {
    console.error(result);
  }
  const usage: BranchUsage | undefined = await host.usage(root);
  console.log(usage);
} finally {
  await host.close();
}
```

## API and lifecycle

- **Open:** `NativeHost.open(directory, options)` accepts `NativeOpenOptions`. Supply `create: NativeHostConfig` only to initialize a new or empty directory. Required creation fields are `workspace` and `model`; optional fields are `thinking`, `maxTurns`, `keepRecentTokens`, `headless`, `baseUrl`, and `loop` with `rlmDepth` (the [RLM loop](rlm.md)); with that loop `host.final(conversationId, answer)` gives a turn's answer. `headless: true` runs as upstream's headless runtime does: the status line names no context window and no reasoning summary is asked for. `baseUrl` only accepts a local HTTP test adapter at `127.0.0.1` with an explicit port. The alternative `models` option injects a trusted Pi model registry; supply it on every writer open. `NativeHost.exists(directory)` is a discovery hint, not validation.
- **Ownership:** one writer per session. Serialize mutations on a conversation. Always `await host.close()` in `finally`. To inspect without a writer lease, open with `{ readOnly: true }` for an offline snapshot. `expectedWorkspace` guards against opening a session belonging to a different workspace; it is not a sandbox.
- **Configuration:** `host.config` is the frozen creation configuration. `settings(id)` reports the effective model and thinking level on a branch. `listModels()` and `checkAccess(id)` use the session's registry. `configure(id, change)` accepts `ConversationSettings` (`model`, `instructions`, `thinkingLevel`); `setThinking` delegates to it. `THINKING_LEVELS` lists valid choices.
- **Turns:** `input(id, key, prompt)` submits a message; during a running turn it is queued and the model gets it with its next call. `continue(id, key)` goes on from the context as it is. Use a distinct key per new operation; the same key is the same request. `pending(id)` returns the work that has not ended, such as a turn a closed session left running, and `resume(id, key?)` waits for it, by key or, without one, the newest. `interrupt(id)` stops the running turn; the model is told at its next call. Interruption is not rollback or a guarantee against duplicate external effects or charges.
- **History:** `inspect()`, `entries`, `transcript(id, at?)` and `context(id, at?)` expose native records and effective model history. `contextFile(id)` locates the conversation's `transcript.json`; see [the transcript file](native-edit-compiler.md). `fork(id, at, options?)` returns a new conversation ID, not a filesystem copy. `NativeForkOptions` can contain trusted host code; never pass untrusted data as executable options. `modelRef('provider/id')` converts a model string for Pi options. See [history and forks](native-host-cli.md).
- **Live views:** `window(id)` reads once. `watch(id)` observes commits on the same writer; read `watch.value`, subscribe with `watch.start(...)`, then `await watch.stop()` before closing. `transcriptRenderer(id)` can merge windows and load earlier entries. These are Pi Durable APIs, not terminal components.
- **Metering:** `usage(id)` returns the latest completed native meter for that branch. `branchUsage(entries, id)` gives the same projection from entries you already have. A fresh branch has no local meter (`undefined`), even if its transcript contains parent meters. `totalTokens` already includes cached input. `cost` is USD or `null` if unknown; `costEstimated` distinguishes estimates from reported prices. See [branch accounting](native-branch-meter.md).

## In your own harness

`NativeHost` owns a session directory, a SQLite database and a harness. A host that already has a Pi Durable harness can install the same behavior itself; the package root exports the pieces:

```ts
import { createFreeHandShellTool, createNativeScheduler, NativeAdmission, renderPrompt } from 'pi-freehand';
import { defineExtension, section } from '@earendil-works/pi-durable';

const file = (id: number) => `/data/transcripts/${id}/transcript.json`;
const freehand = createNativeScheduler({ file, harness: () => harness, models });
const tools = defineExtension({
  name: 'my-host.freehand-shell',
  tools: [createFreeHandShellTool((id) => `/data/transcripts/${id}`)],
  sections: [section('runtime', ({ conversationId }) => renderPrompt(file(conversationId)), { tag: false })],
});
// registry.install(freehand.extension); registry.install(tools); select both for the agent.
const admission = new NativeAdmission(harness, freehand.transcript); // optional: upstream's submit
```

Set `FREEHAND_SESSION` to the file's folder in the execution environment. If the model's shell runs with fewer rights than your process (a sandbox, a container), pass `links: 'refuse'` to `createNativeScheduler`, so that a link the shell puts at the file's name is not read by your process, keep the file in a folder the shell cannot replace, and give `createFreeHandShellTool` a folder the shell cannot write. Everything the model sees (the notes, the status line, taking an edit, undoing a rejected one) is in the extension's hooks and does not depend on who submits the input. See [parity](freehand-parity.md#using-it-in-another-harness).

## Skills

A skill is a directory with a `SKILL.md` that opens with its `name:` and `description:` (the [Agent Skills](https://agentskills.io) format). As upstream does, the model is told each skill's name, description and path once, before the person's words in the first message of a session, and reads the file itself with bash when a task matches. Nothing of a skill is in the context until then.

```ts
import { skillDirs, skillsContext } from 'pi-freehand';

const folders = skillDirs(join(homedir(), '.freehand'), [process.cwd()], homedir()); // upstream's places, or any folders
await host.input(root, requestId, (await skillsContext(folders)) + 'Cut the 2.0 release.'); // first message only
```

`skillsContext(folders)` is `''` when there is no skill to tell of, so a session without skills starts as it always did. The host names the folders: the library reads no settings and asks no one whether a folder is trusted, so pass a project's folders only where its files are trusted. With the person's home as the third argument, `skillDirs` also names `~/.agents/skills` before FreeHand's own and never takes the home folder for a project. A later folder replaces a skill of the same name from an earlier one. The first 64 KiB of a `SKILL.md` are read for its header. A skill with `disable-model-invocation: true`, or whose header does not close within what is read, is found (`skills`) and not told to the model; `useSkillMessage(skill, words)` is the message that asks for one skill by name.

Where the model's shell reaches a folder by another path than the host does (a container, a sandbox with its own mounts), name both: `{ folder: '/host/skills', shownAs: '/mnt/skills' }`. `skills`, `skillsBlock` and `contextBlock` are the same steps one at a time, for a host that puts more than skills before the first message.

## Package verification

From the checkout run `npm run check` and `npm run check:package`. The package check needs npm access to install dependencies. For the terminal step it uses Python 3.9+ (`python3` with the standard `pty` module) on macOS and util-linux `/usr/bin/script` on Linux.

It installs the tarball in a temporary consumer, checks the license and third-party notices, compiles a strict TypeScript client and checks that importing the library loads no CLI or TUI. The library, JSON binary and terminal each submit a turn to one local scripted server using the same session. A final JSON transcript check verifies all three turns. No provider key is passed to that consumer.

## Recursive Code Mode

An application that already owns a Pi Durable harness can install FreeHand in that harness.
Register the returned extensions before opening the harness, and apply the same agent settings to
every agent, including children. This example uses a host-provided transcript path and Bash tool.

```ts
import { createFreeHandShellTool, createRecursiveCodeMode } from 'pi-freehand';

const loop = createRecursiveCodeMode({
  file: transcriptFile,
  harness: () => harness,
  models,
  links: 'refuse',
  bash: createFreeHandShellTool(agentDirectory),
});
for (const extension of loop.extensions) registry.install(extension);
const agent = { model, modelTools: [loop.codemode], compaction: { enabled: false } };
```

Provide a working shell environment with `FREEHAND_SESSION` set to the directory of
`transcript.json`. After closing the harness, await `loop.close()`. The default CLI
and Python RLM loop keep their existing behavior.

The model calls `codemode`. In each script, `await tools.bash({ command, description })`
returns text. Nonzero exits throw. The error holds the output when it is at most 1,000 characters
(`FAILURE_SHOWN`); a longer one is left in its log and the error holds the exit line and the log's
path, so a failure a script does not catch never puts a long output in the context. A script that
wants the output reads the log with another command. Use `console.log` for selected
output and `store` and `load` for small values across calls. Pi journals the calls and
copies the store at the fork point. Each command has its own `timeout_s` (default 120 seconds).
Await one call at a time for ordered work. For independent jobs, `await Promise.all(jobs.map(job => tools.bash(job)))`
runs them concurrently and returns results in input order. A timeout or failed command
rejects its promise. Use `Promise.allSettled` to wait for every job even when one fails.
A crash never retries an interrupted shell command.
The shell saves complete output to its log. Code Mode cannot spill files onto the host.

The host supplies its delegation command through Bash and chooses whether children start
fresh or fork. Private host tools stay outside script discovery and dispatch.

To offer a host tool to scripts as a function beside Bash, such as delegation whose answer should
land in a variable, name it in `functions`: `functions: [{ name: 'delegate', prompt: 'await
tools.delegate({ instructions }) returns the child\'s answer.' }]`. Install the tool yourself with
`callers: ['tools']`; the tool decides who may call it. The sentence is added to the prompt after
Bash's. Pi cuts a tool's text at its `outputLimits` (51,200 bytes when it names none), so a function
whose whole answer a script should hold names limits that fit it. Every tool that is not named
stays outside scripts. The host is
responsible for enforcing permissions, deadlines and recursion limits in its command handler.

For a fresh child whose answer is a script value, call `runRecursiveQuery(api, ctx, options)`
from the tool serving the shell command. In `options.prepare(tx, childId)`, enforce the
host's recursion and concurrency limits, assign the child its identity and return the question.
The transaction runs once per owning task. Use `options.ready(childId)` to restore its shell
placement before submission. The child has a fresh conversation and store. The caller receives
the final text as a string. A repeated call from the same task reattaches to that query.
Use one task per independent question.
