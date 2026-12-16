import { expect, it } from 'vitest';
import { creationConfig, initFlags, interactiveFlags, parseFlags } from '../src/cli-options.js';
import { runNativeCli } from '../src/cli.js';

it('maps creation settings identically except for mode-specific defaults', () => {
  const args = [
    '--workspace',
    '/tmp/work',
    '--model',
    'openai/example',
    '--thinking',
    'low',
    '--max-turns',
    '7',
    '--keep-recent-tokens',
    '512',
    '--base-url',
    'http://127.0.0.1:8000/v1',
  ];
  const config = creationConfig(parseFlags(args, initFlags), 'init');
  expect(config).toEqual({
    workspace: '/tmp/work',
    model: 'openai/example',
    thinking: 'low',
    maxTurns: 7,
    keepRecentTokens: 512,
    baseUrl: 'http://127.0.0.1:8000/v1',
  });
  expect(creationConfig(parseFlags(args, interactiveFlags), 'interactive')).toEqual(config);
  expect(creationConfig(parseFlags([], interactiveFlags), 'interactive')).toEqual({
    workspace: process.cwd(),
    model: 'openai/gpt-6-sol',
  });
  expect(() => creationConfig(parseFlags([], initFlags), 'init')).toThrow('Expected --workspace');
});

it('keeps the programmatic JSON adapter non-interactive and rejects invalid flags', async () => {
  await expect(runNativeCli(['interactive'])).rejects.toThrow('Native JSON commands');
  await expect(runNativeCli(['init', '--workspace', '.', '--model', 'openai/example'])).rejects.toThrow(
    'Expected --session',
  );
  await expect(runNativeCli(['inspect', '--model', 'openai/example'])).rejects.toThrow('Unknown option');
  await expect(runNativeCli(['toString'])).rejects.toThrow('Native JSON commands');
});
