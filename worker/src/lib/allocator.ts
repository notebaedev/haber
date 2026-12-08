// TaskAllocator (architecture s8.2): choose the least-crowded eligible task.
export interface Candidate {
  taskId: string;
  activeLeases: number;
  lastActivity: number | null;
  attempts: number;
}

/**
 * Minimum active leases; ties broken by oldest last activity (never-touched first),
 * then fewest attempts, then task id so the choice is deterministic.
 * Tasks at or above `cap` leases, or already attempted by this handle, are never returned.
 */
export function pickLeastCrowded<T extends Candidate>(tasks: readonly T[], cap: number, attemptedByHandle: ReadonlySet<string> = new Set()): T | null {
  let best: T | null = null;
  for (const t of tasks) {
    if (t.activeLeases >= cap || attemptedByHandle.has(t.taskId)) continue;
    if (best === null || compare(t, best) < 0) best = t;
  }
  return best;
}

function compare(a: Candidate, b: Candidate): number {
  return (
    a.activeLeases - b.activeLeases ||
    (a.lastActivity ?? -1) - (b.lastActivity ?? -1) ||
    a.attempts - b.attempts ||
    (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0)
  );
}
