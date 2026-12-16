import { expect, it } from 'vitest';
import { complete, shell } from '../src/interactive/local.js';

it('completes known commands and keeps relative paths inside the workspace', () => {
  expect(complete('.', '/th')).toEqual(['/thinking', '/theme']);
  expect(complete('.', '@src/inter')).toContain('@src/interactive/');
  expect(complete('.', '@../')).toEqual([]);
  expect(complete('.', '@/')).toEqual([]);
});

it('limits local output, shows failures and interrupts an entire pipeline', async () => {
  const controller = new AbortController();
  const result = await shell('.', 'printf "%070000d" 0; echo failure >&2; exit 3', controller.signal);
  expect(result).toContain('[exit 3] (last 64000 characters)');
  expect(result.length).toBeLessThan(64100);
  const task = shell('.', 'sleep 30 | cat', controller.signal);
  controller.abort();
  await expect(task).rejects.toThrow('interrupted');
});
