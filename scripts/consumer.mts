// Copied to a separate npm project by check-package.mjs. No checkout-relative imports.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { BranchUsage, NativeHostConfig } from 'pi-freehand';

const hooks = registerHooks({
  resolve(name, context, next) {
    assert.doesNotMatch(name, /pi-tui|\/interactive\/|\/cli\.js$/);
    return next(name, context);
  },
});
const { NativeHost, ROOT_CONVERSATION_ID: root } = await import('pi-freehand');
hooks.deregister();
const baseUrl = process.argv[2];
assert.ok(baseUrl);
const create: NativeHostConfig = { workspace: process.cwd(), model: 'openai/gpt-6-sol', baseUrl };
const host = await NativeHost.open('session', { create });
try {
  const result = await host.input(root, 'library-1', 'library-question');
  assert.equal(result.status, 'done');
  const usage: BranchUsage | undefined = await host.usage(root);
  assert.equal(usage?.totalTokens, 15);
  console.log(root);
} finally {
  await host.close();
}
