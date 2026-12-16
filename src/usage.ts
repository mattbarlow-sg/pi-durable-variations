import type { EntryRecord } from '@earendil-works/pi-durable';

export const NATIVE_METER = 'pi-freehand.native-meter';

/** Cumulative branch totals at the most recent completed native meter boundary. */
export interface BranchUsage {
  /** Includes cache reads and writes. Do not add cached a second time. */
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly totalTokens: number;
  readonly contextEstimate: number;
  readonly window: number | null;
  /** USD. A missing price is unknown, not zero. */
  readonly cost: number | null;
  readonly costEstimated: boolean;
}

/** Project a native transcript or page, ignoring inherited meters and editable model text.
 * Returns undefined when the supplied entries contain no usable branch meter. */
export function branchUsage(entries: readonly EntryRecord[], id: number): BranchUsage | undefined {
  let latest: EntryRecord | undefined;
  for (const entry of entries) {
    if (entry.kind === NATIVE_METER && entry.conversationId === id && (!latest || entry.id > latest.id)) {
      latest = entry;
    }
  }
  const data = latest?.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const { input, cached, output, contextEstimate, window, cost, costEstimated } = data;
  if (
    typeof input !== 'number' ||
    typeof cached !== 'number' ||
    typeof output !== 'number' ||
    typeof contextEstimate !== 'number' ||
    (window !== null && typeof window !== 'number') ||
    (cost !== null && typeof cost !== 'number') ||
    typeof costEstimated !== 'boolean'
  )
    return undefined;
  return { input, cached, output, totalTokens: input + output, contextEstimate, window, cost, costEstimated };
}

export function formatCost({ cost, costEstimated }: BranchUsage): string {
  return cost === null ? 'cost unknown' : `${costEstimated ? '~' : ''}$${cost.toFixed(4)}`;
}
