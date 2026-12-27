/** The words and rules taken from upstream FreeHand, pinned so that a change to them is a decision. */
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { HeadTail } from '../src/freehand/head-tail.js';
import { upstreamRequest } from '../src/freehand/native-scheduler.js';
import {
  BASH_DESCRIPTION_ARGUMENT,
  bashDescription,
  bashResult,
  bashTail,
  effortRejected,
  estimateTokens,
  imageRejected,
  modelFailure,
  NOTES,
  overflow,
  PROMPT,
  reasoningRejected,
  rejectsTranscriptEdit,
  renderPrompt,
  statusLine,
  UPSTREAM,
} from '../src/freehand/upstream.js';

it('carries upstream prompt.md byte for byte', () => {
  expect(UPSTREAM).toMatchObject({ commit: '51617ce7b2dd50bf6e340a920ecb166b28b30683', version: '0.2.0' });
  expect(createHash('sha256').update(PROMPT).digest('hex')).toBe(
    'aea7a9a804c2c1fa32fc42b90b36dd4cc49cc320afddf1f8ea624766e010802c',
  );
  const prompt = renderPrompt('/s/transcript.json');
  expect(prompt).not.toMatch(/\{transcript_path\}|\{image_part\}/);
  expect(prompt).toContain('Your editable context is stored in /s/transcript.json.');
  expect(prompt).toContain('if the file changes, your version is what gets sent next');
});

it('describes bash in upstream words', () => {
  expect(bashDescription('root')).toBe(
    'Run a bash command (bash -lc) as root in the working directory. Returns combined stdout+stderr and the ' +
      'exit code; the process group is killed after timeout_s seconds (default 120). For a job that ' +
      'should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.',
  );
  expect(BASH_DESCRIPTION_ARGUMENT.startsWith('Required: a clear, concise description of what this command does')).toBe(true);
  expect(createHash('sha256').update(BASH_DESCRIPTION_ARGUMENT).digest('hex')).toMatchInlineSnapshot(`"df21bb79f51897671e5326cfdf4e1829ce9843ebac86055b8d988d6ae84aed0a"`);
});

it('ends a bash result the way upstream does', () => {
  expect(bashResult('out\n\n', bashTail({ code: 0, seconds: 1.234 }))).toBe('out\n[exit 0, 1.2s]');
  expect(bashResult('  \n', bashTail({ code: 3, seconds: 0 }))).toBe('[exit 3, 0.0s]');
  expect(bashResult('partial', bashTail({ killedAfter: 5 }))).toBe('partial\n[killed after 5s timeout]');
  const output = new HeadTail(10);
  output.push('ab😀');
  output.push('defghijk');
  expect(output.text('/log')).toBe('ab😀de\n…[1 chars truncated; full output: /log]…\nghijk');
});

it('writes the status line as upstream formats it', () => {
  const totals = { turn: 7, lastContextTokens: 12_345, inputTokens: 456_789, cachedTokens: 1_000, outputTokens: 2_345, elapsedMs: 90_000 };
  expect(statusLine({ ...totals, contextWindow: 272_000, costUsd: 0.126 })).toBe(
    '[harness] turn 7 | context 12,345 / 272,000 tokens | total in 456,789 (cached 1,000) out 2,345 | $0.13 | 1.5 min elapsed',
  );
  // An unknown window and an unknown price are left out, not shown as zero.
  expect(statusLine({ ...totals, contextWindow: null, costUsd: null })).toBe(
    '[harness] turn 7 | context 12,345 tokens | total in 456,789 (cached 1,000) out 2,345 | 1.5 min elapsed',
  );
});

it('words the harness notes as upstream does', () => {
  expect(NOTES.loaded('transcript.json', 9, 4, 2)).toBe(
    '[harness] loaded your edited transcript.json (9 -> 4 items; the 2 items of the current turn were appended after them).',
  );
  expect(NOTES.loaded('transcript.json', 9, 4, 0)).toBe('[harness] loaded your edited transcript.json (9 -> 4 items).');
  expect(NOTES.notLoaded('transcript.json', 'Unexpected end of JSON input')).toBe(
    '[harness] transcript.json was edited but could not be loaded (Unexpected end of JSON input); the previous transcript is used.',
  );
  expect(NOTES.rejected('HTTP 400', 'x'.repeat(2000))).toBe(
    `[harness] the API rejected your edited transcript (HTTP 400); the last accepted transcript was restored. Error: ${'x'.repeat(1500)}`,
  );
  expect(NOTES.interrupted).toBe('[harness] the user interrupted your previous turn.');
});

it('reads a failed call as upstream reads a ModelError', () => {
  const body = '{"error":{"type":"invalid_request_error","code":"bad","message":"No tool output found for function call call_1."}}';
  expect(modelFailure(`OpenAI API error (400): ${body}`)).toEqual({ status: 400, body, code: 'bad' });
  expect(modelFailure(`429: slow down`)).toEqual({ status: 429, body: 'slow down', code: undefined });
  // A failure inside a stream has no status; upstream counts it as 200.
  expect(modelFailure('socket hang up').status).toBe(200);
});

it.each([
  ['OpenAI API error (400): anything the service says', true],
  ['OpenAI API error (422): {"error":{"message":"input[3].content: missing field `type`"}}', true],
  ['OpenAI API error (422): {"error":{"message":"tools[0]: unknown field"}}', false],
  ['{"error":{"code":"invalid_request_error","message":"No tool call found for function call output with call_id x"}}', true],
  ['{"error":{"code":"server_error","message":"No tool call found for function call output"}}', false],
  ['OpenAI API error (401): invalid API key', false],
  ['OpenAI API error (429): rate limit', false],
  ['OpenAI API error (500): input[0].content invalid type', false],
  ['network error', false],
])('decides whether %s rejects an edited transcript', (detail, expected) => {
  expect(rejectsTranscriptEdit(modelFailure(detail))).toBe(expected);
});

it('tells apart the failures a rewrite cannot repair and the ones it can', () => {
  expect(effortRejected(modelFailure('OpenAI API error (400): reasoning_effort xhigh is not supported'))).toBe(true);
  expect(effortRejected(modelFailure('OpenAI API error (400): bad input'))).toBe(false);
  expect(imageRejected(modelFailure('OpenAI API error (400): input[2].content[0] invalid image data'))).toBe(true);
  expect(imageRejected(modelFailure('{"error":{"code":"invalid_image","message":"invalid_image"}}'))).toBe(true);
  expect(imageRejected(modelFailure('OpenAI API error (500): image'))).toBe(false);
  // Inside a stream, "could not process image" is permanent only as an explicit rejection of the input.
  const unprocessed = (type: string, message: string) => imageRejected(modelFailure(JSON.stringify({ error: { type, message } })));
  expect(unprocessed('invalid_request_error', 'Could not process image.')).toBe(true);
  expect(unprocessed('invalid_request_error', 'could not process the image')).toBe(true);
  expect(unprocessed('server_error', 'Could not process image.')).toBe(false);
  expect(unprocessed('invalid_request_error', 'Could not process image right now, try again')).toBe(false);
  expect(reasoningRejected(modelFailure('OpenAI API error (400): encrypted content could not be verified'))).toBe(true);
  expect(reasoningRejected(modelFailure('OpenAI API error (403): reasoning'))).toBe(false);
});

it('estimates an edited context from the real size of the one before it', () => {
  const user = (content: string) => ({ role: 'user' as const, content, timestamp: 1 });
  const image = { role: 'user' as const, timestamp: 1, content: [{ type: 'image' as const, mimeType: 'image/png', data: 'x'.repeat(100_000) }] };
  const before = [user('a'.repeat(1000)), user('b'.repeat(1000))];
  const half = estimateTokens(1000, before, [before[0]!]);
  expect(half.estimate).toBeGreaterThan(450);
  expect(half.estimate).toBeLessThan(550);
  // An image counts as a fixed number of tokens, not as its base64 text.
  const seen = estimateTokens(1000, before, [...before, image]);
  expect(seen).toMatchObject({ imagesBefore: 0, imagesAfter: 1 });
  expect(seen.estimate).toBeGreaterThanOrEqual(2500);
  expect(seen.estimate).toBeLessThan(2600);
  expect(estimateTokens(0, before, before).estimate).toBeNull();
});

it('knows a context that no longer fits as upstream does, before it looks for a rejected edit', () => {
  const failure = (detail: string) => modelFailure(detail);
  expect(overflow(failure('OpenAI API error (400): {"error":{"message":"Your input exceeds the context window of this model.","type":"invalid_request_error","code":"context_length_exceeded"}}'))).toBe(true);
  expect(overflow(failure('413: request entity too large'))).toBe(true);
  expect(overflow(failure('400: {"error":{"type":"invalid_request_error","message":"prompt is too long: 250000 tokens > 200000 maximum"}}'))).toBe(true);
  expect(overflow(failure('400: {"error":{"message":"This model\'s maximum context length is 20000 tokens"}}'))).toBe(true);
  // A service that is asked too often says so in words that are near these, and is not an overflow.
  expect(overflow(failure('429: {"error":{"message":"Rate limit reached: context window tokens per minute exceeded"}}'))).toBe(false);
  expect(overflow(failure('400: {"error":{"type":"invalid_request_error","message":"input[1]: unknown item"}}'))).toBe(false);
  // The same failure would pass for a rejected edit, which is why the order matters.
  expect(rejectsTranscriptEdit(failure('400: {"error":{"code":"context_length_exceeded","message":"too long"}}'))).toBe(true);
});

it('sends an earlier answer back with the fields upstream keeps: its phase where the service named one', () => {
  const answer = (extra: object) => ({ type: 'message', role: 'assistant', id: 'msg_1', status: 'completed', content: [], ...extra });
  const sent = upstreamRequest('openai-responses', { input: [answer({ phase: 'commentary' }), answer({}), answer({ phase: '' })] });
  expect((sent!.payload as { input: unknown[] }).input).toEqual([
    { type: 'message', role: 'assistant', content: [], phase: 'commentary' },
    { type: 'message', role: 'assistant', content: [] },
    { type: 'message', role: 'assistant', content: [] },
  ]);
});
