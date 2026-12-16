import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { AssistantMessage, Message, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import { createModels } from '@earendil-works/pi-ai/models';
import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, Harness, type Conversation, type EntryDraft } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { Transcript, type WriterCheckpoint } from '../../src/freehand/native-edit-writer.js';

export { ctx };
export const user = (content: UserMessage['content']): UserMessage => ({ role: 'user', content, timestamp: 1 });
export const assistant = (content: AssistantMessage['content'], input = 100): AssistantMessage => ({
  role: 'assistant',
  content,
  api: 'faux',
  provider: 'faux',
  model: 'faux-1',
  usage: {
    input,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + 10,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop',
  timestamp: 1,
});
export const call = (id: string, command: string) => ({ type: 'toolCall' as const, id, name: 'bash', arguments: { command } });
export const result = (toolCallId: string, text: string): ToolResultMessage => ({
  role: 'toolResult',
  toolCallId,
  toolName: 'bash',
  content: [{ type: 'text', text }],
  isError: false,
  timestamp: 1,
});
const KIND = { user: 'pi.user', assistant: 'pi.assistant', toolResult: 'pi.tool-result', system: 'pi.system' } as const;

/** A real Pi Durable session without a model: history is appended by hand, one entry for each message. */
export async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'native-harness-'));
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const h = await Harness.open(await openNodeSqliteStorage(join(dir, 'state.sqlite')), { models, registry: createRegistry() }, ctx);
  const c = await h.root(ctx, { agent: { model: { provider: 'faux', modelId: 'faux-1' } } });
  const path = join(dir, 'sessions', String(c.id), 'transcript.json');
  const append = (...drafts: (Message | EntryDraft)[]) =>
    c.commit(async (tx) => {
      const ids = [];
      for (const draft of drafts)
        ids.push((await tx.appendEntry(c.id, 'role' in draft ? { kind: KIND[draft.role], model: [draft] } : draft)).id);
      return ids;
    }, ctx);
  return {
    dir,
    h,
    c,
    path,
    models,
    append,
    transcript: (checkpoint?: (point: WriterCheckpoint) => void, conversation: Conversation = c) =>
      new Transcript(h, conversation, path, models, checkpoint),
    rows: async () => (await c.entries({ order: 'ascending' }, 500, undefined, ctx)).items,
    /** The messages the model would be sent now, without the system prompt. */
    sent: async () => (await c.context(ctx)).messages.filter((m) => m.role !== 'system'),
    async close() {
      await h.close(ctx);
      await rm(dir, { recursive: true, force: true });
    },
  };
}
