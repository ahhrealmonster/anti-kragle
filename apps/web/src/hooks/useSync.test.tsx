import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

vi.mock('../services/reconcile', () => ({
  reconcile: vi.fn(),
}));

import { reconcile } from '../services/reconcile';
import { useSync } from './useSync';

const applyCloud = vi.fn();
const mockReconcile = vi.mocked(reconcile);

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { value, configurable: true, writable: true });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockReconcile.mockResolvedValue(undefined);
  setOnline(true);
});

afterEach(() => {
  setOnline(true);
});

describe('useSync session gating', () => {
  it('does not reconcile after mount when sessionReady is false', async () => {
    renderHook(() => useSync(false, applyCloud));
    // give any effects a chance to run
    await Promise.resolve();
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('reconciles once when sessionReady becomes true', async () => {
    const { rerender } = renderHook(({ ready }: { ready: boolean }) => useSync(ready, applyCloud), {
      initialProps: { ready: false },
    });
    expect(mockReconcile).not.toHaveBeenCalled();

    rerender({ ready: true });
    await waitFor(() => expect(mockReconcile).toHaveBeenCalledTimes(1));
  });

  it('reports offline and does not reconcile when navigator is offline', async () => {
    setOnline(false);
    const { result } = renderHook(() => useSync(true, applyCloud));
    await waitFor(() => expect(result.current.status).toBe('offline'));
    expect(mockReconcile).not.toHaveBeenCalled();
  });

  it('recovers and reconciles when connectivity returns after an offline start', async () => {
    setOnline(false);
    const { result } = renderHook(() => useSync(true, applyCloud));
    await waitFor(() => expect(result.current.status).toBe('offline'));
    expect(mockReconcile).not.toHaveBeenCalled();

    setOnline(true);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    await waitFor(() => expect(mockReconcile).toHaveBeenCalledTimes(1));
  });
});

describe('useSync typed error surfacing (SC7)', () => {
  it('surfaces a distinguishable error reason from the thrown error', async () => {
    mockReconcile.mockRejectedValueOnce(new Error('rate-limited'));
    const { result } = renderHook(() => useSync(true, applyCloud));

    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.errorReason).toBe('rate-limited');
  });

  it('clears the error reason on a subsequent successful run', async () => {
    mockReconcile.mockRejectedValueOnce(new Error('rate-limited'));
    const { result } = renderHook(() => useSync(true, applyCloud));
    await waitFor(() => expect(result.current.errorReason).toBe('rate-limited'));

    mockReconcile.mockResolvedValueOnce(undefined);
    await act(async () => {
      result.current.triggerSync();
    });

    await waitFor(() => expect(result.current.status).toBe('idle'));
    expect(result.current.errorReason).toBeNull();
  });

  it('falls back to "unknown" for a non-Error rejection', async () => {
    mockReconcile.mockRejectedValueOnce('boom');
    const { result } = renderHook(() => useSync(true, applyCloud));

    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.errorReason).toBe('unknown');
  });
});

describe('useSync synced flag', () => {
  it('is false until the first sync finishes', async () => {
    let finish!: () => void;
    mockReconcile.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const { result } = renderHook(() => useSync(true, applyCloud));
    await waitFor(() => expect(result.current.status).toBe('syncing'));
    expect(result.current.synced).toBe(false);
    await act(async () => finish());
    expect(result.current.synced).toBe(true);
  });

  it('stays false when the first sync fails', async () => {
    mockReconcile.mockRejectedValueOnce(new Error('network'));
    const { result } = renderHook(() => useSync(true, applyCloud));
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.synced).toBe(false);
  });
});

describe('useSync sends a change soon after it is made (issue 40)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function readyHook() {
    const hook = renderHook(() => useSync(true, applyCloud));
    // "idle" is also the starting value, so wait for the first sync to finish.
    await waitFor(() => expect(hook.result.current.synced).toBe(true));
    expect(hook.result.current.status).toBe('idle');
    mockReconcile.mockClear();
    return hook;
  }

  it('shows syncing as soon as a change is made, not "idle"', async () => {
    const { result } = await readyHook();
    act(() => result.current.changeMade());
    expect(result.current.status).toBe('syncing');
  });

  it('sends the change after a short pause, not on the 5 minute timer', async () => {
    const { result } = await readyHook();
    vi.useFakeTimers();
    act(() => result.current.changeMade());
    expect(mockReconcile).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(mockReconcile).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('idle');
  });

  it('sends a burst of changes in one run', async () => {
    const { result } = await readyHook();
    vi.useFakeTimers();
    act(() => {
      result.current.changeMade();
      result.current.changeMade();
      result.current.changeMade();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(mockReconcile).toHaveBeenCalledTimes(1);
  });

  it('runs again when a change is made while a send is in flight', async () => {
    const { result } = await readyHook();
    let finishFirst!: () => void;
    mockReconcile.mockImplementationOnce(() => new Promise<void>((resolve) => (finishFirst = resolve)));
    // Return nothing: an act callback that returns the pending promise becomes
    // an async act that never ends, and React holds back the state updates.
    act(() => {
      void result.current.triggerSync();
    });
    await waitFor(() => expect(mockReconcile).toHaveBeenCalledTimes(1));

    vi.useFakeTimers();
    act(() => result.current.changeMade());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    // Still busy with the first send, so the second hasn't started.
    expect(mockReconcile).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('syncing');

    await act(async () => {
      finishFirst();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(mockReconcile).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe('idle');
  });

  it('stays offline and sends nothing while offline', async () => {
    const { result } = await readyHook();
    setOnline(false);
    await act(async () => {
      window.dispatchEvent(new Event('offline'));
    });
    vi.useFakeTimers();
    act(() => result.current.changeMade());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(result.current.status).toBe('offline');
    expect(mockReconcile).not.toHaveBeenCalled();
  });
});
