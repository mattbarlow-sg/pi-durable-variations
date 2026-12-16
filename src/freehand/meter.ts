import type { Message } from '@earendil-works/pi-ai';

/** Explicit heuristic, never the size of the raw immutable history. Image base64 is not text tokens. */
export function estimateWorkingTokens(messages: readonly Message[]): number {
  let images = 0;
  const projected = messages.map((m) => ({ role: m.role, content: m.content,
    ...(m.role === 'system' ? { sections: m.sections, toolsAdded: m.toolsAdded, toolsRemoved: m.toolsRemoved } : {}) }));
  const text = JSON.stringify(projected, (key, value: unknown) => {
    if (key === 'textSignature' || key === 'thinkingSignature' || key === 'thoughtSignature') return undefined;
    if (value && typeof value === 'object' && 'type' in value && value.type === 'image') { images++; return { type: 'image' }; }
    return value;
  });
  return Math.ceil(Array.from(text).length / 4) + images * 1600;
}
