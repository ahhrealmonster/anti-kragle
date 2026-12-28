// Renders the real App with only the network edge of core mocked, because these
// bugs lived between the App, storage and sync, where the unit tests don't look.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const cloud = vi.hoisted(() => ({ load: vi.fn(), sync: vi.fn(), enrich: vi.fn() }));

vi.mock('@anti-kragle/core', async (original) => ({
  ...(await original<typeof import('@anti-kragle/core')>()),
  ensureAnonymousSession: async () => ({ ok: true, userId: 'u', isAnonymous: true }),
  getSessionSnapshot: () => ({ userId: 'u', isAnonymous: true }),
  onSessionChange: () => () => {},
  loadCollectionFromCloud: cloud.load,
  syncCollectionToCloud: cloud.sync,
  enrichPartItems: cloud.enrich,
  getOrFetchSetParts: async () => [],
}));

import { createOwnedItem, seedCatalog } from '@anti-kragle/core';
import type { OwnedLegoItem } from '@anti-kragle/core';
import { App } from './App';
import { loadCollection, saveCollection } from '../services/storage';
import { __resetReconcileForTests } from '../services/reconcile';
import { loadSyncQueue } from '../services/syncQueue';

const [castle, treeHouse] = seedCatalog;
const savedIds = () => loadCollection().map((item) => item.id).sort();
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const retrySync = async () => {
  act(() => { window.dispatchEvent(new Event('online')); });
  await settle();
};

async function openApp() {
  const view = render(<App />);
  await settle();
  return view;
}

async function importCSV(csv: string) {
  const input = document.querySelector('input[type=file]') as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File([csv], 'import.csv', { type: 'text/csv' })] } });
  const confirm = await waitFor(() => screen.getByTestId('import-confirm'));
  fireEvent.click(confirm.querySelectorAll('button')[1]);
  await settle();
}

beforeEach(() => {
  cleanup();
  localStorage.clear();
  __resetReconcileForTests();
  cloud.load.mockReset().mockResolvedValue({ items: [], tombstoneIds: [] });
  cloud.sync.mockReset().mockResolvedValue(undefined);
  cloud.enrich.mockReset().mockImplementation(async (items: OwnedLegoItem[]) => items);
});

describe('importing parts', () => {
  it('keeps Pick-a-Brick parts after a reload', async () => {
    const view = await openApp();
    await importCSV('elementId,quantity\n300121,4\n300221,2\n');
    view.unmount();
    await openApp();
    expect(savedIds()).toEqual(['part-300121', 'part-300221']);
  });

  it('does not undo an edit or a delete made while part names load', async () => {
    let finish!: () => void;
    cloud.enrich.mockImplementation(async (items: OwnedLegoItem[]) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      return items.map((item) => ({ ...item, name: 'Brick 2 x 4' }));
    });
    await openApp();
    await importCSV('elementId,quantity\n300121,4\n300221,2\n');
    fireEvent.click(screen.getByTestId('item-row-part-300121'));
    fireEvent.change(screen.getByTestId('detail-quantity'), { target: { value: '9' } });
    fireEvent.click(screen.getByTestId('item-row-part-300221'));
    fireEvent.click(screen.getByText('Remove from lists'));
    await act(async () => { finish(); });
    await settle();
    expect(loadCollection()).toMatchObject([{ id: 'part-300121', name: 'Brick 2 x 4', quantity: 9 }]);
    expect(loadCollection()).toHaveLength(1);
  });

  it('keeps notes when a file lists a set already owned, and takes the new quantity', async () => {
    saveCollection([{ ...createOwnedItem(castle, 'collection'), notes: 'gift from Sam', quantity: 3 }]);
    await openApp();
    await importCSV('Set Number,Set Name,Year,Theme,Subtheme,Pieces,Minifigures,Quantity\n10305,Castle,2022,Icons,,4514,22,5\n');
    expect(loadCollection()).toMatchObject([
      { id: castle.id, notes: 'gift from Sam', quantity: 5, imageUrl: castle.imageUrl },
    ]);
  });
});

describe('restoring from the cloud', () => {
  beforeEach(() => {
    cloud.load.mockResolvedValue({ items: [createOwnedItem(treeHouse, 'collection')], tombstoneIds: [] });
  });

  it('shows a restored set without a reload', async () => {
    await openApp();
    fireEvent.click(screen.getByText('Collection', { selector: 'button' }));
    expect(screen.queryByTestId(`item-row-${treeHouse.id}`)).not.toBeNull();
  });

  it('keeps a restored set through the next edit', async () => {
    await openApp();
    fireEvent.click(screen.getByTestId(`item-add-${castle.id}`));
    await settle();
    expect(savedIds()).toEqual([castle.id, treeHouse.id].sort());
  });

  it('keeps an edit made while the cloud is still loading', async () => {
    let answer!: (value: unknown) => void;
    cloud.load.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await openApp();
    fireEvent.click(screen.getByTestId(`item-add-${castle.id}`));
    await act(async () => { answer({ items: [createOwnedItem(treeHouse, 'collection')], tombstoneIds: [] }); });
    await settle();
    expect(savedIds()).toEqual([castle.id, treeHouse.id].sort());
  });

  it('does not bring back a set whose delete has not been sent yet', async () => {
    await openApp();
    fireEvent.click(screen.getByText('Collection', { selector: 'button' }));
    fireEvent.click(screen.getByTestId(`item-row-${treeHouse.id}`));
    fireEvent.click(screen.getByText('Remove from lists'));
    await retrySync();
    expect(savedIds()).toEqual([]);
  });

  it('does not drop a set added again after it was deleted elsewhere', async () => {
    cloud.load.mockResolvedValue({ items: [], tombstoneIds: [castle.id] });
    await openApp();
    fireEvent.click(screen.getByTestId(`item-add-${castle.id}`));
    await retrySync();
    expect(savedIds()).toEqual([castle.id]);
  });
});

describe('adding a set you already own', () => {
  it('keeps your notes and quantity, in storage and in the backup', async () => {
    saveCollection([{ ...createOwnedItem(castle, 'collection'), notes: 'gift from Sam', quantity: 3 }]);
    await openApp();
    fireEvent.click(screen.getByTestId(`item-add-${castle.id}`));
    await settle();
    const kept = { notes: 'gift from Sam', quantity: 3 };
    expect(loadCollection()).toMatchObject([kept]);
    expect(loadSyncQueue()).toMatchObject([{ type: 'upsert', item: kept }]);
  });
});

describe('backup status', () => {
  it('says "Backed up" after a sync that worked', async () => {
    await openApp();
    expect(screen.queryByTestId('backup-status-done')).not.toBeNull();
  });

  it('reports a failure, and keeps the queue, when there is no cloud session', async () => {
    cloud.load.mockResolvedValue(null);
    await openApp();
    fireEvent.click(screen.getByTestId(`item-add-${castle.id}`));
    await retrySync();
    expect(screen.queryByTestId('backup-status-done')).toBeNull();
    expect(screen.queryByTestId('backup-status-error')).not.toBeNull();
    expect(cloud.sync).not.toHaveBeenCalled();
    expect(loadSyncQueue()).toHaveLength(1);
  });
});
