/** The host side of a REPL: starts the Python process, runs one cell at a time, and answers what a cell asks for. */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { DRIVER } from './driver.js';

/** What a cell asks the host for: answers of a sub-LLM, or of a sub-RLM over a context it pickled. */
export type Query =
  | { kind: 'llm'; prompt: string; meta: ContextMeta }
  | { kind: 'rlm'; path: string; query: string; fallback: string; meta: ContextMeta };
/** A tool of the agent, called as a function of the REPL. */
export type ToolReply = { ok: true; output: string; isError: boolean; details?: unknown } | { ok: false; error: string };
export type QueryResult = { ok: true; text: string } | { ok: false; error: string };
export type ContextMeta = { type: string; total: number; lengths: (number | string)[]; prefix: string };
export type CellResult = {
  /** The start of the output, at most `limit` characters. */
  output: string;
  /** Characters of the whole output. */
  total: number;
  error: boolean;
  timedOut: boolean;
  /** Set on the first cell of a process that took over another's variables. */
  restarted?: { restored: string[]; lost: string[] };
  /** Variables that a later process will not have. */
  unsaved: string[];
  queries: number;
  toolCalls: number;
};
export type CellOptions = {
  timeoutS: number;
  limit: number;
  logPath: string;
  signal?: AbortSignal | undefined;
  /** Names of the agent's tools that the REPL has as functions. */
  tools: readonly string[];
  onQuery: (queries: Query[]) => Promise<QueryResult[]>;
  onTool: (name: string, args: Record<string, unknown>) => Promise<ToolReply>;
};
export type ReplOptions = { python: string; cwd: string; directory: string; env?: Record<string, string> };

const STARTUP_MS = 30_000;
const INTERRUPT_GRACE_MS = 3_000;

type Started = { process: ChildProcess; commands: Writable; ready: { fresh: boolean; restored: string[]; lost: string[] } };
type Message = Record<string, unknown> & { type: string };

export class Repl {
  private started: Promise<Started> | undefined;
  private messages: ((message: Message | Error) => void) | undefined;
  private output: ((text: string) => void) | undefined;
  /** One cell or question at a time; the next waits for the one before it. */
  private line: Promise<unknown> = Promise.resolve();
  private told = false;
  private disposed = false;
  constructor(private readonly options: ReplOptions) {}

  private start(): Promise<Started> {
    if (this.started) return this.started;
    const promise: Promise<Started> = (async () => {
      await mkdir(this.options.directory, { recursive: true, mode: 0o700 });
      const { OPENAI_API_KEY: _openai, ANTHROPIC_API_KEY: _anthropic, ...inherited } = process.env;
      const env = { ...inherited, ...this.options.env };
      const child = spawn(this.options.python, ['-u', '-c', DRIVER, this.options.directory], {
        cwd: this.options.cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
      });
      const decoder = new StringDecoder('utf8');
      let early = '';
      const text = (chunk: Buffer) => {
        const decoded = decoder.write(chunk);
        if (this.output) this.output(decoded);
        else if (early.length < 4_000) early += decoded;
      };
      child.stdout!.on('data', text);
      child.stderr!.on('data', text);
      const commands = child.stdio[3] as Writable;
      commands.on('error', () => {});
      const ended = new Promise<Error>((resolve) => {
        child.once('error', (error) => resolve(new Error(`Could not start ${this.options.python}: ${error.message}`)));
        child.once('exit', (code, signal) => resolve(new Error(`The REPL process ended (${signal ?? `exit ${code}`}).${early ? ` ${early.trim()}` : ''}`)));
      });
      void ended.then((error) => {
        if (this.started === promise) { this.started = undefined; this.told = false; }
        this.messages?.(error);
      });
      const lines = createInterface({ input: child.stdio[4] as Readable });
      let first: ((message: Message) => void) | undefined;
      lines.on('line', (line) => {
        const message = JSON.parse(line) as Message;
        if (first) { first(message); first = undefined; } else this.messages?.(message);
      });
      let timer: NodeJS.Timeout | undefined;
      try {
        const ready = await Promise.race([
          new Promise<Message>((resolve) => { first = resolve; }),
          ended.then((error) => { throw error; }),
          new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('The REPL did not start in time.')), STARTUP_MS); }),
        ]);
        return { process: child, commands, ready: ready as unknown as Started['ready'] };
      } catch (error) {
        kill(child);
        throw error;
      } finally { clearTimeout(timer); }
    })();
    this.started = promise;
    return promise;
  }

  /** Run one cell to its end. A cell that outlives its time is interrupted, and killed if that does not end it. */
  private turn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.line.then(() => {
      if (this.disposed) throw new Error('The session is closed.');
      return work();
    });
    this.line = next.catch(() => {});
    return next;
  }

  run(code: string, options: CellOptions): Promise<CellResult> {
    return this.turn(() => this.cell(code, options));
  }

  private async cell(code: string, options: CellOptions): Promise<CellResult> {
    let log: WriteStream | undefined;
    try {
      const { process: child, commands, ready } = await this.start();
      const restarted = !ready.fresh && !this.told ? { restored: ready.restored, lost: ready.lost } : undefined;
      this.told = true;
      log = createWriteStream(options.logPath, { flags: 'wx', mode: 0o600 });
      const mark = `\u0000rlm-${randomUUID()}\u0000`;
      let shown = '', total = 0, held = '', marked: (() => void) | undefined;
      const printed = new Promise<void>((resolve) => { marked = resolve; });
      const take = (text: string) => {
        if (!text) return;
        total += Array.from(text).length;
        log!.write(text);
        if (shown.length < options.limit) shown = Array.from(shown + text).slice(0, options.limit).join('');
      };
      this.output = (text) => {
        if (!marked) return;
        held += text;
        const at = held.indexOf(mark);
        if (at >= 0) { take(held.slice(0, at)); held = ''; marked(); marked = undefined; return; }
        // Keep back what could be the start of the mark.
        const safe = Math.max(0, held.length - mark.length);
        take(held.slice(0, safe));
        held = held.slice(safe);
      };
      let queries = 0, toolCalls = 0, timedOut = false, timer: NodeJS.Timeout | undefined, remaining = options.timeoutS * 1000, since = 0;
      const arm = () => {
        since = Date.now();
        timer = setTimeout(() => {
          timedOut = true;
          try { child.kill('SIGINT'); } catch { /* gone */ }
          timer = setTimeout(() => kill(child), INTERRUPT_GRACE_MS);
        }, Math.max(1, remaining));
      };
      // A cell does not use up its time while it waits for the models it asked or the tools it called.
      const pause = () => { if (!timedOut) { clearTimeout(timer); remaining -= Date.now() - since; } };
      const abort = () => kill(child);
      options.signal?.addEventListener('abort', abort, { once: true });
      try {
        const done = await new Promise<Message>((resolve, reject) => {
          this.messages = (message) => {
            if (message instanceof Error) { reject(message); return; }
            if (message.type === 'done') { resolve(message); return; }
            const answer = (reply: unknown) => { if (!timedOut) arm(); commands.write(`${JSON.stringify(reply)}\n`); };
            const failed = (error: unknown) => error instanceof Error ? error.message : String(error);
            if (message.type === 'tool') {
              toolCalls += 1;
              pause();
              void options.onTool(message.name as string, message.args as Record<string, unknown>)
                .catch((error: unknown): ToolReply => ({ ok: false, error: failed(error) })).then(answer);
              return;
            }
            if (message.type !== 'query') return;
            const items = (message.items as Record<string, unknown>[]).map((item) => ({ kind: message.kind, ...item }) as Query);
            queries += items.length;
            pause();
            void options.onQuery(items)
              .catch((error: unknown) => items.map((): QueryResult => ({ ok: false, error: failed(error) })))
              .then((results) => answer({ results }));
          };
          if (options.signal?.aborted) { abort(); reject(new Error('aborted')); return; }
          arm();
          commands.write(`${JSON.stringify({ type: 'run', code, mark, tools: options.tools })}\n`);
        });
        clearTimeout(timer);
        await printed;
        return { output: shown, total, error: done.error === true || timedOut, timedOut, ...(restarted ? { restarted } : {}), unsaved: done.lost as string[], queries, toolCalls };
      } catch (error) {
        clearTimeout(timer);
        if (!timedOut || options.signal?.aborted) throw error;
        // Killed after its time: what it printed is still the result, and the next cell starts a new process.
        take(held);
        return { output: shown, total, error: true, timedOut, ...(restarted ? { restarted } : {}), unsaved: [], queries, toolCalls };
      } finally {
        options.signal?.removeEventListener('abort', abort);
        this.messages = undefined;
        this.output = undefined;
      }
    } finally {
      if (log) await new Promise<void>((resolve) => log!.end(resolve));
    }
  }

  private async ask(command: Record<string, unknown>): Promise<Message> {
    const { commands } = await this.start();
    try {
      return await new Promise<Message>((resolve, reject) => {
        this.messages = (message) => { if (message instanceof Error) reject(message); else if (message.type === 'value') resolve(message); };
        commands.write(`${JSON.stringify(command)}\n`);
      });
    } finally { this.messages = undefined; }
  }

  /** Make the text of a file a variable, in a REPL that has started or not. */
  async set(name: string, path: string): Promise<void> {
    await this.turn(() => this.ask({ type: 'set', name, path }));
  }

  /** `str()` of a variable, or the names there are when it is not one. */
  async variable(name: string): Promise<{ ok: true; text: string } | { ok: false; names: string[] }> {
    const value = await this.turn(() => this.ask({ type: 'var', name }));
    return value.ok === true ? { ok: true, text: value.text as string } : { ok: false, names: value.names as string[] };
  }

  /** Stop the process. Its saved variables stay, for a process started later in the same directory. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const started = this.started;
    this.started = undefined;
    if (!started) return;
    await started.then(({ process: child }) => kill(child), () => {});
  }
}

/** The process and what it started: it leads its own process group. */
function kill(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
}
