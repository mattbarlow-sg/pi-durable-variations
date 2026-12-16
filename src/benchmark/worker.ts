import { appendFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_CONVERSATION_ID, UsageDoc } from '@earendil-works/pi-durable';
import { NativeHost } from '../native-host.js';
import { createModels, type Models } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { SessionHost } from '../host.js';
import { resolveConfig, THINKING_LEVELS, type RunConfig } from '../config.js';
import { budgetModels, type Limits } from './budget.js';
export type Job = { directory: string; workspace: string; provider: string; model: string; profile: RunConfig['profile'] | 'freehand' | 'rlm'; thinking: string; prompt: string; limits: Limits };
// Every experiment job creates its own session. In the native arm, explicitly select
// the root we just created; never discover/resume an existing session or choose a fallback.
async function openWorkerHost(job: Job, models: Models) {
  const directory = join(job.directory, 'session');
  if (job.profile === 'freehand' || job.profile === 'rlm') {
    const thinking = THINKING_LEVELS.find((level) => level === job.thinking);
    if (!thinking) throw new Error(`Invalid thinking level: ${job.thinking}`);
    const config = { profile: job.profile, cwd: job.workspace, provider: job.provider, model: job.model, thinking, maxTurns: job.limits.maxTurns };
    const host = await NativeHost.open(directory, { create: { workspace: config.cwd, model: `${config.provider}/${config.model}`, thinking, maxTurns: config.maxTurns, headless: true, ...(job.profile === 'rlm' ? { loop: 'rlm' as const } : {}) }, models });
    const id = ROOT_CONVERSATION_ID;
    return { config, close: () => host.close(), inspect: () => host.inspect(), run: async () => {
      const submission = await host.input(id, 'benchmark', job.prompt);
      const { entries } = await host.transcript(id);
      const answerId = submission.type !== 'write' && submission.status === 'done' ? submission.answer : undefined;
      // With the RLM loop the answer may be a variable of the REPL: FINAL_VAR(name).
      const answer = answerId === undefined ? '' : await host.final(id, answerId);
      const usage = (await host.window(id, { min: 1, max: 1 })).docs[UsageDoc.definition.kind] ?? null;
      return { submission, answer, entries, usage };
    } };
  }
  const config = await resolveConfig({ profile: job.profile, provider: job.provider, model: job.model, thinking: job.thinking, cwd: job.workspace, maxTurns: job.limits.maxTurns });
  const host = await SessionHost.open({ directory, config, models,
    onReport: (report) => appendFileSync(join(job.directory, 'runtime.jsonl'), `${JSON.stringify({ kind: report.kind, error: String(report.error) })}\n`, { mode: 0o600 }),
  });
  return { config, close: () => host.close(), inspect: () => host.inspect(), run: async () => {
    await host.submit(job.prompt, 'benchmark');
    return { ...await host.wait(), entries: await host.entries() };
  } };
}
export async function runJob(job: Job, supplied?: Models) {
  // Retain only provider-resolution access to the keys; ordinary child Bash gets no API-key environment variables.
  const keys: Record<string, string | undefined> = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  if (!supplied) { delete process.env.OPENAI_API_KEY; delete process.env.ANTHROPIC_API_KEY; }
  const configured = createModels({ authContext: { env: async (name) => keys[name], fileExists: async () => false } });
  if (!supplied) { configured.setProvider(openaiProvider()); configured.setProvider(anthropicProvider()); }
  const base = supplied ?? configured;
  const limited = budgetModels(base, job.limits, (event) => appendFileSync(join(job.directory, 'dispatches.jsonl'), `${JSON.stringify(event)}\n`, { mode: 0o600 }));
  const host = await openWorkerHost(job, limited.models);
  let timedOut = false, interrupted = false, error: string | null = null;
  let result: Awaited<ReturnType<typeof host.run>> | undefined;
  const started = performance.now();
  const stop = () => { interrupted = true; void host.close().catch(() => {}); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const timer = setTimeout(() => { timedOut = true; void host.close().catch(() => {}); }, job.limits.deadlineMs);
  try {
    result = await host.run();
    const { entries } = result;
    await writeFile(join(job.directory, 'transcript.json'), JSON.stringify(entries, null, 2), { mode: 0o600 });
    await writeFile(join(job.directory, 'inspection.json'), JSON.stringify(await host.inspect(), null, 2), { mode: 0o600 });
  } catch (cause) { error = String(cause); }
  finally { clearTimeout(timer); process.off('SIGINT', stop); process.off('SIGTERM', stop); await host.close(); }
  const report = { schemaVersion: 1, config: host.config, elapsedMs: Math.round(performance.now() - started), timedOut, interrupted, error,
    completed: result?.submission.status === 'done', submission: result?.submission ?? null, answer: result?.answer ?? null,
    usage: result?.usage ?? null, dispatch: limited.stats };
  await writeFile(join(job.directory, 'worker-result.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
  return report;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const job = JSON.parse(await readFile(process.argv[2]!, 'utf8')) as Job;
  try { const report = await runJob(job); process.exitCode = report.completed ? 0 : 1; }
  catch (error) { console.error(String(error)); process.exitCode = 2; }
}
