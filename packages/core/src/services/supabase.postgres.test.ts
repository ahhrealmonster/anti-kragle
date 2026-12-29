// Runs the backup calls against a real Postgres (PGlite, in memory) built from
// this repo's own migrations. The mock client in supabase.test.ts accepts any
// payload, so it stayed green while every backup write was being rejected.
//
// Not covered: PostgREST itself, and the state of the hosted project.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { createOwnedItem } from '../domain/collection';
import { seedCatalog } from '../domain/catalog';
import type { OwnedLegoItem } from '../types/lego';
import {
  __resetSupabaseClientForTests,
  cacheCatalogItem,
  loadCollectionFromCloud,
  syncCollectionToCloud,
} from './supabase';

vi.mock('@supabase/supabase-js', () => ({ createClient: vi.fn() }));
vi.mock('../config', () => ({
  getConfig: () => ({ supabaseUrl: 'http://test', supabaseAnonKey: 'key' }),
}));

const MIGRATIONS = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../supabase/migrations',
);
const ALICE = '11111111-1111-1111-1111-111111111111';
const BOB = '22222222-2222-2222-2222-222222222222';

let db: PGlite;
let currentUser = ALICE;

type Row = Record<string, unknown>;

/** Run a statement the way PostgREST does: as `authenticated`, with RLS on. */
async function asUser(sql: string, params: unknown[]) {
  try {
    const rows = await db.transaction(async (tx) => {
      await tx.query("SELECT set_config('test.uid', $1, true)", [currentUser]);
      await tx.exec('SET LOCAL ROLE authenticated');
      return (await tx.query<{ row: Row }>(sql, params)).rows;
    });
    return { data: rows.map((r) => r.row), error: null };
  } catch (err) {
    const { code, message } = err as { code: string; message: string };
    return { data: null, error: { code, message } };
  }
}

/** The subset of supabase-js that the service uses, as the SQL PostgREST builds. */
function from(table: string) {
  const filters: Array<[string, unknown]> = [];
  const where = (offset: number) =>
    filters.map(([column], i) => `t.${column}::text = $${i + 1 + offset}`).join(' AND ');
  let run: () => ReturnType<typeof asUser>;

  const builder = {
    upsert(input: Row | Row[], options: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
      const rows = Array.isArray(input) ? input : [input];
      const columns = [...new Set(rows.flatMap(Object.keys))];
      const action = options.ignoreDuplicates
        ? 'DO NOTHING'
        : `DO UPDATE SET ${columns.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}`;
      return asUser(
        `INSERT INTO public.${table} (${columns.join(', ')})
         SELECT ${columns.join(', ')} FROM json_populate_recordset(null::public.${table}, $1::json)
         ON CONFLICT (${options.onConflict ?? 'id'}) ${action}`,
        [JSON.stringify(rows)],
      );
    },
    select(columns: string) {
      const embed = columns.includes('catalog_cache!item_id');
      run = () =>
        asUser(
          embed
            ? `SELECT to_jsonb(t) || jsonb_build_object('catalog_cache', to_jsonb(c)) AS row
               FROM public.${table} t LEFT JOIN public.catalog_cache c ON c.id = t.item_id
               WHERE ${where(0)}`
            : `SELECT to_jsonb(t) AS row FROM public.${table} t WHERE ${where(0)}`,
          filters.map(([, value]) => value),
        );
      return builder;
    },
    update(values: Row) {
      run = () =>
        asUser(
          `UPDATE public.${table} t SET ${Object.keys(values).map((c, i) => `${c} = $${i + 1}`).join(', ')}
           WHERE ${where(Object.keys(values).length)}`,
          [...Object.values(values), ...filters.map(([, value]) => value)],
        );
      return builder;
    },
    eq(column: string, value: unknown) {
      filters.push([column, value]);
      return builder;
    },
    then<T>(resolve: (result: Awaited<ReturnType<typeof asUser>>) => T) {
      return run().then(resolve);
    },
  };
  return builder;
}

const upsert = (item: OwnedLegoItem) => ({ type: 'upsert' as const, item });

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated;
    CREATE SCHEMA auth;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
      AS $$ SELECT current_setting('test.uid')::uuid $$;
    CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE
      AS $$ SELECT 'authenticated'::text $$;
    GRANT USAGE ON SCHEMA auth TO anon, authenticated;
  `);
  const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) await db.exec(readFileSync(path.join(MIGRATIONS, file), 'utf8'));
  await db.exec('GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated;');
}, 60_000);

afterAll(() => db.close());

beforeEach(async () => {
  await db.exec('TRUNCATE public.catalog_cache CASCADE');
  currentUser = ALICE;
  __resetSupabaseClientForTests();
  vi.mocked(createClient).mockReturnValue({
    from,
    auth: {
      getUser: async () => ({ data: { user: { id: currentUser } }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
  } as never);
});

describe('cloud backup against the real schema', () => {
  it('backs up a built-in catalog set and restores it with its notes', async () => {
    const item = { ...createOwnedItem(seedCatalog[0], 'collection'), notes: 'gift from Sam', quantity: 3 };
    await syncCollectionToCloud([upsert(item)]);

    const cloud = await loadCollectionFromCloud();
    expect(cloud?.items).toHaveLength(1);
    expect(cloud?.items[0]).toMatchObject({
      id: item.id, name: item.name, notes: 'gift from Sam', quantity: 3,
    });
  });

  it('updates the same row when an item is backed up again', async () => {
    const item = createOwnedItem(seedCatalog[0], 'collection');
    await syncCollectionToCloud([upsert(item)]);
    await syncCollectionToCloud([upsert({ ...item, quantity: 5 })]);

    const cloud = await loadCollectionFromCloud();
    expect(cloud?.items.map((i) => i.quantity)).toEqual([5]);
  });

  it('keeps two people who own the same set apart', async () => {
    const item = createOwnedItem(seedCatalog[0], 'collection');
    await syncCollectionToCloud([upsert({ ...item, notes: "Alice's" })]);
    currentUser = BOB;
    await syncCollectionToCloud([upsert({ ...item, notes: "Bob's" })]);

    expect((await loadCollectionFromCloud())?.items.map((i) => i.notes)).toEqual(["Bob's"]);
    currentUser = ALICE;
    expect((await loadCollectionFromCloud())?.items.map((i) => i.notes)).toEqual(["Alice's"]);
  });

  it('restores a deleted item only after it is added again', async () => {
    const item = createOwnedItem(seedCatalog[0], 'collection');
    await syncCollectionToCloud([upsert(item)]);
    await syncCollectionToCloud([{ type: 'delete', itemId: item.id, deletedAt: item.updatedAt }]);
    expect(await loadCollectionFromCloud()).toEqual({ items: [], tombstoneIds: [item.id] });

    await syncCollectionToCloud([upsert(item)]);
    expect((await loadCollectionFromCloud())?.items).toHaveLength(1);
  });

  it('backs up a set due out next year', async () => {
    const upcoming = { ...seedCatalog[0], id: 'set-next', year: new Date().getFullYear() + 1 };
    await syncCollectionToCloud([upsert(createOwnedItem(upcoming, 'wishlist'))]);
    expect((await loadCollectionFromCloud())?.items).toHaveLength(1);
  });

  it('backs up an imported part', async () => {
    const part = {
      ...seedCatalog[0], id: 'part-300121', type: 'part' as const, year: 0, theme: '', imageUrl: '', barcode: undefined,
    };
    await syncCollectionToCloud([upsert(createOwnedItem(part, 'collection'))]);
    expect((await loadCollectionFromCloud())?.items[0]).toMatchObject({ id: 'part-300121', type: 'part' });
  });

  it('caches a catalog item that is already cached without an error', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await cacheCatalogItem(seedCatalog[0]);
    await cacheCatalogItem(seedCatalog[0]);
    expect(errors).not.toHaveBeenCalled();
  });
});
