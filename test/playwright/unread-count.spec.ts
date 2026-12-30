import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { mockCommonRoutes } from './helpers/mock-routes.js';

/** getUnreadCount: asserts on the answers and the requests sent, no screenshots. */

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The same tests run against the UMD bundle and the npm package's class.
const HARNESSES = [
  { name: 'UMD bundle', path: '/test/visual/inapp-enable-disable' },
  { name: 'npm PulsateSDK class', path: '/test/visual/inapp-enable-disable-npm' },
];
let harnessPath = HARNESSES[0].path;

const ALIAS_A = 'user-a';
const ALIAS_B = 'user-b';
const FEED = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../fixtures/feed-notifications.json'), 'utf-8')
);

type Server = {
  /** What the server answers for each alias; `opened` is the count left once the feed was loaded. */
  unread: Record<string, number>;
  opened: number | null;
  status: number;
  /** When set, count requests wait for it. */
  hold: Promise<void> | null;
  feedHold: Promise<void> | null;
  counts: string[];
  feeds: string[];
};

/** A server that, like the real one, returns only the count for per_page=0 and the posts otherwise. */
async function setup(page: Page): Promise<Server> {
  const server: Server = {
    unread: { [ALIAS_A]: 5, [ALIAS_B]: 9 },
    opened: null,
    status: 200,
    hold: null,
    feedHold: null,
    counts: [],
    feeds: [],
  };
  await mockCommonRoutes(page);
  await page.route('**/api/v1/session/end', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
  );
  await page.route('**/api/v1/notification/feed**', async (route) => {
    const params = new URL(route.request().url()).searchParams;
    const alias = params.get('alias') || '';
    const countOnly = params.get('per_page') === '0';
    (countOnly ? server.counts : server.feeds).push(alias);
    const total_unread = server.unread[alias];
    const status = server.status;
    await (countOnly ? server.hold : server.feedHold);
    if (!countOnly && server.opened !== null) {
      server.unread[alias] = server.opened;
    }
    await route.fulfill({
      status,
      contentType: 'application/json',
      body: JSON.stringify(
        status === 200
          ? { categories: [], total_unread, inbox_items: countOnly ? [] : FEED.inbox_items }
          : { error: 'boom' }
      ),
    });
  });
  return server;
}

function deferred() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

async function openAs(page: Page, alias: string) {
  const updated = page.waitForRequest('**/api/v1/session/update');
  await page.goto(`${harnessPath}?alias=${alias}`);
  await updated;
}

/** Asks for the count `times` times in a row and resolves with every answer. */
const unread = (page: Page, times = 1) =>
  page.evaluate(
    (n) =>
      Promise.all(
        Array.from(
          { length: n },
          () =>
            new Promise<number>((resolve) =>
              (window as any).PulsateSDK.getUnreadCount((r: { unreadCount: number }) => resolve(r.unreadCount))
            )
        )
      ),
    times
  );

/** Asks for the count without waiting for it; the answers land in window.__counts. */
const askUnread = (page: Page) =>
  page.evaluate(() => {
    const w = window as any;
    w.__counts = w.__counts || [];
    w.PulsateSDK.getUnreadCount((r: { unreadCount: number }) => w.__counts.push(r.unreadCount));
  });

const answers = (page: Page) => page.evaluate(() => (window as any).__counts || []);

const signIn = async (page: Page, alias: string) => {
  const updated = page.waitForRequest('**/api/v1/session/update');
  await page.evaluate(
    (a) => (window as any).PulsateSDK.addUser({ alias: a, guid: a, firstName: 'Test', lastName: 'User' }),
    alias
  );
  await updated;
};

const endSession = async (page: Page) => {
  const ended = page.waitForRequest('**/api/v1/session/end');
  await page.evaluate(() => (window as any).PulsateSDK.endSession());
  await ended;
};

const showFeed = (page: Page) => page.evaluate(() => (window as any).PulsateSDK.showFeed());

for (const h of HARNESSES) {
  test.describe(h.name, () => {
    test.beforeEach(() => {
      harnessPath = h.path;
    });

    test.describe('Unread count — Zero', () => {
      test('zero unread is reported as 0', async ({ page }) => {
        const server = await setup(page);
        server.unread[ALIAS_A] = 0;
        await openAs(page, ALIAS_A);

        expect(await unread(page)).toEqual([0]);
      });
    });

    test.describe('Unread count — One', () => {
      test('asks for the count only, so the feed is not marked as read', async ({ page }) => {
        const server = await setup(page);
        server.opened = 0;
        await openAs(page, ALIAS_A);

        expect(await unread(page)).toEqual([5]);
        expect(server.counts).toEqual([ALIAS_A]);
        expect(server.feeds).toEqual([]);
      });

      test('opening the feed drops the kept count', async ({ page }) => {
        const server = await setup(page);
        server.opened = 0;
        await openAs(page, ALIAS_A);
        expect(await unread(page)).toEqual([5]);

        await showFeed(page);
        await expect(page.locator('.pws-feedpost').first()).toBeVisible();

        expect(await unread(page)).toEqual([0]);
      });

      test('deleting a post drops the kept count', async ({ page }) => {
        const server = await setup(page);
        await openAs(page, ALIAS_A);
        await showFeed(page);
        await expect(page.locator('.pws-feedpost').first()).toBeVisible();
        expect(await unread(page)).toEqual([5]);

        server.unread[ALIAS_A] = 4;
        await page.locator('.pws-delete').first().click();
        await page.locator('.pws-delete-ok').click();
        await expect(page.locator('.pws-delete-modal')).toHaveCount(0);

        expect(await unread(page)).toEqual([4]);
      });
    });

    test.describe('Unread count — Many', () => {
      test('calls made together share one request and are all answered', async ({ page }) => {
        const server = await setup(page);
        await openAs(page, ALIAS_A);

        expect(await unread(page, 3)).toEqual([5, 5, 5]);
        expect(server.counts).toHaveLength(1);
      });

      for (const signOutFirst of [true, false]) {
        const how = signOutFirst ? 'after endSession' : 'without endSession';

        test(`another user ${how} gets their own count`, async ({ page }) => {
          const server = await setup(page);
          await openAs(page, ALIAS_A);
          expect(await unread(page)).toEqual([5]);

          if (signOutFirst) await endSession(page);
          await signIn(page, ALIAS_B);

          expect(await unread(page)).toEqual([9]);
          expect(server.counts).toEqual([ALIAS_A, ALIAS_B]);
        });

        test(`a late answer for the previous user, ${how}, is replaced by the new user's count`, async ({ page }) => {
          const server = await setup(page);
          const count = deferred();
          server.hold = count.promise;
          await openAs(page, ALIAS_A);
          await askUnread(page);
          await expect.poll(() => server.counts.length).toBe(1);

          if (signOutFirst) await endSession(page);
          await signIn(page, ALIAS_B);
          count.release();

          await expect.poll(() => answers(page)).toEqual([9]);
          await page.waitForTimeout(200);
          expect(await answers(page)).toEqual([9]);
        });
      }
    });

    test.describe('Unread count — Boundaries', () => {
      test('within 30 s the last count is answered at once; after that the server is asked again', async ({ page }) => {
        const server = await setup(page);
        await page.clock.install();
        await openAs(page, ALIAS_A);
        expect(await unread(page)).toEqual([5]);
        server.unread[ALIAS_A] = 3;

        await page.clock.fastForward(25_000);
        expect(await unread(page)).toEqual([5]);
        expect(server.counts).toHaveLength(1);

        await page.clock.fastForward(5_000);
        expect(await unread(page)).toEqual([3]);
        expect(server.counts).toHaveLength(2);
      });

      test('a count asked while the feed loads waits for it', async ({ page }) => {
        const server = await setup(page);
        server.opened = 0;
        const feed = deferred();
        server.feedHold = feed.promise;
        await openAs(page, ALIAS_A);

        await showFeed(page);
        await askUnread(page);
        await expect.poll(() => server.feeds.length).toBe(1);
        await page.waitForTimeout(200);
        expect(server.counts).toEqual([]);

        feed.release();
        await expect.poll(() => answers(page)).toEqual([0]);
      });

      test('a count answered from before the feed opened is not kept', async ({ page }) => {
        const server = await setup(page);
        server.opened = 0;
        const count = deferred();
        server.hold = count.promise;
        await openAs(page, ALIAS_A);
        await askUnread(page);
        await expect.poll(() => server.counts.length).toBe(1);

        await showFeed(page);
        await expect(page.locator('.pws-feedpost').first()).toBeVisible();
        count.release();
        await expect.poll(() => answers(page)).toEqual([5]);

        expect(await unread(page)).toEqual([0]);
      });
    });

    test.describe('Unread count — Interface', () => {
      test('asking for the count leaves the open feed usable', async ({ page }) => {
        await setup(page);
        await openAs(page, ALIAS_A);
        await showFeed(page);
        await expect(page.locator('.pws-feedpost').first()).toBeVisible();

        await unread(page);
        await page.getByText('View Details').first().click();

        await expect(page.locator('.pws-feed-back')).toBeVisible();
      });
    });

    test.describe('Unread count — Exceptions', () => {
      test('a failed request reaches the error handler and is not kept', async ({ page }) => {
        const server = await setup(page);
        await openAs(page, ALIAS_A);
        await page.evaluate(() => {
          const w = window as any;
          w.__errors = [];
          w.PulsateSDK.setErrorHandler((e: { status: number }) => w.__errors.push(e.status));
        });

        server.status = 503;
        await askUnread(page);
        await expect.poll(() => page.evaluate(() => (window as any).__errors)).toEqual([503]);
        expect(await answers(page)).toEqual([]);

        server.status = 200;
        expect(await unread(page)).toEqual([5]);
      });
    });
  });
}
