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

type Options = Pick<Parameters<typeof createNativeScheduler>[0], 'file' | 'harness' | 'models' | 'links'> & {
  /** The host may wrap FreeHand's Bash to mediate commands during execution. */
  bash: ReturnType<typeof createFreeHandShellTool>;
};

// The host may have private tools, including ones that Bash invokes itself.
// Filter both VM bindings and discovery. No pending host namespaces either.
function scriptAgent(agent: Agent): Agent {
  return { ...agent, callable: agent.callable.filter(t => t.name === 'bash'), extensions: [], deferred: [] };
}

function scriptApi(api: ToolExecutionApi): ToolExecutionApi {
  // Pi assigns each call its own stable journal key. Admit independent jobs
  // immediately, preserving each call's cancellation context and timeout.
  const dispatch = ((name, args, ctx, options) => {
    if (options?.wait === false) throw new Error('Code Mode must await nested calls.');
    if (name !== 'bash' || options?.namespace !== undefined) throw new Error('Only bash is available to scripts.');
    ctx.abortSignal?.throwIfAborted();
    return api.executeTool(name, args, ctx, options);
  }) as ToolExecutionApi['executeTool'];
  return {
    ...api,
    // A remote shell's execution environment may implement file operations on
    // the host. A script must never spill oversized results to that filesystem.
    env: undefined,
    agent: async ctx => scriptAgent(await api.agent(ctx)),
    executeTool: dispatch,
  };
}

export function createRecursiveCodeMode({ bash, ...options }: Options) {
  if (bash.name !== 'bash') throw new Error('FreeHand requires the bash tool.');
  const scheduler = createNativeScheduler({ ...options, nativeProvider: true });
  const sandbox = new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 });
  const code = createCodemodeTool({ sandbox, models: false });
  const codemode: typeof code = {
    ...code,
    executionMode: 'sequential',
    async execute(args, api, ctx) {
      const result = await code.execute(args, scriptApi(api), ctx);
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
    tools: [codemode, { ...bash, callers: ['tools'], replay: 'unsafe', executionMode: 'parallel' }],
    sections: [section('runtime', ({ conversationId, agent }) => {
      const tool = agent.tools.some(t => t.name === codemode.name)
        ? 'Tool: codemode. In JavaScript, await tools.bash({ command, description }) returns combined output and exit status as text. Set timeout_s per command (default 120 seconds). Calls run concurrently with Promise.all. Nonzero exits and timeouts throw. Promise.allSettled waits for every result even on failure. Only script output enters context.'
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
