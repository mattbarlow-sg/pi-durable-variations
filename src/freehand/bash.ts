import { HeadTail } from './head-tail.js';
import { mkdir, open } from 'node:fs/promises';
import { writeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { defineTool, type ToolExecutionResult } from '@earendil-works/pi-durable';
import { userInfo } from 'node:os';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import {
  BASH_DESCRIPTION_ARGUMENT,
  BASH_TIMEOUT_ARGUMENT,
  BASH_TIMEOUT_S,
  bashDescription,
  bashResult,
  bashTail,
} from './upstream.js';

export const SHELL_DESCRIPTION = 'Run a command with bash -lc in the working directory. Returns combined stdout/stderr and exit status. timeout_s sets a positive timeout in seconds (default 120). Timeout stops the foreground process group. The result retains at most 40,000 UTF-8 bytes or 2,000 lines from the end; complete output is saved in a session log. Detached jobs must redirect their output to files.';
export const SHELL_PARAMETERS = obj({
  command: str({ minLength: 1 }),
  timeout_s: opt(int({ minimum: 1, maximum: 86_400 })),
});

/** Upstream's `tool_specs`: the same arguments, with the description a person reads beside the command. */
export const FREEHAND_SHELL_PARAMETERS = obj({
  command: str(),
  timeout_s: opt(int({ description: BASH_TIMEOUT_ARGUMENT })),
  description: str({ description: BASH_DESCRIPTION_ARGUMENT }),
});
/** `tool_specs(interactive=False)`: a headless run has no person to read a description, so none is asked for. */
export const FREEHAND_HEADLESS_SHELL_PARAMETERS = obj({
  command: str(),
  timeout_s: opt(int({ description: BASH_TIMEOUT_ARGUMENT })),
});
function account(): string {
  try {
    return userInfo().username;
  } catch {
    return 'the current user';
  }
}

/**
 * Upstream FreeHand's bash (`Agent.tool_bash`): the output with its middle cut out when it is long,
 * then `[exit N, 1.2s]` or `[killed after Ns timeout]`, and nothing else. The whole output is in a
 * file the cut names.
 */
export function createFreeHandShellTool(
  sessionDirectory: (conversationId: number) => string,
  /** `headless`: upstream's run without a person (`Agent.run`), whose bash takes no `description`. */
  options: { headless?: boolean } = {},
) {
  const headless = options.headless === true;
  return defineTool({
    name: 'bash',
    description: bashDescription(account(), BASH_TIMEOUT_S),
    // One type for both: the description is only ever read as an optional string.
    parameters: (headless ? FREEHAND_HEADLESS_SHELL_PARAMETERS : FREEHAND_SHELL_PARAMETERS) as typeof FREEHAND_SHELL_PARAMETERS,
    replay: 'unsafe',
    executionMode: 'sequential',
    // `invalid_arguments`: the model is asked for a description, but only a command is needed to run, and
    // `tool_bash` takes the seconds as a number in any spelling.
    prepareArguments: (args) => {
      if (!args || typeof args !== 'object' || Array.isArray(args)) return args as never;
      const { timeout_s: seconds, ...given } = args as Record<string, unknown>;
      // A headless run asks for no description; one that comes anyway is passed over, as `tool_bash` reads only
      // the arguments it knows.
      const { description: _description, ...plain } = given;
      const rest = headless ? plain : given;
      const timeout =
        typeof seconds === 'string' && /^\d+(\.\d+)?$/.test(seconds.trim())
          ? Math.trunc(Number(seconds))
          : typeof seconds === 'number' && Number.isFinite(seconds)
            ? Math.trunc(seconds)
            : seconds;
      return {
        ...rest,
        ...(headless || typeof rest.description === 'string' ? {} : { description: '' }),
        ...(timeout === undefined || timeout === null ? {} : { timeout_s: timeout }),
      } as never;
    },
    // The shown text is at most 40,000 characters and one line that names the file; these only catch a fault.
    outputLimits: { maxBytes: 180_000, maxLines: 45_000, retain: 'tail' },
    execute: async (args, api, context) => {
      if (!api.env) throw new Error('Bash requires an execution environment.');
      // `tool_bash`: the range is told by the tool, in upstream's words, and is not part of the schema.
      const asked = args.timeout_s ?? BASH_TIMEOUT_S;
      if (asked < 1 || asked > 86_400)
        return {
          output: [{ type: 'text', text: `bash: timeout_s must be between 1 and 86400 seconds, got ${asked}; the command was not run` }],
          isError: true,
        };
      const directory = join(sessionDirectory(api.conversationId), 'outputs');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // The path is durable before launching the command; shell side effects are never replayed.
      const logPath = await api.memo('shell.output-path', join(directory, `${randomUUID()}.log`), context);
      const retained = new HeadTail();
      const timeout = args.timeout_s ?? BASH_TIMEOUT_S;
      const said = (tail: string): Pick<ToolExecutionResult, 'output'> => ({
        output: [{ type: 'text', text: bashResult(retained.text(logPath), tail) }],
      });
      const log = await open(logPath, 'wx', 0o600);
      const started = Date.now();
      try {
        const result = await api.env.exec(['bash', '-lc', args.command], {
          cwd: api.env.cwd, timeout,
          onOutput: (text) => {
            const bytes = Buffer.from(text);
            for (let offset = 0; offset < bytes.length;) {
              const written = writeSync(log.fd, bytes, offset);
              if (written <= 0) throw new Error('Could not write shell output log.');
              offset += written;
            }
            retained.push(text);
            api.output(text);
          },
        }, context);
        if (!result.ok) {
          const code = result.error.code;
          return {
            ...said(code === 'timeout' ? bashTail({ killedAfter: timeout }) : `bash: the tool call failed (${code})`),
            isError: true, details: { logPath, error: code },
          };
        }
        const exitCode = result.value.exitCode;
        return {
          ...said(bashTail({ code: exitCode, seconds: (Date.now() - started) / 1000 })),
          isError: exitCode !== 0, details: { logPath, exitCode },
        };
      } finally {
        try { await log.sync(); } finally { await log.close(); }
      }
    },
  });
}

/** An executable tool, intentionally separate from Experiment 001's request-only fixture. */
export function createShellTool(sessionDirectory: string | ((conversationId: number) => string)) {
  return defineTool({
    name: 'bash', description: SHELL_DESCRIPTION, parameters: SHELL_PARAMETERS,
    replay: 'unsafe', executionMode: 'sequential',
    outputLimits: { maxBytes: 40_000, maxLines: 2_000, retain: 'tail' },
    execute: async (args, api, context) => {
      if (!api.env) throw new Error('Bash requires an execution environment.');
      const directory = join(typeof sessionDirectory === 'string' ? sessionDirectory : sessionDirectory(api.conversationId), 'outputs');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // The path is durable before launching the command; shell side effects are never replayed.
      const logPath = await api.memo('shell.output-path', join(directory, `${randomUUID()}.log`), context);
      const log = await open(logPath, 'wx', 0o600);
      api.diagnostic({ severity: 'info', code: 'full_output', message: `Full output: ${logPath}` });
      try {
        const result = await api.env.exec(['bash', '-lc', args.command], {
          cwd: api.env.cwd, timeout: args.timeout_s ?? 120,
          onOutput: (text) => {
            // Synchronous writes avoid an unbounded in-memory queue when output is fast.
            // Do not pass outputWindow: the log must receive every byte the environment decodes.
            const bytes = Buffer.from(text);
            for (let offset = 0; offset < bytes.length;) {
              const written = writeSync(log.fd, bytes, offset);
              if (written <= 0) throw new Error('Could not write shell output log.');
              offset += written;
            }
            api.output(text);
          },
        }, context);
        if (!result.ok) {
          const code = result.error.code;
          api.diagnostic({ severity: 'error', code, message: code === 'timeout'
            ? `Command timed out after ${args.timeout_s ?? 120} seconds; foreground process group stopped.`
            : `Command failed: ${code}` });
          return { isError: true, details: { logPath, error: code } };
        }
        const exitCode = result.value.exitCode;
        api.diagnostic({ severity: exitCode === 0 ? 'info' : 'error', code: 'exit_code', message: `Exit code: ${exitCode}` });
        return { isError: exitCode !== 0, details: { logPath, exitCode } };
      } finally {
        try { await log.sync(); } finally { await log.close(); }
      }
    },
  });
}
