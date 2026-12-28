import { loadCollectionFromCloud, syncCollectionToCloud } from '@anti-kragle/core';
import type { CloudCollection } from '@anti-kragle/core';
import { loadSyncQueue, removeSyncedEntries } from './syncQueue';

/** Merges what the cloud holds into the live collection. */
export type ApplyCloud = (cloud: CloudCollection) => void;

let inFlight: Promise<void> | null = null;

// Single-flight guard: concurrent triggers (interval + online + manual) await the
// same run instead of interleaving merges and queue sends.
export function reconcile(applyCloud: ApplyCloud): Promise<void> {
  if (inFlight) return inFlight;
  inFlight = doReconcile(applyCloud).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

// Test-only: drops the single-flight guard so each test starts clean. Mirrors
// `__resetSupabaseClientForTests` in core.
//
// Without this, `inFlight` is module state with no reset path. It happens to be
// clean today only because every existing test resolves its deferred. The first
// test that leaves one unresolved — a timeout or abort case, the obvious next
// test to write — hands the stale promise to every subsequent test in the file,
// which then asserts against a run that never happened.
export function __resetReconcileForTests(): void {
  inFlight = null;
}

async function doReconcile(applyCloud: ApplyCloud): Promise<void> {
  const cloud = await loadCollectionFromCloud();
  // Resolving here would show "Backed up" when nothing was sent.
  if (!cloud) throw new Error('not signed in');

  // The cloud has not seen the queued changes yet, so where the two disagree
  // the queue is right: don't restore a pending delete or drop a pending re-add.
  const queue = loadSyncQueue();
  const pendingDeletes = new Set(queue.flatMap(e => (e.type === 'delete' ? [e.itemId] : [])));
  const pendingUpserts = new Set(queue.flatMap(e => (e.type === 'upsert' ? [e.item.id] : [])));
  applyCloud({
    items: cloud.items.filter(item => !pendingDeletes.has(item.id)),
    tombstoneIds: cloud.tombstoneIds.filter(id => !pendingUpserts.has(id)),
  });

  await syncCollectionToCloud(queue); // throws on network error — caller handles
  // Remove only the snapshot we actually sent; a mutation enqueued during the
  // await above has a different content key and is preserved for the next run.
  removeSyncedEntries(queue);
}
