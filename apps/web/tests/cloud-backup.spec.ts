import { expect, test, type Page } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';

// The cloud-backup journey, end to end: the real app, a real Supabase and its
// real access rules. Each step reads the database directly, so a screen that
// says "Backed up" can't hide a backup that never happened.
//
// SC5 (securing the backup by email) is left out: it needs a real inbox.

const SET_ID = 'set-10305';
const SET_NAME = 'Lion Knights Castle';
const COLLECTION_KEY = 'brick-ledger.collection.v1';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set. Run \`supabase start\` first.`);
  return value;
}

// These tests create users and write rows, so they refuse any Supabase but a
// local one.
const SUPABASE_URL = requireEnv('SUPABASE_URL');
if (!['127.0.0.1', 'localhost'].includes(new URL(SUPABASE_URL).hostname)) {
  throw new Error(`SUPABASE_URL must be a local Supabase, not ${new URL(SUPABASE_URL).host}.`);
}

// The service key reads past the access rules, so it only ever checks results.
// The app itself uses the publishable key, like a real visitor.
const admin = createClient(SUPABASE_URL, requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

// "Backed up" shows as soon as the session starts, before the first sync, so
// wait for the sync to finish and check it didn't fail.
async function expectSynced(page: Page) {
  await expect(page.getByTestId('backup-status-done')).toBeVisible();
  await expect(page.getByTestId('backup-status-backingup')).toHaveCount(0);
  await expect(page.getByTestId('backup-status-error')).toHaveCount(0);
}

async function signedInUserId(page: Page): Promise<string> {
  const handle = await page.waitForFunction(() => {
    const key = Object.keys(localStorage).find((k) => /^sb-.+-auth-token$/.test(k));
    if (!key) return null;
    const session = JSON.parse(localStorage.getItem(key) ?? 'null');
    return session?.user?.id ?? null;
  });
  return (await handle.jsonValue()) as string;
}

async function savedRows(userId: string) {
  const { data, error } = await admin
    .from('user_collection')
    .select('item_id, user_id, status')
    .eq('user_id', userId);
  if (error) throw new Error(`Reading user_collection failed: ${error.message}`);
  return data;
}

test.describe.configure({ mode: 'serial' });

test.describe('cloud backup', () => {
  let page: Page;
  let userId: string;

  test.beforeAll(async ({ browser }) => {
    page = await (await browser.newContext()).newPage();
  });

  test.afterAll(async () => {
    // user_collection has no foreign key to auth.users, so its rows go first.
    if (userId) {
      const rows = await admin.from('user_collection').delete().eq('user_id', userId);
      expect(rows.error).toBeNull();
      const user = await admin.auth.admin.deleteUser(userId);
      expect(user.error).toBeNull();
    }
    await page.context().close();
  });

  test('SC1: a visitor gets an anonymous session on first load', async () => {
    await page.goto('/');
    await expectSynced(page);

    userId = await signedInUserId(page);
    const { data, error } = await admin.auth.admin.getUserById(userId);
    expect(error).toBeNull();
    expect(data.user?.is_anonymous).toBe(true);
  });

  test('SC2: an added set is saved to the cloud under that session', async () => {
    await page.getByTestId(`item-add-${SET_ID}`).click();
    await expect(page.getByRole('button', { name: 'Collection', exact: true })).toHaveClass(/active/);

    // Until the change is sent, the status must not claim a backup.
    await expect(page.getByTestId('backup-status-backingup')).toBeVisible();
    await expect(page.getByTestId('backup-status-done')).toHaveCount(0);

    // No reload: the change has to go out on its own, soon after it's made.
    await expect
      .poll(() => savedRows(userId), { timeout: 10_000 })
      .toEqual([{ item_id: SET_ID, user_id: userId, status: 'collection' }]);
    await expectSynced(page);
  });

  test('SC3: a reload keeps the same session', async () => {
    await page.reload();
    await expectSynced(page);
    expect(await signedInUserId(page)).toBe(userId);
  });

  test('SC4: a collection lost from this browser comes back from the cloud', async () => {
    await page.evaluate((key) => localStorage.removeItem(key), COLLECTION_KEY);
    await page.reload();

    await page.getByRole('button', { name: 'Collection', exact: true }).click();
    await expect(page.locator('article').filter({ hasText: SET_NAME })).toBeVisible();
    expect(await signedInUserId(page)).toBe(userId);
  });
});
