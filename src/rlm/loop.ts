/**
 * The RLM loop for FreeHand: a Recursive Language Model (arXiv:2512.24601) in place of FreeHand's ReAct loop.
 *
 * Everything of the FreeHand host stays: the editable transcript, the status line, the notes and repairs, and
 * FreeHand's bash. What changes is how the model acts. It has one tool, a Python REPL. Each message to it is
 * the REPL's `context` variable, and the model is told only its type, size and beginning. FreeHand's bash is a
 * function of the REPL, run as a Pi tool call of its own, whose output is a value and not context. `llm_query`
 * and `rlm_query` hand a part to a sub-agent: an agent like the root, with a REPL, a transcript and a context
 * of its own, whose answer is again a value. Below the session's depth a sub-call is one answer of the model
 * without tools, as the paper's is at its limit. A sub-call is a Pi conversation that the calling cell's tool
 * call owns, so stopping the parent stops it and its usage is the session's.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import {
  AgentDoc, AssistantEntry, configure, defineDoc, defineExtension, defineTool, GenerationTask, hook, section,
  type ConversationId, type DocumentReader, type EntryId, type ToolExecutionApi, type ToolRegistration,
} from '@earendil-works/pi-durable';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import { NOTE_PREFIX } from '../freehand/upstream.js';
import { contextMessage, hasFinal, parseFinal, textMeta } from './prompt.js';
import { Repl, type Query, type QueryResult, type ToolReply } from './repl.js';

export const REPL_DESCRIPTION = 'Run Python code in your REPL environment. Variables, imports and definitions stay for later calls. Returns what the code printed (stdout and stderr) and the value of a last-line expression, cut to the first 20,000 characters; the whole output is saved in a session log. timeout_s sets a positive timeout in seconds (default 120), not counting the time spent waiting for sub-LLM answers and bash commands; a call that runs longer is interrupted.';
export const REPL_PARAMETERS = obj({
  code: str({ minLength: 1 }),
  timeout_s: opt(int({ minimum: 1, maximum: 86_400 })),
});
/** Policies of the loop. */
export const RLM = {
  /** Characters of a cell's output the model is shown: the paper's constant-size view of stdout. */
  outputLimit: 20_000,
  timeoutS: 120,
  /** Sub-calls of one batch that run at once. */
  concurrency: 8,
  /** Levels of sub-agents below the root. */
  defaultDepth: 1,
  /** Times a reply that is not an answer (a missing variable in FINAL_VAR, a sub-agent's reply without FINAL) is sent back. */
  finalRetries: 3,
} as const;

/** How many agents are above this one: 0 for the root. A conversation without the document is a root. */
export const RlmDoc = defineDoc<{ depth: number }>({
  kind: 'pi-freehand.rlm', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ depth: 0 }), checkpointWhen: () => true,
});

export type RlmLoopOptions = {
  /** Where a conversation keeps its files: its REPL's variables and logs go in `rlm/` there. */
  directory: (conversationId: ConversationId) => string;
  /** The system prompt of an agent. */
  prompt: (conversationId: ConversationId) => string;
  /** The bash the REPL's `bash()` runs. The model is never offered it. */
  bash: ToolRegistration;
  /** Levels of sub-agents below the root; below them a sub-call is a plain model call. */
  maxDepth: number;
  /** Variables of the environment a conversation's REPL process gets besides the host's. */
  env?: (conversationId: ConversationId) => Record<string, string>;
  /** The interpreter; `PI_RLM_PYTHON` or `python3` otherwise. */
  python?: string;
};
/** What a sub-agent is told when its reply does not mark an answer. */
const NO_FINAL = `${NOTE_PREFIX}Your reply has no FINAL(...) or FINAL_VAR(...), so it was not returned as your answer. If the task is done, reply with FINAL(your answer) or FINAL_VAR(variable_name). If it is not, continue the work in the REPL.`;
export type FinalAnswer = { ok: true; text: string } | { ok: false; error: string };

async function pool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await work(items[index]!); }
  }));
  return results;
}
const textOf = (message: { content: readonly { type: string; text?: string }[] }) =>
  message.content.flatMap((part) => part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n');

export function createRlmLoop(options: RlmLoopOptions) {
  const python = options.python ?? process.env.PI_RLM_PYTHON ?? 'python3';
  const repls = new Map<ConversationId, Repl>();
  const retries = new Map<ConversationId, number>();
  let closed = false;
  const directory = (id: ConversationId) => join(options.directory(id), 'rlm');
  async function replFor(id: ConversationId, read: DocumentReader, context: Context): Promise<Repl> {
    let repl = repls.get(id);
    if (!repl) {
      const cwd = (await read.snapshot(AgentDoc, id, context))?.cwd ?? process.cwd();
      if (closed) throw new Error('The session is closed.');
      repl = repls.get(id) ?? new Repl({ python, cwd, directory: directory(id), ...(options.env ? { env: options.env(id) } : {}) });
      repls.set(id, repl);
    }
    return repl;
  }
  const written = (id: ConversationId, told: string) =>
    join(directory(id), 'messages', `${createHash('sha256').update(told).digest('hex')}.txt`);
  async function drop(id: ConversationId) {
    const repl = repls.get(id);
    repls.delete(id);
    retries.delete(id);
    await repl?.dispose();
  }
  /** What a reply gives as the answer: its text, FINAL's, or FINAL_VAR's variable as a string. */
  async function resolve(id: ConversationId, reply: string, read: DocumentReader, context: Context): Promise<FinalAnswer> {
    const parsed = parseFinal(reply);
    if (parsed.kind === 'text') return { ok: true, text: parsed.text };
    const value = await (await replFor(id, read, context)).variable(parsed.name);
    if (value.ok) return value;
    return { ok: false, error: `${NOTE_PREFIX}Variable '${parsed.name}' not found in the REPL. Variables there: ${value.names.join(', ') || 'none'}. Create the variable in the REPL first, or answer with FINAL(...).` };
  }

  /** A model without tools or prompt: what a sub-call below the last level of sub-agents asks. */
  const sub = defineExtension({ name: 'pi-freehand.rlm-sub' });

  async function subcall(query: Query, depth: number, api: ToolExecutionApi, context: Context): Promise<QueryResult> {
    const full = depth < options.maxDepth;
    const child = await api.commit(async (tx) => {
      const created = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } });
      // Starts as a copy of this conversation's agent: an agent like this one. A plain call takes all of it away.
      if (full) (await tx.doc(RlmDoc, created.id)).depth = depth + 1;
      else await configure(tx, created.id, { extensions: [sub], tools: [], modelTools: [] });
      return created.id;
    }, context);
    try {
      let content: string;
      if (full) {
        // The sub-agent starts as the root does: its context is a variable, and it is told what kind of thing that is.
        await mkdir(directory(child), { recursive: true, mode: 0o700 });
        if (query.kind === 'rlm') await rename(query.path, join(directory(child), 'context.pkl'));
        else await writeFile(join(directory(child), 'context.txt'), query.prompt, { mode: 0o600 });
        content = contextMessage(query.meta, query.kind === 'rlm' ? query.query : undefined);
      } else if (query.kind === 'rlm') {
        await rm(query.path, { force: true });
        content = query.fallback;
      } else content = query.prompt;
      const conversation = await api.conversation(child, context);
      if (!conversation) throw new Error('The sub-call has no conversation.');
      const submission = await conversation.submit({ type: 'input', content, requestId: `rlm:${child}` }, context);
      const settled = await submission.wait(context);
      // The end of a sub-agent's turn (its status line, its file) is its run's last step; let it finish.
      await conversation.waitForIdle(context);
      if (settled.status !== 'done' || (settled.type !== 'input' && settled.type !== 'continue')) {
        const why = 'reason' in settled && typeof settled.reason === 'string' ? `: ${settled.reason}` : '';
        return { ok: false, error: `the sub-call gave no answer (${settled.status}${why})` };
      }
      const entry = await api.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
      const reply = (entry?.model ?? []).flatMap((message) => message.role === 'assistant' ? [textOf(message)] : []).join('\n');
      if (!full) return { ok: true, text: reply };
      // Still unmarked after it was sent back: not an answer. The caller sees how it began and can ask again.
      if (!hasFinal(reply)) return { ok: false, error: `the sub-agent ended without FINAL(...) or FINAL_VAR(...). Its last reply began: ${reply.trim().slice(0, 500) || '(nothing)'}` };
      const answer = await resolve(child, reply, api, context);
      return answer.ok ? answer : { ok: false, error: answer.error };
    } finally {
      if (full) await drop(child);
    }
  }

  /** The host's bash, for the REPL's code to call. */
  const bash = { ...options.bash, callers: ['tools'] as const };

  const repl = defineTool({
    name: 'repl', description: REPL_DESCRIPTION, parameters: REPL_PARAMETERS,
    // A cell's effects on files and on the REPL are never done twice: a call a crash cut is `interrupted`.
    replay: 'unsafe', executionMode: 'sequential',
    // The shown text is at most the limit and a few lines of notes; these only catch a fault.
    outputLimits: { maxBytes: 4 * RLM.outputLimit + 4_000, maxLines: RLM.outputLimit + 100, retain: 'head' },
    execute: async (args, api, context) => {
      const id = api.conversationId;
      const outputs = join(directory(id), 'outputs');
      await mkdir(outputs, { recursive: true, mode: 0o700 });
      const logPath = await api.memo('rlm.output-path', join(outputs, `${randomUUID()}.log`), context);
      const depth = (await api.snapshot(RlmDoc, id, context))?.depth ?? 0;
      const timeout = args.timeout_s ?? RLM.timeoutS;
      // Every tool of the agent that code may call is a function of the REPL.
      const functions = (await api.agent(context)).callable.map((tool) => tool.name).filter((name) => name !== 'repl');
      const call = async (name: string, input: Record<string, unknown>): Promise<ToolReply> => {
        const nested = await api.executeTool(name, input as never, context, { progress: false });
        const said = typeof nested.structuredOutput === 'string' ? nested.structuredOutput : JSON.stringify(nested.structuredOutput ?? '');
        // A call Pi refused (unknown tool, invalid arguments) has no output: it raises in the REPL.
        if (nested.structuredOutput === undefined && nested.isError) {
          return { ok: false, error: nested.diagnostics.map((d) => d.message).join('\n') || 'the call failed' };
        }
        return { ok: true, output: said, isError: nested.isError, details: nested.details ?? null };
      };
      // A screen shows a running cell's sub-calls from these; the result's details replace them.
      let started = 0, ended = 0;
      const progress = () => { void api.details({ subcalls: started, subcallsDone: ended }, context).catch(() => undefined); };
      const result = await (await replFor(id, api, context)).run(args.code, {
        timeoutS: timeout, limit: RLM.outputLimit, logPath, signal: context.abortSignal, tools: functions, onTool: call,
        onQuery: (queries) => {
          started += queries.length;
          progress();
          return pool(queries, RLM.concurrency, async (query) => {
            try { return await subcall(query, depth, api, context); }
            finally { ended += 1; progress(); }
          });
        },
      });
      const lines: string[] = [];
      if (result.restarted) {
        lines.push(`[The REPL process was restarted. Variables it has again: ${result.restarted.restored.join(', ') || 'none'}. Lost: ${result.restarted.lost.join(', ') || 'none'}.]`);
      }
      lines.push(result.output || '(no output)');
      if (result.total > RLM.outputLimit) {
        lines.push(`[... truncated: these are the first ${RLM.outputLimit} of ${result.total} characters; the whole output is in ${logPath}]`);
      }
      if (result.timedOut) lines.push(`[Timed out after ${timeout} seconds; the call was interrupted.]`);
      return {
        output: [{ type: 'text', text: lines.join('\n') }], isError: result.error,
        details: { logPath, characters: result.total, truncated: result.total > RLM.outputLimit, subcalls: result.queries, toolCalls: result.toolCalls, unsaved: result.unsaved, timedOut: result.timedOut },
      };
    },
  });

  const extension = defineExtension({
    name: 'pi-freehand.rlm',
    sections: [section('runtime', ({ conversationId }) => options.prompt(conversationId), { tag: false })],
    tools: [repl, bash],
    hooks: [
      hook(GenerationTask, {
        // A reply that is not an answer yet is sent back, as the paper's loop does: FINAL_VAR of a variable that
        // is not there, and a sub-agent's reply without FINAL or FINAL_VAR.
        onYield: async (answer, api, context) => {
          const id = api.conversationId;
          const tried = retries.get(id) ?? 0;
          if (tried >= RLM.finalRetries) return undefined;
          const reply = textOf(answer);
          // A sub-agent's reply is a function's return value, so only a marked answer is one: plain text may be
          // a remark made on the way. The root's plain reply stands: a person reads it.
          if (!hasFinal(reply) && ((await api.snapshot(RlmDoc, id, context))?.depth ?? 0) > 0) {
            retries.set(id, tried + 1);
            return { kind: 'continue', continue: NO_FINAL };
          }
          const final = await resolve(id, reply, api, context);
          if (final.ok) { retries.delete(id); return undefined; }
          retries.set(id, tried + 1);
          return { kind: 'continue', continue: final.error };
        },
      }),
    ],
  });

  return {
    extension, sub, tools: [repl, bash], modelTools: [repl],
    /** Where a conversation's REPL keeps its variables, its context and the logs of its output. */
    directory,
    /** Make a message the `context` variable of a conversation's REPL; returns what the model is told of it. */
    async offload(id: ConversationId, text: string, read: DocumentReader, context: Context): Promise<void> {
      await mkdir(directory(id), { recursive: true, mode: 0o700 });
      const path = join(directory(id), `message-${randomUUID()}.txt`);
      await writeFile(path, text, { mode: 0o600 });
      try { await (await replFor(id, read, context)).set('context', path); }
      finally { await rm(path, { force: true }); }
      // Kept for a person's screen, which shows what they wrote and not what the model was told of it.
      await mkdir(join(directory(id), 'messages'), { recursive: true, mode: 0o700 });
      await writeFile(written(id, contextMessage(textMeta(text))), text, { mode: 0o600 });
    },
    /** What the person wrote, for what the model was told of it; nothing for a message that is not one of theirs. */
    async source(id: ConversationId, told: string): Promise<string | undefined> {
      try { return await readFile(written(id, told), 'utf8'); } catch { return undefined; }
    },
    /** What the model is told of a message that is its context. */
    message: (text: string) => contextMessage(textMeta(text)),
    /** The answer a reply stands for, kept beside the REPL so that it is the same when asked again. */
    async final(id: ConversationId, entry: EntryId, reply: string, read: DocumentReader, context: Context): Promise<string> {
      const path = join(directory(id), `final-${entry}.txt`);
      try { return await readFile(path, 'utf8'); } catch { /* not resolved yet */ }
      const answer = await resolve(id, reply, read, context);
      const text = answer.ok ? answer.text : `Error: ${answer.error}`;
      await mkdir(directory(id), { recursive: true, mode: 0o700 });
      await writeFile(path, text, { mode: 0o600 });
      return text;
    },
    /** Stop every REPL process. Their variables stay on disk for the session's next process. */
    async dispose() {
      closed = true;
      await Promise.all([...repls.keys()].map(drop));
    },
  };
}
