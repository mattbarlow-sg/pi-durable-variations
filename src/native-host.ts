/** The FreeHand host: upstream FreeHand's agent on Pi Durable. Pi owns the history; the model owns its transcript file. */
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync, backup } from 'node:sqlite';
import { lock } from 'proper-lockfile';
import { BACKGROUND_CONTEXT as ctx, type Context } from '@earendil-works/chord/context';
import { createModels, type Models } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import {
  AgentDoc,
  AssistantEntry,
  LiveDoc,
  createRegistry,
  defineDoc,
  defineExtension,
  Harness,
  ROOT_CONVERSATION_ID,
  section,
  type ConversationCreateOptions,
  ConversationTranscript,
  type ConversationTranscriptOptions,
  type ConversationWindow,
  type ConversationId,
  type ConversationRecord,
  type Cursor,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
} from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { hash, THINKING_LEVELS, type ThinkingLevel } from './config.js';
import { createHostModels, requireModelAccess } from './providers.js';
import { branchUsage, type BranchUsage } from './usage.js';
import { createFreeHandShellTool } from './freehand/bash.js';
import { nativeFilePath } from './freehand/native-export-file.js';
import { createNativeScheduler } from './freehand/native-scheduler.js';
import { NativeAdmission } from './freehand/native-admission.js';
import { renderPrompt } from './freehand/upstream.js';
import { createRlmLoop, RLM } from './rlm/loop.js';
import { rlmPrompt } from './rlm/prompt.js';

const FORMAT = 'pi-freehand/native-host-v3';
const DATABASE = 'native.sqlite';
const MANIFEST = 'native-host.json';
/** Programmatic creation options are trusted host code. The CLI accepts data-only agent overrides. */
export type NativeForkOptions = Partial<ConversationCreateOptions>;
export type NativeHostConfig = {
  workspace: string;
  model: string;
  baseUrl?: string;
  thinking?: ThinkingLevel;
  maxTurns?: number;
  keepRecentTokens?: number;
  /**
   * Run as upstream's headless runtime does (its Harbor adapter): the status line names no context window
   * and no reasoning summary is asked for. Omit for a session, which has both, as upstream's has.
   */
  headless?: boolean;
  /**
   * How the model acts. `react`, the default, is upstream FreeHand's loop: the model calls bash. `rlm` is a
   * Recursive Language Model: the model's one tool is a Python REPL that holds each message as a variable,
   * has bash as a function and asks sub-agents from code. Everything else of FreeHand is the same.
   */
  loop?: Loop;
  /** With `rlm`: the levels of sub-agents below the root (default 1). Below them a sub-call is a plain model call. */
  rlmDepth?: number;
};
export const LOOPS = ['react', 'rlm'] as const;
export type Loop = (typeof LOOPS)[number];
export interface NativeOpenOptions {
  /** Create only in an empty directory; omit to reopen. */
  create?: NativeHostConfig;
  /** Open an offline snapshot without acquiring a writer lease. */
  readOnly?: boolean;
  /** Supply the same trusted model registry on every writer open. */
  models?: Models;
  /** Reject a mismatched workspace before starting the session runtime. */
  expectedWorkspace?: string;
}
export interface ConversationSettings {
  instructions?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}
const FormatDoc = defineDoc<{ manifestHash: string }>({
  kind: 'pi-freehand.native-host',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  initial: () => ({ manifestHash: '' }),
  checkpointWhen: () => true,
});
/** Upstream's defaults (`DEFAULT_CONFIG`): what a session gets when its creator names nothing else. */
const DEFAULT_THINKING: ThinkingLevel = 'high';
const DEFAULT_MAX_TURNS = 1000;
const KEEP_RECENT_TOKENS = 20_000;
const RESERVE_TOKENS = 16_384;

export function modelRef(spec: string) {
  const [provider, modelId, ...extra] = spec.split('/');
  if (!provider || !modelId || extra.length) throw new Error('Expected a model as provider/<catalog-id>.');
  return { provider, modelId };
}
function validateModel(models: Pick<Models, 'getModel'>, model: ReturnType<typeof modelRef>) {
  if (!models.getModel(model.provider, model.modelId)) throw new Error(`Unknown model: ${model.provider}/${model.modelId}`);
  return model;
}
function loopbackModels(baseUrl: string) {
  const endpoint = new URL(baseUrl);
  if (
    endpoint.protocol !== 'http:' ||
    endpoint.hostname !== '127.0.0.1' ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    throw new Error('Native host requires an explicit http://127.0.0.1:PORT local adapter URL.');
  const provider = openaiProvider();
  // Forked/configured conversations can select different catalog models. All
  // of them must retain the manifest's loopback transport on every reopen.
  const catalog = provider.getModels().map((m) => ({ ...m, baseUrl }));
  const models = createModels({
    authContext: {
      env: async (k) => (k === 'OPENAI_API_KEY' ? 'sk-loopback' : undefined),
      fileExists: async () => false,
    },
  });
  models.setProvider({
    ...provider,
    baseUrl,
    getModels: () => catalog,
    getAllModels: () => catalog,
  });
  return models;
}
async function existingManifest(dir: string) {
  // Check the format marker before opening any database. Never inspect a legacy root.
  const text = await readFile(join(dir, MANIFEST), 'utf8');
  const m = JSON.parse(text);
  if (
    m.format !== FORMAT ||
    typeof m.workspace !== 'string' ||
    typeof m.model !== 'string' ||
    (m.baseUrl !== undefined && typeof m.baseUrl !== 'string') ||
    (m.headless !== undefined && typeof m.headless !== 'boolean')
  )
    throw new Error('Not a native-format FreeHand session.');
  if (!(await stat(join(dir, DATABASE))).isFile()) throw new Error('Missing native database.');
  return {
    text,
    injected: m.injected === true,
    config: {
      workspace: m.workspace as string,
      model: m.model as string,
      ...(m.baseUrl !== undefined ? { baseUrl: m.baseUrl as string } : {}),
      ...(m.thinking !== undefined ? { thinking: m.thinking as ThinkingLevel } : {}),
      ...(m.maxTurns !== undefined ? { maxTurns: m.maxTurns as number } : {}),
      ...(m.keepRecentTokens !== undefined ? { keepRecentTokens: m.keepRecentTokens as number } : {}),
      ...(m.headless !== undefined ? { headless: m.headless as boolean } : {}),
      ...(m.loop !== undefined ? { loop: m.loop as Loop } : {}),
      ...(m.rlmDepth !== undefined ? { rlmDepth: m.rlmDepth as number } : {}),
    },
  };
}

export class NativeHost {
  private readonly commands: NativeAdmission | undefined;
  private closing?: Promise<void>;
  private readonly mutating = new Set<number>();
  private constructor(
    private readonly h: Harness,
    private readonly storage: Awaited<ReturnType<typeof openNodeSqliteStorage>>,
    readonly directory: string,
    /** Validated creation settings, not subsequent branch-local changes. */
    readonly config: Readonly<NativeHostConfig>,
    readOnly: boolean,
    private readonly models: Models,
    scheduler: ReturnType<typeof createNativeScheduler>,
    private readonly release: () => Promise<void>,
    private readonly rlm: ReturnType<typeof createRlmLoop> | undefined,
  ) {
    this.commands = readOnly ? undefined : new NativeAdmission(h, scheduler.transcript);
  }

  /** Presence check for discovery only. open() validates the session and its database. */
  static exists(directory: string) {
    return existsSync(join(directory, MANIFEST));
  }

  /** Open a session. Always close the returned handle, including after a failed turn. */
  static async open(directory: string, options: NativeOpenOptions = {}) {
    const creating = options.create,
      readOnly = options.readOnly === true;
    if (creating && readOnly) throw new Error('Cannot initialize read-only.');
    if (creating) await mkdir(resolve(directory), { recursive: true, mode: 0o700 });
    const dir = await realpath(directory);
    const unlock = readOnly ? async () => {} : await lock(dir, { stale: 30_000, update: 10_000, retries: 0 });
    let db: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined,
      h: Harness | undefined,
      scratch: string | undefined,
      rlm: ReturnType<typeof createRlmLoop> | undefined;
    const cleanup = async () => {
      try {
        if (scratch) await rm(scratch, { recursive: true, force: true });
      } finally {
        try {
          await rlm?.dispose();
        } finally {
          await unlock();
        }
      }
    };
    try {
      let text: string, config: NativeHostConfig, injected = options.models !== undefined;
      if (creating) {
        if ((await readdir(dir)).length) throw new Error('Initialize a new or empty session directory.');
        config = { ...creating, workspace: await realpath(creating.workspace) };
        if (!(await stat(config.workspace)).isDirectory()) throw new Error('Expected workspace directory.');
        text = JSON.stringify({ format: FORMAT, ...config, injected });
      } else ({ text, config, injected } = await existingManifest(dir));
      if (options.expectedWorkspace !== undefined && config.workspace !== (await realpath(options.expectedWorkspace)))
        throw new Error('Session belongs to a different workspace');
      if (injected && config.baseUrl !== undefined) throw new Error('Choose a model registry or a loopback URL, not both.');
      if ((!readOnly || options.models) && injected !== (options.models !== undefined))
        throw new Error('Session model transport mismatch; an injected registry must be supplied on every writer open.');
      for (const [k, value] of [['keepRecentTokens', config.keepRecentTokens], ['maxTurns', config.maxTurns]] as const)
        if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error(`Expected a positive ${k} integer.`);
      if (config.thinking !== undefined && !THINKING_LEVELS.includes(config.thinking)) throw new Error('Invalid thinking level');
      if (config.loop !== undefined && !LOOPS.includes(config.loop)) throw new Error('Expected the loop react or rlm.');
      if (config.rlmDepth !== undefined && config.loop !== 'rlm') throw new Error('rlmDepth belongs to the rlm loop.');
      if (config.rlmDepth !== undefined && (!Number.isSafeInteger(config.rlmDepth) || config.rlmDepth < 0))
        throw new Error('Expected rlmDepth as an integer, 0 or more.');
      const models = options.models ?? (config.baseUrl !== undefined ? loopbackModels(config.baseUrl) : createHostModels());
      const model = modelRef(config.model);
      if (!readOnly) validateModel(models, model);
      let path = join(dir, DATABASE);
      if (readOnly) {
        // The pinned SqliteStorage opener runs schema initialization even on an existing DB.
        // Back up a consistent read-only source (including WAL) to a private disposable DB.
        scratch = await mkdtemp(join(tmpdir(), 'pi-native-read-'));
        const source = new DatabaseSync(path, { readOnly: true });
        path = join(scratch, DATABASE);
        try {
          await backup(source, path);
        } finally {
          source.close();
        }
      }
      db = await openNodeSqliteStorage(path);
      const scheduler = createNativeScheduler({
        file: (id) => nativeFilePath(dir, id),
        harness: () => h!,
        models,
        headless: config.headless === true,
      });
      // Upstream's prompt, whole and word for word; it names this conversation's own transcript file.
      // A headless run's bash has no `description`. In the RLM loop bash is a function of the REPL, not a tool the
      // model is shown, and keeps the argument its driver passes.
      const bash = createFreeHandShellTool((id) => dirname(nativeFilePath(dir, id)), {
        headless: config.headless === true && config.loop !== 'rlm',
      });
      const shellEnv = (conversationId: number) => ({
        // Upstream's name for the folder the transcript is in, and this library's older name for the file.
        FREEHAND_SESSION: dirname(nativeFilePath(dir, conversationId)),
        FREEHAND_CONTEXT: nativeFilePath(dir, conversationId),
      });
      // The RLM loop: the same bash, as a function of a REPL that is the model's one tool.
      rlm = config.loop === 'rlm'
        ? createRlmLoop({
            directory: (id) => dirname(nativeFilePath(dir, id)),
            prompt: (id) => rlmPrompt(nativeFilePath(dir, id)),
            bash: bash as never,
            maxDepth: config.rlmDepth ?? RLM.defaultDepth,
            env: shellEnv,
          })
        : undefined;
      const tools = rlm?.extension ?? defineExtension({
        name: 'pi-freehand.native-shell',
        tools: [bash],
        sections: [section('runtime', ({ conversationId }) => renderPrompt(nativeFilePath(dir, conversationId)), { tag: false })],
      });
      const registry = createRegistry();
      registry.install(scheduler.extension);
      registry.install(tools);
      if (rlm) registry.install(rlm.sub);
      h = await Harness.open(
        db,
        {
          registry,
          readOnly,
          models,
          env: ({ cwd, conversationId }) =>
            new NodeExecutionEnv({
              cwd: cwd ?? config.workspace,
              shellEnv: {
                OPENAI_API_KEY: undefined,
                ANTHROPIC_API_KEY: undefined,
                ...shellEnv(conversationId),
              },
            }),
          settings: {
            // `request_max_retries` and `RETRY_DELAY_S`: a call that fails for a passing reason is made again.
            retry: { enabled: true, maxRetries: 4, baseDelayMs: 200 },
            // `compaction`: off as a habit, on as the last resort, when the context no longer fits the window.
            compaction: { enabled: true, reserveTokens: RESERVE_TOKENS, keepRecentTokens: KEEP_RECENT_TOKENS, backgroundTokens: 0 },
            toolExecution: 'sequential',
          },
        },
        ctx,
      );
      if (creating) {
        await h.root(ctx, {
          agent: {
            model,
            thinkingLevel: config.thinking ?? DEFAULT_THINKING,
            maxTurns: config.maxTurns ?? DEFAULT_MAX_TURNS,
            cwd: config.workspace,
            extensions: [tools, scheduler.extension],
            tools: tools.tools!,
            modelTools: rlm?.modelTools ?? tools.tools!,
            ...(config.keepRecentTokens === undefined ? {} : { compaction: { keepRecentTokens: config.keepRecentTokens } }),
          },
          init: async (tx, id) => {
            (await tx.doc(FormatDoc, id)).manifestHash = hash(text);
          },
        });
        await writeFile(join(dir, MANIFEST), text, { flag: 'wx', mode: 0o600 });
      } else if ((await h.snapshot(FormatDoc, ROOT_CONVERSATION_ID, ctx))?.manifestHash !== hash(text))
        throw new Error('Native session manifest mismatch.');
      return new NativeHost(h, db, dir, Object.freeze(config), readOnly, models, scheduler, cleanup, rlm);
    } catch (e) {
      try {
        if (h) await h.close(ctx);
        else if (db) await db.close(ctx);
      } finally {
        await cleanup();
      }
      throw e;
    }
  }
  close() {
    return (this.closing ??= this.h.close(ctx).finally(this.release));
  }
  private async conversation(id: number) {
    const c = await this.h.conversation(id as ConversationId, ctx);
    if (!c) throw new Error(`Unknown conversation ${id}`);
    return c;
  }
  contextFile(id: number) {
    return nativeFilePath(this.directory, id);
  }
  listModels() {
    return this.models.getModels().map(({ provider, id }) => `${provider}/${id}`);
  }
  /** Resolve branch-local overrides rather than the model originally used to create the session. */
  async settings(id: number) {
    const c = await this.conversation(id);
    const state = await this.h.snapshot(AgentDoc, c.id, ctx);
    const ref = state?.model;
    return {
      model: ref ? `${ref.provider}/${ref.modelId}` : this.config.model,
      thinkingLevel: state?.thinkingLevel ?? this.config.thinking ?? DEFAULT_THINKING,
    };
  }
  /** Verify provider access without making an inference request. */
  async checkAccess(id: number) {
    const { provider, modelId } = modelRef((await this.settings(id)).model);
    await requireModelAccess(this.models, provider, modelId);
  }
  /** Latest branch-local meter; a fresh branch has no usage, even with inherited history. */
  async usage(id: number): Promise<BranchUsage | undefined> {
    const c = await this.conversation(id);
    let cursor: Cursor | undefined;
    do {
      const page = await c.entries({ order: 'descending' }, 64, cursor, ctx);
      const usage = branchUsage(page.items, id);
      if (usage || page.items.some(entry => entry.conversationId !== id)) return usage;
      cursor = page.next;
    } while (cursor);
    return undefined;
  }
  private admission() {
    if (!this.commands) throw new Error('Read-only native host.');
    return this.commands;
  }
  /** Same-process, commit-driven watch; an offline SQLite backup is not a live source. */
  async watch(id: number, window?: ConversationWindow, context: Context = ctx) {
    if (!this.commands) throw new Error('A snapshot reader cannot follow commits; use window() for a one-time read');
    return (await this.conversation(id)).watch(context, window);
  }
  /** Stop the turn that is running, if one is. The model is told at its next call that the person stopped it. */
  async interrupt(id: number) {
    if (!this.commands) return;
    const conversation = await this.conversation(id);
    if ((await this.h.snapshot(LiveDoc, conversation.id, ctx))?.run) await conversation.abort(ctx);
  }
  async window(id: number, window?: ConversationWindow) {
    const w = await (await this.conversation(id)).watch(ctx, window);
    try {
      return w.value;
    } finally {
      await w.stop();
    }
  }
  async transcriptRenderer(id: number, options?: ConversationTranscriptOptions) {
    const c = await this.conversation(id);
    return new ConversationTranscript((query, limit, context) => c.entries(query, limit, undefined, context), options);
  }
  async inspect() {
    const conversations: ConversationRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const p = await this.storage.scanConversations({}, 128, cursor, ctx);
      conversations.push(...p.items);
      cursor = p.next;
    } while (cursor !== undefined);
    return { conversations };
  }
  async context(id: number, at?: number) {
    const c = await this.conversation(id);
    const view = await c.context(ctx, at === undefined ? {} : { at: at as EntryId });
    return { conversationId: c.id, ...view };
  }
  /** One native ordered page. Bounds are numeric ranges (not historical entry selectors). */
  async entries(id: number, query: Omit<EntryQuery, 'conversationId'>, limit: number, cursor?: Cursor) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Expected a positive entry page limit.');
    const c = await this.conversation(id);
    return c.entries(query, limit, cursor, ctx);
  }
  async transcript(id: number, at?: number) {
    const c = await this.conversation(id);
    const end = at as EntryId | undefined;
    if (end !== undefined && !(await this.storage.entry(c.id, end, ctx)))
      throw new Error(`Entry ${end} is not visible from conversation ${id}`);
    const query = { order: 'ascending' as const, ...(end === undefined ? {} : { maxEntryId: end }) };
    const entries: EntryRecord[] = [];
    let cursor: Cursor | undefined;
    do {
      const p = await c.entries(query, 128, cursor, ctx);
      entries.push(...p.items);
      cursor = p.next;
    } while (cursor !== undefined);
    return { conversationId: c.id, entries };
  }
  async fork(id: number, at: number, options: NativeForkOptions = {}) {
    const { ownership = { kind: 'ownerless' }, agent, init } = options;
    const conversationId = await this.admission().fork(ctx, id, at, {
      ownership,
      ...(agent === undefined ? {} : { agent }),
      // Pi applies the agent change after copying the historical state and *before* this
      // initializer in its creation transaction. A failure rolls back the whole fork.
      init: async (tx, child) => {
        if (init) await init(tx, child);
        const state = await tx.doc(AgentDoc, child);
        if (state.model) validateModel(this.models, state.model);
      },
    });
    return { conversationId };
  }
  // One change of a conversation itself at a time; a message or a stop is not such a change.
  private async mutate<T>(id: number, action: () => Promise<T>) {
    if (this.mutating.has(id)) throw new Error('Conversation is busy with another host operation');
    this.mutating.add(id);
    try {
      return await action();
    } finally {
      this.mutating.delete(id);
    }
  }
  reset(id: number, handoff?: string) {
    return this.mutate(id, async () => {
      if (handoff !== undefined && typeof handoff !== 'string') throw new Error('Expected handoff text');
      const { c, transcript } = await this.admission().beforeControl(ctx, id);
      await c.reset(handoff, ctx);
      await c.waitForIdle(ctx);
      await transcript.sync(ctx, 'between turns');
      return { conversationId: c.id, at: await c.commit((tx) => tx.latestEntryId(c.id), ctx) };
    });
  }
  compact(id: number, instructions?: string) {
    return this.mutate(id, async () => {
      if (instructions !== undefined && typeof instructions !== 'string')
        throw new Error('Expected compaction instructions');
      return { conversationId: id as ConversationId, ...(await this.admission().compact(ctx, id, instructions)) };
    });
  }
  async setThinking(id: number, thinkingLevel: ThinkingLevel) {
    await this.configure(id, { thinkingLevel });
  }
  configure(id: number, change: ConversationSettings) {
    return this.mutate(id, async () => {
      if (
        (change.instructions === undefined && change.model === undefined && change.thinkingLevel === undefined) ||
        Object.keys(change).some((k) => !['instructions', 'model', 'thinkingLevel'].includes(k)) ||
        (change.instructions !== undefined && typeof change.instructions !== 'string')
      )
        throw new Error('Expected instructions, model or thinking level');
      if (change.thinkingLevel !== undefined && !THINKING_LEVELS.includes(change.thinkingLevel))
        throw new Error('Invalid thinking level');
      const model = change.model === undefined ? undefined : validateModel(this.models, modelRef(change.model));
      const { c } = await this.admission().beforeControl(ctx, id);
      // configure changes the rewindable AgentDoc; the next generation emits the system delta.
      await c.configure(
        {
          ...(model ? { model } : {}),
          ...(change.thinkingLevel !== undefined ? { thinkingLevel: change.thinkingLevel } : {}),
          ...(change.instructions !== undefined ? { instructions: change.instructions } : {}),
        },
        ctx,
      );
      return { conversationId: c.id, configured: true };
    });
  }
  /** A message for the model. During a turn it is queued, and the model gets it with its next call. */
  input(id: number, key: string, text: string) {
    const rlm = this.rlm;
    if (!rlm) return this.admission().submit(ctx, id, key, { kind: 'input', text });
    if (!text.trim()) throw new Error('Expected nonempty input');
    // The RLM loop: the message is a variable of the REPL, and the model is told what kind of thing it is.
    return this.admission().submit(ctx, id, key, { kind: 'input', text: rlm.message(text), source: text }, () =>
      rlm.offload(id as ConversationId, text, this.h, ctx),
    );
  }
  /**
   * What a person wrote, for a message as the model got it. With the RLM loop the model is told only of what kind
   * of thing a message is; a screen shows the message. Any other text, and every text of the other loop, is itself.
   */
  async said(id: number, told: string): Promise<string> {
    return (await this.rlm?.source(id as ConversationId, told)) ?? told;
  }
  /**
   * The answer of a turn as text: the reply at entry `answer` (a done submission's `answer`). With the RLM loop
   * a reply's `FINAL(...)` is its text and `FINAL_VAR(name)` the variable of the REPL, which the model may never
   * have read out. Asked again, also by a later process, it is the same.
   */
  async final(id: number, answer: number): Promise<string> {
    const c = await this.conversation(id);
    const entry = await c.commit((tx) => tx.entry(AssistantEntry, answer as EntryId), ctx);
    const reply = (entry?.model ?? [])
      .flatMap((message) =>
        message.role === 'assistant' ? message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])) : [],
      )
      .join('\n');
    return this.rlm ? this.rlm.final(c.id, answer as EntryId, reply, this.h, ctx) : reply;
  }
  /** Go on from the context as it is, without a new message. */
  continue(id: number, key: string) {
    return this.admission().submit(ctx, id, key, { kind: 'continue' });
  }
  /** The work admitted on a conversation that has not ended, such as a turn a closed session left running. */
  pending(id: number) {
    return this.admission().pending(ctx, id);
  }
  /** Wait for work admitted earlier: by its request ID, or without one the newest on the conversation. */
  resume(id: number, key?: string) {
    return this.admission().resume(ctx, id, key);
  }
}
