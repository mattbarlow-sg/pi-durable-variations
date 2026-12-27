/**
 * Upstream FreeHand's turn loop as hooks of Pi Durable's generation. Pi runs the loop; these hooks do
 * what upstream does around each model call, at the same moments:
 *
 * - before a request: take an edited `transcript.json`, tell the notes, write the file (`run_turn`, top);
 * - after a round's tools, and after the final answer: the same, with the status line (`run_turn`, end);
 * - after every answer: a good one accepts the transcript that was sent, a failed one is remembered so
 *   the next request can first repair what the service refused.
 *
 * Any host that installs this extension gets the same behavior. The hooks never refuse a request: a
 * step that was missed (a stop, a crash) is found and done by the next one.
 */
import type { Context } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  defineExtension,
  defineTask,
  GenerationTask,
  hook,
  hookTask,
  LiveDoc,
  ToolTask,
  type ConversationId,
  type EntryId,
  type Harness,
} from '@earendil-works/pi-durable';
import { Transcript, type WriterCheckpoint } from './native-edit-writer.js';
import type { TranscriptLinks } from './native-export-file.js';
import { INTERRUPTED_RESULT, NOTE_PREFIX, NOTES } from './upstream.js';

type Options = {
  /** The file of a conversation's transcript. */
  file: (conversationId: ConversationId) => string;
  harness: () => Harness;
  models: Pick<Models, 'getModel'>;
  /**
   * `refuse`: a transcript file that is a link is not read. For a host whose model runs its shell with fewer
   * rights than the host has (a sandbox, a container). Default `follow`, which is upstream's plain read.
   */
  links?: TranscriptLinks;
  /**
   * Upstream's headless run (`Agent.run` with `DEFAULT_CONFIG`, which is how its Harbor adapter runs a
   * task): `context_window` and `reasoning_summary` are null, so the status line names no window and no
   * reasoning summary is asked for. Default false, which is a session (`session.py`): it sets both.
   */
  headless?: boolean;
  /** Keep Pi's provider encoding (including Code Mode custom tool calls) in an embedding harness. */
  nativeProvider?: boolean;
  faults?: { writerCheckpoint?: (event: { conversationId: ConversationId; point: WriterCheckpoint }) => void };
};

/** Answers the output limit may cut in a row before the run ends with what it has. */
const MAX_CUTS = 3;
/** The APIs that take a developer message, which is what upstream's notes are on them. */
const DEVELOPER_NOTES = new Set(['openai-responses', 'openai-codex-responses', 'azure-openai-responses']);

/** `ResponsesProvider.note`: on a Responses API a harness note is a developer message, not the person's. */
export function developerNotes(api: string, payload: unknown): { payload: unknown } | undefined {
  if (!DEVELOPER_NOTES.has(api) || !payload || typeof payload !== 'object') return undefined;
  const input = (payload as { input?: unknown }).input;
  if (!Array.isArray(input)) return undefined;
  let changed = false;
  const next = input.map((item: unknown) => {
    if (!item || typeof item !== 'object') return item;
    const { role, content } = item as { role?: unknown; content?: unknown };
    if (role !== 'user' || !Array.isArray(content) || content.length !== 1) return item;
    const part = content[0] as { type?: unknown; text?: unknown } | null;
    if (part?.type !== 'input_text' || typeof part.text !== 'string' || !part.text.startsWith(NOTE_PREFIX)) return item;
    changed = true;
    return { ...item, role: 'developer' };
  });
  return changed ? { payload: { ...payload, input: next } } : undefined;
}

type Item = Record<string, unknown>;
const isItem = (value: unknown): value is Item => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * `Responses.body`: the request as upstream builds it. Pi's adapter puts the prompt, the tools and the
 * reasoning effort into the input list (a developer message, an `additional_tools` item and
 * `configuration_update` items, with a fixed `reasoning.effort` of medium beside them). Upstream sends
 * the prompt as `instructions`, the tools as `tools` and the effort as `reasoning.effort`, and its input
 * is the transcript and nothing else. This puts each of them where upstream has it, and sends an earlier
 * answer of the model with the fields upstream sends it with.
 *
 * `summaries` is upstream's `reasoning_summary`: a session asks for `auto`, a headless run for none.
 */
export function upstreamRequest(
  api: string,
  payload: unknown,
  summaries = true,
): { payload: unknown } | undefined {
  if (!DEVELOPER_NOTES.has(api) || !isItem(payload) || !Array.isArray(payload.input)) return undefined;
  const body: Item = { ...((developerNotes(api, payload)?.payload as Item | undefined) ?? payload) };
  let input = body.input as unknown[];
  // `tools`: one declaration, at the head, is the tool set of the whole request.
  const declared = input.filter((item) => isItem(item) && item.type === 'additional_tools');
  const head = input[0];
  if (declared.length === 1 && isItem(head) && head === declared[0] && Array.isArray(head.tools) && !body.tools) {
    body.tools = head.tools.map((tool) => {
      if (!isItem(tool)) return tool;
      const { strict: _strict, ...rest } = tool;
      return rest;
    });
    input = input.slice(1);
  }
  // `instructions`: the prompt is not an item of the transcript.
  const first = input[0];
  if (
    body.instructions === undefined &&
    isItem(first) &&
    first.type === undefined &&
    (first.role === 'developer' || first.role === 'system') &&
    typeof first.content === 'string'
  ) {
    body.instructions = first.content;
    input = input.slice(1);
  }
  // `reasoning.effort`: the effort of this call, in the field upstream sends it in.
  let effort: unknown;
  input = input.filter((item) => {
    if (!isItem(item) || item.type !== 'configuration_update') return true;
    if (isItem(item.reasoning) && item.reasoning.effort !== undefined) effort = item.reasoning.effort;
    return false;
  });
  if (isItem(body.reasoning)) {
    const { summary: _summary, ...reasoning } = body.reasoning;
    body.reasoning = {
      ...reasoning,
      ...(effort === undefined ? {} : { effort }),
      ...(summaries ? { summary: 'auto' } : {}),
    };
  }
  if (Array.isArray(body.tools) && body.tools.length) body.parallel_tool_calls = true;
  // `digest` and `body`: of what the model said, upstream keeps and sends back these fields and no others.
  // So an earlier answer carries no `id` or `status`, and its `phase` only where the service named one.
  input = input.map((item) => {
    if (!isItem(item)) return item;
    if (item.type === undefined && typeof item.role === 'string') return { type: 'message', ...item };
    const keep =
      item.type === 'message' && item.role === 'assistant'
        ? ['type', 'role', 'content', ...(typeof item.phase === 'string' && item.phase ? ['phase'] : [])]
        : item.type === 'function_call'
          ? ['type', 'call_id', 'name', 'arguments']
          : item.type === 'reasoning'
            ? ['type', 'summary', 'encrypted_content', 'content']
            : undefined;
    return keep ? Object.fromEntries(keep.filter((key) => key in item).map((key) => [key, item[key]])) : item;
  });
  body.input = input;
  return { payload: body };
}

export function createNativeScheduler(options: Options) {
  const transcripts = new Map<ConversationId, Transcript>();
  /** One per conversation, so the run's hooks and the host's calls take turns on the file. */
  async function transcript(id: ConversationId, ctx: Context): Promise<Transcript> {
    let found = transcripts.get(id);
    if (!found) {
      const c = await options.harness().conversation(id, ctx);
      if (!c) throw new Error(`Unknown conversation ${id}`);
      found = transcripts.get(id);
      if (!found) {
        found = new Transcript(
          options.harness(),
          c,
          options.file(id),
          options.models,
          (point) => options.faults?.writerCheckpoint?.({ conversationId: id, point }),
          options.links,
          options.headless !== true,
        );
        transcripts.set(id, found);
      }
    }
    return found;
  }
  /** The end of a turn, as a task of the run, so the next request waits for it and a crash repeats it. */
  const Boundary = defineTask<{ answer: EntryId }, { phase: 'apply' }, null>({
    name: 'pi-freehand.native-round',
    version: 1,
    initial: () => ({ phase: 'apply' }),
    phases: {
      apply: async (task, rt, ctx) => {
        await (await transcript(rt.conversationId, ctx)).sync(ctx, 'mid-turn', { answer: task.input.answer });
        await rt.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), ctx);
      },
    },
    abort: (_task, rt, ctx) => rt.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
  });
  const extension = defineExtension({
    name: 'pi-freehand.native-scheduler',
    tasks: [Boundary],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (_request, api, ctx) => {
          const t = await transcript(api.conversationId, ctx);
          const run = (await api.snapshot(LiveDoc, api.conversationId, ctx))?.run;
          await t.begin(ctx, run?.inputs[0] ?? null);
          // A request the service refused is repaired before it is made again, whoever asks for it.
          const repaired = await t.repair(ctx);
          const told = await t.sync(ctx, 'before the call');
          if (!repaired && !told) return undefined;
          return { messages: (await t.c.context(ctx)).messages };
        },
        beforeProviderRequest: ({ model, payload }) => options.nativeProvider
          ? developerNotes(model.api, payload)
          : upstreamRequest(model.api, payload, options.headless !== true),
        afterResponse: async (answer, api, ctx) => (await transcript(api.conversationId, ctx)).responded(ctx, answer),
        // "A reply cut off by the output limit is not the model's decision to stop: it gets another call."
        onYield: async (answer, api, ctx) => {
          if (answer.stopReason !== 'length') return undefined;
          if ((await (await transcript(api.conversationId, ctx)).cuts(ctx)) > MAX_CUTS) return undefined;
          return { kind: 'continue', continue: NOTES.cutOff({ reason: 'max_output_tokens' }) };
        },
        afterTools: (answer) => ({ tasks: [hookTask(Boundary, { answer })] }),
        afterRun: (run) => (run.reason === 'answer' ? { tasks: [hookTask(Boundary, { answer: run.answer })] } : undefined),
      }),
      hook(ToolTask, {
        // `interrupted`: what a call the person stopped says, in upstream's words.
        afterTool: (_call, result) =>
          result.diagnostics?.some((d) => d.code === 'aborted')
            ? { output: [{ type: 'text', text: INTERRUPTED_RESULT }], isError: true }
            : undefined,
      }),
    ],
  });
  return { extension, transcript };
}
