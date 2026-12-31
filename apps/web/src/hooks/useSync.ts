import { useCallback, useEffect, useRef, useState } from 'react';
import type { SyncStatus } from '@anti-kragle/core';
import { reconcile } from '../services/reconcile';
import type { ApplyCloud } from '../services/reconcile';

const SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
// A change is sent this long after the last one, so a burst goes in one run.
const CHANGE_DELAY_MS = 1000;

/** `applyCloud` must keep its identity between renders, or every render restarts the sync. */
export function useSync(sessionReady: boolean, applyCloud: ApplyCloud): {
  status: SyncStatus;
  errorReason: string | null;
  /** True once a sync has finished, so "Backed up" is never shown before one. */
  synced: boolean;
  triggerSync: () => void;
  /** Call after queueing a change: shows syncing now and sends it shortly. */
  changeMade: () => void;
} {
  const [status, setStatus] = useState<SyncStatus>('idle');
  const [errorReason, setErrorReason] = useState<string | null>(null);
  const [synced, setSynced] = useState(false);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const changeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const runningRef = useRef(false);
  const runAgainRef = useRef(false);

  // One run at a time. A request that arrives mid-run is kept and run right
  // after, because reconcile only sends the queue it read when it started.
  const runSync = useCallback(async () => {
    if (runningRef.current) {
      runAgainRef.current = true;
      return;
    }
    runningRef.current = true;
    setStatus('syncing');
    try {
      do {
        runAgainRef.current = false;
        await reconcile(applyCloud);
      } while (runAgainRef.current);
      setErrorReason(null);
      setSynced(true);
      setStatus('idle');
    } catch (err) {
      setErrorReason(err instanceof Error ? err.message : 'unknown');
      setStatus('error');
    } finally {
      runningRef.current = false;
    }
  }, [applyCloud]);

  const clearChangeTimer = useCallback(() => {
    if (changeTimerRef.current) clearTimeout(changeTimerRef.current);
    changeTimerRef.current = null;
  }, []);

  const changeMade = useCallback(() => {
    // Before the session starts, or while offline, the queue goes out on the
    // first sync or when the browser reconnects.
    if (!sessionReady || !navigator.onLine) return;
    setStatus('syncing');
    clearChangeTimer();
    changeTimerRef.current = setTimeout(() => {
      changeTimerRef.current = null;
      void runSync();
    }, CHANGE_DELAY_MS);
  }, [sessionReady, runSync, clearChangeTimer]);

  const startInterval = useCallback(() => {
    if (intervalRef.current) clearInterval(intervalRef.current);
    intervalRef.current = setInterval(runSync, SYNC_INTERVAL_MS);
  }, [runSync]);

  useEffect(() => {
    if (!sessionReady) return;

    function handleOnline() {
      setStatus('idle');
      runSync();
      startInterval();
    }

    function handleOffline() {
      setStatus('offline');
      clearChangeTimer();
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    }

    // Register connectivity listeners unconditionally so a session that starts
    // offline still recovers (runs its first sync) once the browser comes online.
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    if (navigator.onLine) {
      runSync();
      startInterval();
    } else {
      setStatus('offline');
    }

    return () => {
      if (intervalRef.current) clearInterval(intervalRef.current);
      clearChangeTimer();
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, [sessionReady, runSync, startInterval, clearChangeTimer]);

  return { status, errorReason, synced, triggerSync: runSync, changeMade };
}
