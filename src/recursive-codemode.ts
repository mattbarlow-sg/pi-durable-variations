/**
 * FreeHand for a host that delegates through its shell. Each child runs this same
 * extension in its own conversation. Pi owns the Code Mode journal and forkable
 * store; the host owns child lifetimes, working directories and command policy.
 */
import type { Context } from '@earendil-works/chord/context';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import {
  AssistantEntry, CompactionTask, defineDoc, defineExtension, hook, section,
  type Agent, type ConversationId, type ToolExecutionApi, type Tx,
} from '@earendil-works/pi-durable';
import { createCodemodeTool } from '@earendil-works/pi-durable/codemode';
import type { createFreeHandShellTool } from './freehand/bash.js';
import { createNativeScheduler } from './freehand/native-scheduler.js';
import { renderPrompt } from './freehand/upstream.js';

/** A tool of the host's that scripts may call beside Bash, such as its delegation. */
export type ScriptFunction = {
  /** The tool's name, which is the function's: `tools.<name>(args)`. */
  name: string;
  /** One sentence for the prompt, after Bash's: how a script calls it and what it returns. */
  prompt: string;
};

type Options = Pick<Parameters<typeof createNativeScheduler>[0], 'file' | 'harness' | 'models' | 'links'> & {
  /** The host may wrap FreeHand's Bash to mediate commands during execution. */
  bash: ReturnType<typeof createFreeHandShellTool>;
  /**
   * Tools of the host's that scripts may call as functions beside Bash. The host installs each tool itself,
   * with `callers: ['tools']`, and the tool decides who may call it. Every other tool of the host stays
   * outside scripts. What a function returns goes to the script, as Bash's output does.
   */
  functions?: readonly ScriptFunction[];
};

/** The most characters of a failed command's output that its error holds. A longer output is left in its log. */
export const FAILURE_SHOWN = 1_000;

/**
 * What a script is given for a failed command. A failure rejects the script's promise, and a script that does
 * not catch it ends with the error's words in the model's context. So the error holds the output only when it
 * is short: a longer one is replaced by the exit line and the path of the log that holds all of it, which a
 * script reads with another command when it wants it.
 */
export function offloadFailure<T extends object>(result: T): T {
  const given = result as { output?: unknown; isError?: unknown; details?: unknown };
  if (given.isError !== true || !Array.isArray(given.output) || given.output.length !== 1) return result;
  const only = given.output[0] as { type?: unknown; text?: unknown } | null;
  const details = given.details as { logPath?: unknown } | null | undefined;
  if (only?.type !== 'text' || typeof only.text !== 'string' || typeof details?.logPath !== 'string') return result;
  const at = only.text.lastIndexOf('\n');
  // No line break: the exit line alone, with no output before it.
  if (at < 0 || Array.from(only.text.slice(0, at)).length <= FAILURE_SHOWN) return result;
  const text = `${only.text.slice(at + 1)}\n[output not shown: all of it is in ${details.logPath}]`;
  return { ...result, output: [{ type: 'text', text }] };
}

function functionNames(functions: readonly ScriptFunction[], reserved: string): ReadonlySet<string> {
  const names = new Set<string>();
  for (const { name, prompt } of functions) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`A script function's name is an identifier, and "${name}" is not.`);
    if (name === 'bash' || name === reserved || names.has(name)) throw new Error(`The script function "${name}" is already there.`);
    if (!prompt.trim() || /[\r\n]/.test(prompt)) throw new Error(`The script function "${name}" needs one line for the prompt.`);
    names.add(name);
  }
  return names;
}

// The host may have private tools, including ones that Bash invokes itself.
// Filter both VM bindings and discovery. No pending host namespaces either.
function scriptAgent(agent: Agent, functions: ReadonlySet<string>): Agent {
  return { ...agent, callable: agent.callable.filter(t => t.name === 'bash' || functions.has(t.name)), extensions: [], deferred: [] };
}

function scriptApi(api: ToolExecutionApi, functions: ReadonlySet<string>): ToolExecutionApi {
  // Pi assigns each call its own stable journal key. Admit independent jobs
  // immediately, preserving each call's cancellation context and timeout.
  const dispatch = ((name, args, ctx, options) => {
    if ((name !== 'bash' && !functions.has(name)) || options?.namespace !== undefined) {
      throw new Error(functions.size ? `Only bash, ${[...functions].join(', ')} are available to scripts.` : 'Only bash is available to scripts.');
    }
    ctx.abortSignal?.throwIfAborted();
    // Either overload passes through: Pi's Code Mode starts a call with wait: false, then awaits its result.
    return api.executeTool(name, args, ctx, options as never);
  }) as ToolExecutionApi['executeTool'];
  return {
    ...api,
    // A remote shell's execution environment may implement file operations on
    // the host. A script must never spill oversized results to that filesystem.
    env: undefined,
    agent: async ctx => scriptAgent(await api.agent(ctx), functions),
    executeTool: dispatch,
  };
}

export function createRecursiveCodeMode({ bash, functions = [], ...options }: Options) {
  if (bash.name !== 'bash') throw new Error('FreeHand requires the bash tool.');
  const scheduler = createNativeScheduler({ ...options, nativeProvider: true });
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
  const code = createCodemodeTool({ sandbox, models: false });
  const admitted = functionNames(functions, code.name);
  // Only a script calls this Bash, so only a script's failures are shortened.
  const scripted: typeof bash = {
    ...bash,
    execute: (async (args, api, ctx) => offloadFailure(await bash.execute(args, api, ctx))) as typeof bash.execute,
  };
  const codemode: typeof code = {
    ...code,
    executionMode: 'sequential',
    async execute(args, api, ctx) {
      const result = await code.execute(args, scriptApi(api, admitted), ctx);
      // Pi's details include nested arguments and error text, even after a script
      // catches an error. Keep them in the nested tasks, out of the transcript.
      if (result.kind || !result.details) return result;
      const details = result.details;
      if (typeof details !== 'object' || Array.isArray(details) || !Array.isArray(details.calls)) return result;
      const calls = details.calls.flatMap(call => {
        if (!call || typeof call !== 'object' || Array.isArray(call)) return [];
        const { args: _args, error: _error, ...summary } = call;
        return [summary];
      });
      return { ...result, details: { ...details, calls } };
    },
  };
  const runtime = defineExtension({
    name: 'pi-freehand.recursive-codemode',
    tools: [codemode, { ...scripted, callers: ['tools'], replay: 'unsafe', executionMode: 'parallel' }],
    sections: [section('runtime', ({ conversationId, agent }) => {
      const tool = agent.tools.some(t => t.name === codemode.name)
        ? 'Tool: codemode. In JavaScript, await tools.bash({ command, description }) returns combined output and exit status as text. Set timeout_s per command (default 120 seconds). Calls run concurrently with Promise.all. Nonzero exits and timeouts throw; the error holds a short output, and for a longer one the path of its log. Promise.allSettled waits for every result even on failure.' + functions.map(each => ' ' + each.prompt.trim()).join('') + ' Only script output enters context.'
        : 'No tools are available.';
      return renderPrompt(options.file(conversationId)).replace('Tool: bash.', tool);
    }, { tag: false })],
    hooks: [hook(CompactionTask, { beforeCompact: () => ({ kind: 'decline' }) })],
  });
  return {
    extensions: [runtime, scheduler.extension],
    codemode,
    close: async () => { await sandbox.close(); },
  };
}

// The admission request is stable across recovery, even when prepare allocates a name.
const QueryInput = defineDoc<{ text: string }>({
  kind: 'pi-freehand.query-input', version: 1, scope: 'conversation', history: 'latest',
  fork: 'initial', initial: () => ({ text: '' }), checkpointWhen: () => true,
});

/**
 * A synchronous subquery for the host's shell command. The caller owns a fresh
 * conversation with the same agent definition. Only its answer returns to the
 * command. A host must enforce its recursion and concurrency limits in prepare.
 */
export async function runRecursiveQuery(api: ToolExecutionApi, ctx: Context, options: {
  /** Authorize and initialize the child in the creation commit. Return its single input. */
  prepare: (tx: Tx, child: ConversationId) => Promise<string>;
  /** Restore the child's execution environment before admission, also on recovery. */
  ready?: (child: ConversationId) => void;
}): Promise<string> {
  const child = await api.commit(async tx => {
    const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
    if (existing) return { id: existing.id, content: (await tx.doc(QueryInput, existing.id)).text };
    const { id } = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } });
    const content = await options.prepare(tx, id);
    if (!content.trim()) throw new Error('A recursive query needs a question.');
    (await tx.doc(QueryInput, id)).text = content;
    return { id, content };
  }, ctx);
  options.ready?.(child.id);
  const conversation = await api.conversation(child.id, ctx);
  if (!conversation) throw new Error('The query conversation is unavailable.');
  const pending = await conversation.submit({
    type: 'input', content: child.content, requestId: 'query:' + api.taskId,
  }, ctx);
  const result = await pending.wait(ctx);
  await conversation.waitForIdle(ctx);
  if (result.status !== 'done' || result.type !== 'input') {
    const reason = 'reason' in result ? result.reason : result.status;
    throw new Error('The query ended without an answer (' + reason + ').');
  }
  const entry = await api.commit(tx => tx.entry(AssistantEntry, result.answer), ctx);
  return (entry?.model ?? []).flatMap(message => message.role === 'assistant'
    ? message.content.flatMap(part => part.type === 'text' ? [part.text] : [])
    : []).join('\n');
}
