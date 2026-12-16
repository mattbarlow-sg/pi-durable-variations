import { describe, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import { configHash, hash, resolveConfig, runtimeFor } from '../src/config.js';
import { main } from '../src/profile-cli.js';

describe('configuration validation', () => {
  const base = { provider: 'faux', model: 'faux-1' };
  it.each([0, -1, NaN, Infinity, 1.5])('rejects invalid turn limit %s', async (maxTurns) => {
    await expect(resolveConfig({ ...base, maxTurns })).rejects.toThrow(/positive safe integer/);
  });
  it('rejects unsupported profiles and thinking levels', async () => {
    await expect(resolveConfig({ ...base, profile: 'freehand' })).rejects.toThrow(/native FreeHand/);
    await expect(resolveConfig({ ...base, profile: 'unknown-profile' })).rejects.toThrow(/Supported profiles/);
    await expect(resolveConfig({ ...base, thinking: 'unlimited' })).rejects.toThrow(/thinking level/);
  });
  it('requires model identity', async () => {
    await expect(resolveConfig({ ...base, model: ' ' })).rejects.toThrow(/nonempty/);
  });
});

describe('CLI validation (no provider calls)', () => {
  it.each([
    ['resume'], ['run', '--session', '/tmp/unused'],
    ['resume', '--session', '/tmp/unused', '--model', 'changed'],
    ['inspect', '--session', '/tmp/unused', '--prompt', 'new'],
    ['run', 'extra'], ['unknown'], ['run', '--unknown'],
  ])('rejects invalid arguments %j', async (...args) => {
    await expect(main(args)).rejects.toThrow();
  });
});

it('changes the earlier profile hashes only for the declared Pi upgrade', async () => {
  const expected = JSON.parse(await readFile(new URL('./fixtures/profile-hashes.json', import.meta.url), 'utf8')) as Record<string, string>;
  for (const profile of ['baseline', 'shell'] as const) {
    const config = { profile, provider: 'faux', model: 'faux-1', cwd: '/workspace', thinking: 'off' as const, maxTurns: null };
    const runtime = runtimeFor(config);
    expect(runtime.durable).toBe('1.10.0');
    expect(hash(JSON.stringify({ config, runtime: { ...runtime, durable: '1.7.0' } }))).toBe(expected[profile]);
    expect(configHash(config)).toBe(hash(JSON.stringify({ config, runtime })));
    expect(configHash(config)).not.toBe(expected[profile]);
  }
});
