/**
 * Text and rules taken from upstream FreeHand, so that the model is given the same words and
 * the same loop as upstream. Source: https://github.com/microsoft/FreeHand at commit
 * 51617ce7b2dd50bf6e340a920ecb166b28b30683 (0.2.0), `src/freehand/prompt.md` and
 * `src/freehand/runtime/agent.py` (MIT License, Copyright (c) Microsoft Corporation).
 * Each export names the upstream symbol it ports. Change these only to follow upstream.
 */
import type { Message } from '@earendil-works/pi-ai';

export const UPSTREAM = {
  repository: 'https://github.com/microsoft/FreeHand',
  commit: '51617ce7b2dd50bf6e340a920ecb166b28b30683',
  version: '0.2.0',
} as const;

/** `prompt.md`, byte for byte. `{transcript_path}` and `{image_part}` are filled by `renderPrompt`. */
export const PROMPT = "You are a coding agent. You run inside a minimal framework: one loop that sends this conversation to you, executes the tools you call, and appends their results. Nothing else is decided for you. How you approach the task, how you use your context, and so on are all yours to manage. We do not restrict how you complete the task; your goal is to complete it as efficiently and accurately as possible, giving it your best effort.\n\nTool: bash.\n\nYour editable context is stored in {transcript_path}. The framework writes it after every turn. You can edit it to remove, shorten or reorganize anything; if the file changes, your version is what gets sent next. Good context management should reduce overhead and remove irrelevant information from the context so you can stay more focused and do better work. To view an image, add it as {image_part} to {transcript_path}; you will see it on the next turn.\n\nAfter each turn the framework appends one line with the turn number, the current context size, tokens and cost so far, and elapsed time. When the task is done, reply without calling a tool: that reply ends the task, so say what was produced and where.\n";

/** `tool_specs`: the `description` argument of bash, word for word. */
export const BASH_DESCRIPTION_ARGUMENT = "Required: a clear, concise description of what this command does, in active voice and in the person's language. Never use words like 'complex' or 'risk'; just describe what it does. Use plain words, not internal reasoning. Do not echo the command's text, flags or file paths: the person often reads this description without seeing the command. For simple commands (git, npm, standard CLI tools), keep it brief (about 5–10 English words, or similarly concise in the person's language): ls → 'List files in current directory'; git status → 'Show working tree status'; npm install → 'Install package dependencies'. For commands harder to parse at a glance (pipes, obscure flags, etc.), add enough context to clarify what they do: find . -name '*.tmp' -delete → 'Find and delete temporary files recursively'; git reset --hard origin/main → 'Discard all local changes and match remote main'; curl -s url | jq '.data[]' → 'Fetch JSON from URL and extract data array elements'.";

/** `Agent.load_prompt`: the prompt names the transcript by its real path, and an image in the words of the
 * format the transcript is in. Here that format is Pi's messages, so the image part is Pi's. */
export const IMAGE_PART = 'a {"type":"image","mimeType":"image/png","data":"<base64>"} content part';
export function renderPrompt(transcriptPath: string, imagePart = IMAGE_PART): string {
  return PROMPT.replaceAll('{transcript_path}', transcriptPath).replaceAll('{image_part}', imagePart);
}

/** `_tool_specs`: the description of bash. Upstream reads the workdir and the default timeout from its
 * `config.json`; this port has no such file, so it names the directory and the number. */
export function bashDescription(user: string, defaultTimeoutSeconds = 120): string {
  return (
    `Run a bash command (bash -lc) as ${user} in the working directory. Returns combined stdout+stderr and the ` +
    `exit code; the process group is killed after timeout_s seconds (default ${defaultTimeoutSeconds}). For a job that ` +
    'should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.'
  );
}
export const BASH_TIMEOUT_ARGUMENT = 'seconds before the command is killed';
export const BASH_TIMEOUT_S = 120;
export const TOOL_OUTPUT_MAX_CHARS = 40_000;

/** `Agent.tool_bash`: the last line of a result. */
export function bashTail(exit: { killedAfter: number } | { code: number; seconds: number }): string {
  return 'killedAfter' in exit
    ? `[killed after ${exit.killedAfter}s timeout]`
    : `[exit ${exit.code}, ${exit.seconds.toFixed(1)}s]`;
}
/** `Agent.tool_bash`: the shown output, then the tail. */
export function bashResult(shown: string, tail: string): string {
  return (shown.trim() ? shown.replace(/\n+$/, '') + '\n' : '') + tail;
}

const grouped = (n: number) => Math.round(n).toLocaleString('en-US');

/** `Agent.status_line`. */
export function statusLine(m: {
  turn: number;
  lastContextTokens: number;
  contextWindow?: number | null;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** `undefined` when the cost is not known: upstream shows no cost rather than a wrong one. */
  costUsd?: number | null;
  elapsedMs: number;
}): string {
  const cost = m.costUsd === undefined || m.costUsd === null ? '' : ` | $${m.costUsd.toFixed(2)}`;
  const window = m.contextWindow ? ` / ${grouped(m.contextWindow)}` : '';
  return (
    `[harness] turn ${m.turn} | context ${grouped(m.lastContextTokens)}${window} tokens | total in ${grouped(m.inputTokens)} ` +
    `(cached ${grouped(m.cachedTokens)}) out ${grouped(m.outputTokens)}${cost} | ` +
    `${(m.elapsedMs / 60_000).toFixed(1)} min elapsed`
  );
}

/** Harness notes, as `Agent` words them. `file` is the transcript's file name. */
export const NOTES = {
  /** `load_transcript_if_edited`, a file that does not load. */
  notLoaded: (file: string, reason: string) =>
    `[harness] ${file} was edited but could not be loaded (${reason}); the previous transcript is used.`,
  /** `load_transcript_if_edited`, an adopted edit. */
  loaded: (file: string, before: number, after: number, tail: number) =>
    `[harness] loaded your edited ${file} (${before} -> ${after} items${
      tail ? `; the ${tail} items of the current turn were appended after them` : ''
    }).`,
  /** `run_turn`, an edit the API refused. */
  rejected: (reason: string, error: string) =>
    `[harness] the API rejected your edited transcript (${reason}); ` +
    `the last accepted transcript was restored. Error: ${error.slice(0, 1500)}`,
  /** `run_turn`, an image the API refused. */
  imagesRemoved: (status: number, error: string) =>
    `[harness] the API rejected an attached image (HTTP ${status}), ` +
    'so every image attached so far was removed from your transcript. ' +
    'Inspect such files with bash before viewing them. Error: ' +
    error.slice(0, 1000),
  /** `run_turn`, reasoning the API refused. */
  reasoningRemoved: (error: string) =>
    '[harness] the API rejected earlier reasoning items (HTTP 400), so ' +
    'they were removed from your transcript. Error: ' +
    error.slice(0, 1000),
  /** `repair_tool_pairs`. */
  repaired: (added: number) =>
    `[harness] ${added} tool call(s) had no result because the agent process stopped ` +
    'before they returned; each got an error result. Re-run them if still needed.',
  /** `interrupted`. */
  interrupted: '[harness] the user interrupted your previous turn.',
  /** `run_turn`, a reply the output limit cut. */
  cutOff: (details: unknown) => `[harness] the model response was cut off: ${JSON.stringify(details ?? null)}`,
} as const;
/** `strip_image_parts`: what stands where a refused image was. The bracket is upstream's. */
export const IMAGE_REMOVED =
  '[harness] an attached image was removed because the API rejected it as invalid image data]';
/** `interrupted`: the result of a call the person stopped. */
export const INTERRUPTED_RESULT = '[interrupted by the user before this finished]';
/** A note is told from what a person wrote by this prefix, as upstream's compaction tells them. */
export const NOTE_PREFIX = '[harness] ';

/** `UNPAIRED`: the APIs' answers to a tool call without a result. */
export const UNPAIRED =
  /`tool_use` ids were found without `tool_result` blocks|No tool output found for function call|must be followed by tool messages responding to each|number of function response parts|not the same number of function calls and responses/i;

/** A failed model call as upstream's `ModelError` holds it. */
export type ModelFailure = { status: number; body: string; code: string | undefined };

/** pi-ai words a failed call as `<prefix> (<status>): <body>` or `<status>: <body>`; a failure inside a
 * stream has no status, which upstream counts as 200. */
export function modelFailure(detail: string): ModelFailure {
  const m = /^(?:[^\n]*? \((\d{3})\)|(\d{3})): ([\s\S]*)$/.exec(detail);
  const status = m ? Number(m[1] ?? m[2]) : 200;
  const body = m ? m[3]! : detail;
  return { status, body, code: errorCode(body) };
}
/** `auth.error_code`. */
export function errorCode(body: string): string | undefined {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const { error, code } = data as { error?: unknown; code?: unknown };
  if (error && typeof error === 'object' && !Array.isArray(error)) {
    const e = error as { code?: unknown; type?: unknown };
    const found = e.code || e.type;
    return typeof found === 'string' ? found : undefined;
  }
  if (typeof error === 'string') return error;
  if (typeof code === 'string') return code;
  // pi-ai hands on the inside of `{"error": {...}}`, so the type upstream reads there is at the top.
  const type = (data as { type?: unknown }).type;
  return error === undefined && typeof type === 'string' ? type : undefined;
}
/** `error_detail`, for the JSON bodies: the message inside a service's error body. */
export function errorDetail(body: string): string {
  const text = body.trim();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  if (Array.isArray(data) && data.length) data = data[0];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const d = data as Record<string, unknown>;
    const inner = d.error ?? d;
    if (typeof inner === 'string') return inner.replace(/\s+/g, ' ').trim().slice(0, 400);
    if (inner && typeof inner === 'object')
      for (const key of ['message', 'detail', 'error_description']) {
        const v = (inner as Record<string, unknown>)[key];
        if (typeof v === 'string' && v.trim()) return v.replace(/\s+/g, ' ').trim().slice(0, 400);
      }
    if (typeof d.detail === 'string') return d.detail.replace(/\s+/g, ' ').trim().slice(0, 400);
  }
  return (
    text
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 400) || 'no details'
  );
}
/** `ModelError.rejects_transcript_edit`. */
export function rejectsTranscriptEdit(e: ModelFailure): boolean {
  if (e.status === 400) return true;
  if (e.status === 422) {
    // Only content-schema diagnostics identify the edited history, not tool definitions or model settings.
    const message = errorDetail(e.body);
    return (
      /\b(?:messages|input)(?:\[\d+\]|\.\d+)(?:\.content)?(?=\s|:|$)/i.test(message) &&
      /\b(?:missing field|invalid type|unknown variant|unknown field)\b/i.test(message)
    );
  }
  // A gateway can accept the HTTP request and reject its tool history inside the stream.
  if (e.status !== 200 || (e.code !== 'validation_error' && e.code !== 'invalid_request_error')) return false;
  const message = errorDetail(e.body);
  return message.toLowerCase().includes('no tool call found for function call output') || UNPAIRED.test(message);
}
/** `image_input_error`. */
export function imageInputError(body: string): boolean {
  // A generic processing failure can also be transient. Only an explicit input rejection is permanent.
  if (errorCode(body) === 'invalid_request_error' && /^could not process (?:the )?image[.!]?$/i.test(errorDetail(body)))
    return true;
  return /input_image image_url normalization error|\binvalid_image(?:_[a-z]+)?\b|\binvalid image\b|\bimage data\b.*\b(?:invalid|valid image|decode)\b/i.test(
    body,
  );
}
/** `compaction.overflow`: the service says that the context no longer fits the model's window. */
export function overflow(e: ModelFailure): boolean {
  if (/rate limit|too many requests|throttl/i.test(e.body)) return false;
  return (
    e.status === 413 ||
    e.code === 'context_length_exceeded' ||
    /context[_ ](?:length|window).*(?:exceed|limit)|exceeds.*context (?:window|length)|maximum context|prompt (?:is )?too long|input token count.*exceeds|maximum prompt length|exceeded model token limit|context window exceeds|reduce the length of the messages|exceeds the available context size|exceeded the model's context size/i.test(
      e.body,
    )
  );
}
/** `run_turn`: an effort the model does not take cannot be repaired by rewriting the conversation. */
export const effortRejected = (e: ModelFailure) => e.status === 400 && /\beffort\b|\breasoning_effort\b/i.test(e.body);
/** `run_turn`: `image_rejected`. */
export const imageRejected = (e: ModelFailure) =>
  ((e.status === 400 || e.status === 422) &&
    (/\b(?:image|vision|multimodal)\b/i.test(e.body) || imageInputError(e.body))) ||
  (e.status === 200 && imageInputError(e.body));
/** `run_turn`: reasoning that only verifies for the model that produced it. */
export const reasoningRejected = (e: ModelFailure) =>
  e.status === 400 && /reasoning|encrypted|thinking|signature|thought/i.test(e.body);

/** `IMAGE_TOKENS_EST`: a rough per-image figure for the estimate (not billed, not sent). */
export const IMAGE_TOKENS_EST = 1500;
/** `text_size`: (JSON characters without image data, number of images) of transcript items. */
export function textSize(items: readonly unknown[]): [chars: number, images: number] {
  let images = 0;
  const text = JSON.stringify(items, (_key, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && (v as { type?: unknown }).type === 'image') {
      images++;
      return { type: 'image' };
    }
    return v;
  });
  return [Array.from(text).length, images];
}
/** `estimate_tokens`: the context after an edit, from the context before it (`t0` tokens). */
export function estimateTokens(
  t0: number,
  before: readonly Message[],
  after: readonly Message[],
): { estimate: number | null; imagesBefore: number; imagesAfter: number } {
  const [b, bi] = textSize(before),
    [a, ai] = textSize(after);
  if (!t0 || !b) return { estimate: null, imagesBefore: bi, imagesAfter: ai };
  const text = Math.max(t0 - bi * IMAGE_TOKENS_EST, 0);
  return { estimate: Math.round((text * a) / b + ai * IMAGE_TOKENS_EST), imagesBefore: bi, imagesAfter: ai };
}
