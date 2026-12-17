import { test, expect, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { mockCommonRoutes } from './helpers/mock-routes.js';

/**
 * setInAppNotificationEnabled / isInAppNotificationEnabled / showLastInAppNotification
 * (parity with the native SDKs).
 * Behaviour only: asserts on the DOM, the /statistics request bodies and storage, no screenshots.
 */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const fixture = (name: string) =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, `../fixtures/${name}`), 'utf-8'));

const LARGE = fixture('inapp-large-notification.json');
const LARGE_NEWER = fixture('inapp-large-text-only.json');
const SMALL = fixture('inapp-small-notification.json');
const NONE = {};

const CAMPAIGN = 'test-campaign-guid-001';
const CAMPAIGN_NEWER = 'test-campaign-guid-text-only';

const ALIAS_A = 'user-a';
const ALIAS_B = 'user-b';

const FLAG_KEY = 'pws_inapp_enabled';
const BLOCKED_KEY = 'pws_blocked_inapp';

type Stat = { alias: string; campaignGuid: string; key: string };

/**
 * Mocks the API. `sessionResponses` are returned by successive session/start calls; the last
 * one repeats. Returns the recorded /statistics bodies.
 */
async function setup(page: Page, sessionResponses: object[] = [NONE]) {
  await mockCommonRoutes(page);

  const queue = [...sessionResponses];
  await page.route('**/api/v1/session/start', (route) => {
    const body = queue.length > 1 ? queue.shift() : queue[0];
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });

  await page.route('**/api/v1/session/end', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
  );

  const stats: Stat[] = [];
  await page.route('**/api/v1/statistics', (route) => {
    stats.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  return { stats };
}

// Clean URLs: `serve` redirects `*.html` to them and drops the query string on the way.
// The same tests run against the UMD bundle (script-tag snippet) and the npm package's class.
const HARNESSES = [
  { name: 'UMD bundle', path: '/test/visual/inapp-enable-disable' },
  { name: 'npm PulsateSDK class', path: '/test/visual/inapp-enable-disable-npm' },
];
// Set in beforeEach: a worker runs one test at a time.
let harnessPath = HARNESSES[0].path;
const isNpmClass = () => harnessPath === HARNESSES[1].path;
// The class resumes the tab's session on construction, so its addUser on a reloaded page
// does not call session/start again: a newer in-app never arrives after a reload there.
const NO_NEW_SESSION_ON_RELOAD = 'npm class: no session/start on a reload in the same tab';
const harness = (query = '') => `${harnessPath}${query}`;

/**
 * Loads the harness as a logged-in page (addUser queued before the bundle) and waits for session
 * start. With `queue`, the page first runs the `window.__pwsBeforeLoad` set by `queueBeforeLoad`.
 */
async function openAs(page: Page, alias: string, { showInapp = true, queue = false } = {}) {
  const sessionUpdated = page.waitForRequest('**/api/v1/session/update');
  await page.goto(
    harness(`?alias=${alias}${showInapp ? '' : '&showInapp=0'}${queue ? '&queue=1' : ''}`)
  );
  await sessionUpdated;
}

/** Calls made through the snippet stubs before the bundle loads (pages opened with `queue`). */
async function queueBeforeLoad(page: Page, fn: (sdk: any) => void) {
  await page.addInitScript(`window.__pwsBeforeLoad = ${fn.toString()};`);
}

/** Loads the harness with no user (e.g. a login page). */
async function openLoggedOut(page: Page) {
  await page.goto(harness());
}

/** Gives fire-and-forget work (stats, branding) time to land before asserting that nothing happened. */
const settle = (page: Page) => page.waitForTimeout(300);

const keysFor = (stats: Stat[], campaignGuid: string) =>
  stats.filter((s) => s.campaignGuid === campaignGuid).map((s) => s.key);

const setEnabled = (page: Page, enabled: unknown) =>
  page.evaluate((v) => (window as any).PulsateSDK.setInAppNotificationEnabled(v), enabled);

/** Resolves with the reported value and how many times the callback fired. */
const isEnabled = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<{ value: boolean; calls: number }>((resolve) => {
        let calls = 0;
        let value: boolean;
        (window as any).PulsateSDK.isInAppNotificationEnabled((v: boolean) => {
          calls += 1;
          value = v;
        });
        setTimeout(() => resolve({ value, calls }), 50);
      })
  );

const showLast = (page: Page) =>
  page.evaluate(() => (window as any).PulsateSDK.showLastInAppNotification());

const endSession = async (page: Page) => {
  const ended = page.waitForRequest('**/api/v1/session/end');
  await page.evaluate(() => (window as any).PulsateSDK.endSession());
  await ended;
};

const flagMap = (page: Page) =>
  page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), FLAG_KEY);

const blockedInApp = (page: Page) =>
  page.evaluate((k) => JSON.parse(sessionStorage.getItem(k) || 'null'), BLOCKED_KEY);

/** Precondition: in-apps disabled for `alias`, written the way the SDK stores it. */
async function disableFor(page: Page, alias: string) {
  await openLoggedOut(page);
  await page.evaluate(([k, a]) => localStorage.setItem(k, JSON.stringify({ [a]: false })), [FLAG_KEY, alias]);
}

for (const h of HARNESSES) {
  test.describe(h.name, () => {
    test.beforeEach(() => {
      harnessPath = h.path;
    });

    test.describe('InApp enable/disable — Zero', () => {
      test('no flag stored: the in-app shows and sends delivery + impression', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);

        await openAs(page, ALIAS_A);

        await expect(page.locator('.pws-modal')).toBeVisible();
        await expect.poll(() => keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_impression']);
        expect(await blockedInApp(page)).toBeNull();
      });

      test('isInAppNotificationEnabled reports true, exactly once, with nothing stored', async ({ page }) => {
        await setup(page);

        await openLoggedOut(page);
        expect(await isEnabled(page)).toEqual({ value: true, calls: 1 });

        await openAs(page, ALIAS_A);
        expect(await isEnabled(page)).toEqual({ value: true, calls: 1 });
        expect(await flagMap(page)).toBeNull();
      });

      test('showLastInAppNotification with nothing blocked does nothing', async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        await openAs(page, ALIAS_A);

        await showLast(page);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(stats).toEqual([]);
      });
    });

    test.describe('InApp enable/disable — One', () => {
      test('set(false) on a page with no user applies to the user who logs in next', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);

        await openLoggedOut(page);
        await setEnabled(page, false);
        expect(await flagMap(page)).toEqual({ '': false });

        await openAs(page, ALIAS_A);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        await expect.poll(() => keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(stats.every((s) => s.alias === ALIAS_A)).toBe(true);
        expect(await blockedInApp(page)).toMatchObject({ alias: ALIAS_A, inApp: { campaign_guid: CAMPAIGN } });
        expect(await flagMap(page)).toEqual({ [ALIAS_A]: false });
        expect(await isEnabled(page)).toEqual({ value: false, calls: 1 });
      });

      test('set with a user logged in is stored for that user', async ({ page }) => {
        await setup(page);
        await openAs(page, ALIAS_A);

        await setEnabled(page, false);
        expect(await flagMap(page)).toEqual({ [ALIAS_A]: false });
        expect((await isEnabled(page)).value).toBe(false);

        await setEnabled(page, true);
        expect(await flagMap(page)).toEqual({});
        expect((await isEnabled(page)).value).toBe(true);
      });
    });

    test.describe('InApp enable/disable — One (showing the blocked in-app)', () => {
      test('showLast shows it while still disabled, records only the impression, and runs once', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();

        await showLast(page);
        await expect(page.locator('.pws-modal')).toBeVisible();
        await expect
          .poll(() => keysFor(stats, CAMPAIGN))
          .toEqual(['in_app_delivery', 'in_app_bounce', 'in_app_impression']);
        expect(await blockedInApp(page)).toBeNull();
        expect((await isEnabled(page)).value).toBe(false);

        await showLast(page);
        await settle(page);
        await expect(page.locator('.pws-modal')).toHaveCount(1);
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce', 'in_app_impression']);
      });

      test('set(true) shows the blocked in-app, impression only', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();

        await setEnabled(page, true);

        await expect(page.locator('.pws-modal')).toBeVisible();
        await expect
          .poll(() => keysFor(stats, CAMPAIGN))
          .toEqual(['in_app_delivery', 'in_app_bounce', 'in_app_impression']);
        expect(await flagMap(page)).toEqual({});
      });
    });

    test.describe('InApp enable/disable — Many', () => {
      test('the flag persists in a new page of the same browser', async ({ page, context }) => {
        await setup(page);
        await openAs(page, ALIAS_A);
        await setEnabled(page, false);

        const other = await context.newPage();
        const { stats } = await setup(other, [LARGE]);
        await openAs(other, ALIAS_A);
        await settle(other);

        await expect(other.locator('.pws-modal')).toHaveCount(0);
        await expect.poll(() => keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
      });

      test('per user: B is not affected by A, and A keeps its value after B', async ({ page }) => {
        const { stats } = await setup(page, [NONE, LARGE]);

        await openAs(page, ALIAS_A);
        await setEnabled(page, false);
        await endSession(page);

        await openAs(page, ALIAS_B);
        await expect(page.locator('.pws-modal')).toBeVisible();
        await endSession(page);

        await openAs(page, ALIAS_A);
        await settle(page);
        await expect(page.locator('.pws-modal')).toHaveCount(0);

        const byAlias = (alias: string) => stats.filter((s) => s.alias === alias).map((s) => s.key);
        expect(byAlias(ALIAS_B)).toEqual(['in_app_delivery', 'in_app_impression']);
        expect(byAlias(ALIAS_A)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(await flagMap(page)).toEqual({ [ALIAS_A]: false });
      });

      test('a reload with no in-app keeps the blocked one', async ({ page }) => {
        await setup(page, [LARGE, NONE]);
        await disableFor(page, ALIAS_A);

        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).toMatchObject({ inApp: { campaign_guid: CAMPAIGN } });

        await openAs(page, ALIAS_A);
        await settle(page);
        expect(await blockedInApp(page)).toMatchObject({ alias: ALIAS_A, inApp: { campaign_guid: CAMPAIGN } });
      });

      test('after a reload, showLast shows the blocked in-app without a second delivery', async ({ page }) => {
        const { stats } = await setup(page, [LARGE, NONE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();

        await openAs(page, ALIAS_A);
        await showLast(page);

        await expect(page.locator('.pws-modal')).toBeVisible();
        await expect
          .poll(() => keysFor(stats, CAMPAIGN))
          .toEqual(['in_app_delivery', 'in_app_bounce', 'in_app_impression']);
      });

      test('a newer blocked in-app replaces the older one', async ({ page }) => {
        test.skip(isNpmClass(), NO_NEW_SESSION_ON_RELOAD);
        const { stats } = await setup(page, [LARGE, LARGE_NEWER]);
        await disableFor(page, ALIAS_A);

        await openAs(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await settle(page);

        expect(await blockedInApp(page)).toMatchObject({ inApp: { campaign_guid: CAMPAIGN_NEWER } });
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(keysFor(stats, CAMPAIGN_NEWER)).toEqual(['in_app_delivery', 'in_app_bounce']);
      });

      test('a newer in-app that is shown clears the older blocked one', async ({ page }) => {
        test.skip(isNpmClass(), NO_NEW_SESSION_ON_RELOAD);
        await setup(page, [LARGE, LARGE_NEWER]);
        await disableFor(page, ALIAS_A);

        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();
        // re-enabled without set(true), which would show and clear the older one itself
        await page.evaluate((k) => localStorage.removeItem(k), FLAG_KEY);

        await openAs(page, ALIAS_A);
        await expect(page.locator('.pws-modal')).toHaveCount(1);
        await settle(page);
        expect(await blockedInApp(page)).toBeNull();
      });

      test('set(true) leaves no entry for the user in the browser', async ({ page }) => {
        await setup(page);
        await openAs(page, ALIAS_A);

        await setEnabled(page, false);
        expect(await flagMap(page)).toEqual({ [ALIAS_A]: false });
        await setEnabled(page, true);

        expect(await flagMap(page)).toEqual({});
        expect((await isEnabled(page)).value).toBe(true);
      });

      test('a pending true turns on the in-apps of the user who logs in next and leaves no entry', async ({ page }) => {
        await setup(page);
        await disableFor(page, ALIAS_A);
        await setEnabled(page, true);
        expect(await flagMap(page)).toEqual({ [ALIAS_A]: false, '': true });

        await openAs(page, ALIAS_A);

        expect(await flagMap(page)).toEqual({});
        expect((await isEnabled(page)).value).toBe(true);
      });

      test('a pending value persists across page loads until a user logs in', async ({ page }) => {
        await setup(page);

        await openLoggedOut(page);
        await setEnabled(page, false);
        await openLoggedOut(page);

        expect((await isEnabled(page)).value).toBe(false);
        expect(await flagMap(page)).toEqual({ '': false });
      });
    });

    test.describe('InApp enable/disable — Boundaries', () => {
      test('a small in-app while disabled is dropped as today: no bounce, nothing stored', async ({ page }) => {
        const { stats } = await setup(page, [SMALL]);
        await disableFor(page, ALIAS_A);

        await openAs(page, ALIAS_A);
        await settle(page);

        expect(stats).toEqual([]);
        expect(await blockedInApp(page)).toBeNull();
      });

      test('showInapp: false while disabled behaves as today: no stats, nothing stored', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);

        await openAs(page, ALIAS_A, { showInapp: false });
        await settle(page);

        expect(stats).toEqual([]);
        expect(await blockedInApp(page)).toBeNull();
      });

      test('a small in-app leaves an older blocked in-app in place', async ({ page }) => {
        await setup(page, [LARGE, SMALL]);
        await disableFor(page, ALIAS_A);

        await openAs(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await settle(page);

        expect(await blockedInApp(page)).toMatchObject({ inApp: { campaign_guid: CAMPAIGN } });
      });

      test('an in-app under showInapp: false leaves an older blocked in-app in place', async ({ page }) => {
        await setup(page, [LARGE, LARGE_NEWER]);
        await disableFor(page, ALIAS_A);

        await openAs(page, ALIAS_A);
        await openAs(page, ALIAS_A, { showInapp: false });
        await settle(page);

        expect(await blockedInApp(page)).toMatchObject({ inApp: { campaign_guid: CAMPAIGN } });
      });

      test('endSession clears the blocked in-app, keeps the flag, and a later set is pending', async ({ page }) => {
        await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);

        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();

        await endSession(page);
        expect(await blockedInApp(page)).toBeNull();
        expect(await flagMap(page)).toEqual({ [ALIAS_A]: false });

        await setEnabled(page, true);
        expect(await flagMap(page)).toEqual({ [ALIAS_A]: false, '': true });
        expect((await isEnabled(page)).value).toBe(true);
      });

      test("set(true) then set(false) after endSession: the next user's in-app stays blocked", async ({ page }) => {
        const { stats } = await setup(page, [NONE, LARGE]);
        await openAs(page, ALIAS_A);
        await endSession(page);

        await setEnabled(page, true);
        await setEnabled(page, false);
        const sessionUpdated = page.waitForRequest('**/api/v1/session/update');
        await page.evaluate(
          (alias) => (window as any).PulsateSDK.addUser({ alias, guid: alias, firstName: 'Test', lastName: 'User' }),
          ALIAS_B
        );
        await sessionUpdated;
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(await blockedInApp(page)).toMatchObject({ alias: ALIAS_B, inApp: { campaign_guid: CAMPAIGN } });
        expect(await flagMap(page)).toEqual({ [ALIAS_B]: false });
      });
    });

    test.describe('InApp enable/disable — Boundaries (who sees the blocked in-app)', () => {
      test("another user in the same tab never sees the previous user's blocked in-app", async ({ page }) => {
        const { stats } = await setup(page, [LARGE, NONE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).toMatchObject({ alias: ALIAS_A });

        await openAs(page, ALIAS_B);
        await showLast(page);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(stats.filter((s) => s.alias === ALIAS_B)).toEqual([]);
        expect(await blockedInApp(page)).toBeNull();
      });

      test("after endSession, the next user on the same page never gets the previous user's held-back in-app", async ({ page }) => {
        const { stats } = await setup(page, [LARGE, NONE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).toMatchObject({ alias: ALIAS_A });

        await endSession(page);
        const sessionUpdated = page.waitForRequest('**/api/v1/session/update');
        await page.evaluate(
          (alias) => (window as any).PulsateSDK.addUser({ alias, guid: alias, firstName: 'Test', lastName: 'User' }),
          ALIAS_B
        );
        await sessionUpdated;
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        const markup = await page.evaluate(
          () =>
            new Promise((resolve) =>
              (window as any).PulsateSDK.getInappNotification((m: unknown) => resolve(m ?? null))
            )
        );
        expect(markup).toBeNull();
        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(stats.filter((s) => s.alias === ALIAS_B)).toEqual([]);
      });

      test("addUser of another user without endSession drops the previous user's held-back in-app", async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).toMatchObject({ alias: ALIAS_A });

        const sessionUpdated = page.waitForRequest('**/api/v1/session/update');
        await page.evaluate(
          (alias) => (window as any).PulsateSDK.addUser({ alias, guid: alias, firstName: 'Test', lastName: 'User' }),
          ALIAS_B
        );
        await sessionUpdated;

        expect(await blockedInApp(page)).toBeNull();
        const markup = await page.evaluate(
          () =>
            new Promise((resolve) =>
              (window as any).PulsateSDK.getInappNotification((m: unknown) => resolve(m ?? null))
            )
        );
        expect(markup).toBeNull();
        await settle(page);
        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(stats.filter((s) => s.alias === ALIAS_B)).toEqual([]);
      });

      test("a page that adds another user drops the previous user's held-back in-app", async ({ page }) => {
        await setup(page, [LARGE, NONE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).toMatchObject({ alias: ALIAS_A });

        await openAs(page, ALIAS_B);

        expect(await blockedInApp(page)).toBeNull();
      });

      test('endSession while the session-start branding loads: the in-app is not shown after logout', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await page.route('**/api/v1/branding**', async (route) => {
          await page.evaluate(() => (window as any).PulsateSDK.endSession());
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) });
        });

        await openAs(page, ALIAS_A);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual([]);
      });

      test('an in-app the previous user saw is not shown again to the next user after endSession', async ({ page }) => {
        const { stats } = await setup(page, [LARGE, NONE]);
        await openAs(page, ALIAS_A);
        await expect(page.locator('.pws-modal')).toBeVisible();
        await page.locator('.pws-dismiss').first().click();
        await expect(page.locator('.pws-modal')).toHaveCount(0);

        await endSession(page);
        const sessionUpdated = page.waitForRequest('**/api/v1/session/update');
        await page.evaluate(
          (alias) => (window as any).PulsateSDK.addUser({ alias, guid: alias, firstName: 'Test', lastName: 'User' }),
          ALIAS_B
        );
        await sessionUpdated;
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        const markup = await page.evaluate(
          () =>
            new Promise((resolve) =>
              (window as any).PulsateSDK.getInappNotification((m: unknown) => resolve(m ?? null))
            )
        );
        expect(markup).toBeNull();
        expect(stats.filter((s) => s.alias === ALIAS_B)).toEqual([]);
      });

      test('addUser of another user without endSession: getInappNotification has nothing for them', async ({ page }) => {
        await setup(page, [LARGE]);
        await openAs(page, ALIAS_A);
        await expect(page.locator('.pws-modal')).toBeVisible();

        const sessionUpdated = page.waitForRequest('**/api/v1/session/update');
        await page.evaluate(
          (alias) => (window as any).PulsateSDK.addUser({ alias, guid: alias, firstName: 'Test', lastName: 'User' }),
          ALIAS_B
        );
        await sessionUpdated;

        const markup = await page.evaluate(
          () =>
            new Promise((resolve) =>
              (window as any).PulsateSDK.getInappNotification((m: unknown) => resolve(m ?? null))
            )
        );
        expect(markup).toBeNull();
      });

      test('getInappNotification renders the blocked in-app as before, and showLast then does nothing', async ({ page }) => {
        await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();

        const gotMarkup = await page.evaluate(
          () =>
            new Promise<boolean>((resolve) =>
              (window as any).PulsateSDK.getInappNotification((markup: unknown) => resolve(markup != null))
            )
        );
        expect(gotMarkup).toBe(true);
        await expect(page.locator('.pws-modal')).toHaveCount(1);
        expect(await blockedInApp(page)).toBeNull();

        await showLast(page);
        await settle(page);
        await expect(page.locator('.pws-modal')).toHaveCount(1);
      });

      test('an in-app blocked at session start still gets the branding getInappNotification renders', async ({ page }) => {
        const FEED_URL = 'https://bank.example/feed';
        const openFeedInApp = structuredClone(LARGE);
        const cta = openFeedInApp.in_app_notification.front.find((f: any) => f.type === 'call_to_action');
        cta.attrs[0].destination_type = 'openfeed';
        await setup(page, [openFeedInApp]);
        await page.route('**/api/v1/branding**', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ enabled: true, feed_web_url: FEED_URL }),
          })
        );
        await disableFor(page, ALIAS_A);

        const branding = page.waitForResponse('**/api/v1/branding**');
        await openAs(page, ALIAS_A);
        await branding;
        await settle(page);
        await expect(page.locator('.pws-modal')).toHaveCount(0);

        await page.evaluate(() => (window as any).PulsateSDK.getInappNotification(() => {}));

        await expect(page.locator('.pws-cta-item').first()).toHaveAttribute('href', FEED_URL);
      });
    });

    test.describe('InApp enable/disable — Interface (calls queued before the bundle loads)', () => {
      test('set(false) queued with addUser blocks the in-app on the very first load', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await queueBeforeLoad(page, (sdk) => sdk.setInAppNotificationEnabled(false));

        await openAs(page, ALIAS_A, { queue: true });
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        await expect.poll(() => keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(await flagMap(page)).toEqual({ [ALIAS_A]: false });
      });

      test('queued isInAppNotificationEnabled callbacks fire exactly once, in queue order', async ({ page }) => {
        await setup(page);
        await queueBeforeLoad(page, (sdk) => {
          (window as any).__calls = [];
          sdk.isInAppNotificationEnabled((v: boolean) => (window as any).__calls.push(v));
          sdk.setInAppNotificationEnabled(false);
          sdk.isInAppNotificationEnabled((v: boolean) => (window as any).__calls.push(v));
        });

        await openAs(page, ALIAS_A, { queue: true });
        await settle(page);

        expect(await page.evaluate(() => (window as any).__calls)).toEqual([true, false]);
      });

      test('a queued showLast runs after the block decision: it shows the in-app just blocked', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await queueBeforeLoad(page, (sdk) => {
          sdk.setInAppNotificationEnabled(false);
          sdk.showLastInAppNotification();
        });

        await openAs(page, ALIAS_A, { queue: true });

        await expect(page.locator('.pws-modal')).toBeVisible();
        await expect
          .poll(() => keysFor(stats, CAMPAIGN))
          .toEqual(['in_app_delivery', 'in_app_bounce', 'in_app_impression']);
        expect(await blockedInApp(page)).toBeNull();
      });

      test('a queued set(true) shows the in-app blocked on an earlier page', async ({ page }) => {
        const { stats } = await setup(page, [LARGE, NONE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();

        await queueBeforeLoad(page, (sdk) => sdk.setInAppNotificationEnabled(true));
        await openAs(page, ALIAS_A, { queue: true });

        await expect(page.locator('.pws-modal')).toBeVisible();
        await expect
          .poll(() => keysFor(stats, CAMPAIGN))
          .toEqual(['in_app_delivery', 'in_app_bounce', 'in_app_impression']);
        expect(await flagMap(page)).toEqual({});
      });

      test('a queued set(true) then set(false) keeps the in-app blocked', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await queueBeforeLoad(page, (sdk) => {
          sdk.setInAppNotificationEnabled(true);
          sdk.setInAppNotificationEnabled(false);
        });

        await openAs(page, ALIAS_A, { queue: true });
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(await blockedInApp(page)).toMatchObject({ alias: ALIAS_A, inApp: { campaign_guid: CAMPAIGN } });
      });

      test('a queued set(true) with a newer in-app at session start shows only the newer one', async ({ page }) => {
        test.skip(isNpmClass(), NO_NEW_SESSION_ON_RELOAD);
        const { stats } = await setup(page, [LARGE, LARGE_NEWER]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();

        await queueBeforeLoad(page, (sdk) => sdk.setInAppNotificationEnabled(true));
        await openAs(page, ALIAS_A, { queue: true });
        await expect(page.locator('.pws-modal')).toBeVisible();
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(1);
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(keysFor(stats, CAMPAIGN_NEWER)).toEqual(['in_app_delivery', 'in_app_impression']);
        expect(await blockedInApp(page)).toBeNull();
      });

      test('a queued set(false) does not overwrite a set(true) made while the session starts', async ({ page }) => {
        await setup(page, [LARGE]);
        await page.route('**/api/v1/session/start', async (route) => {
          await page.evaluate(() => (window as any).PulsateSDK.setInAppNotificationEnabled(true));
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(LARGE) });
        });
        await queueBeforeLoad(page, (sdk) => sdk.setInAppNotificationEnabled(false));

        await openAs(page, ALIAS_A, { queue: true });

        await expect(page.locator('.pws-modal')).toBeVisible();
        await settle(page);
        expect(await flagMap(page)).toEqual({});
      });

      test('a resumed session (no addUser on this page) runs a queued showLast', async ({ page }) => {
        await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();

        await queueBeforeLoad(page, (sdk) => sdk.showLastInAppNotification());
        await page.goto(harness('?queue=1'));

        await expect(page.locator('.pws-modal')).toBeVisible();
      });

      test('a set queued on a page that resumes the session applies to the resumed user', async ({ page }) => {
        await setup(page);
        await openAs(page, ALIAS_A);

        await queueBeforeLoad(page, (sdk) => sdk.setInAppNotificationEnabled(false));
        await page.goto(harness('?queue=1'));
        await settle(page);

        expect(await flagMap(page)).toEqual({ [ALIAS_A]: false });
      });

      test('a set queued after endSession on a page that resumes the session is pending for the next user', async ({ page }) => {
        await setup(page);
        await openAs(page, ALIAS_A);

        await queueBeforeLoad(page, (sdk) => {
          sdk.endSession();
          sdk.setInAppNotificationEnabled(false);
        });
        await page.goto(harness('?queue=1'));
        await settle(page);

        expect(await flagMap(page)).toEqual({ '': false });
      });

      test('a resumed session does not take over a pending value (e.g. set on a login page in another tab)', async ({ page }) => {
        await setup(page);
        await openAs(page, ALIAS_A);
        await page.evaluate((k) => localStorage.setItem(k, JSON.stringify({ '': false })), FLAG_KEY);

        await page.goto(harness());
        await settle(page);

        expect(await flagMap(page)).toEqual({ '': false });
        expect((await isEnabled(page)).value).toBe(true);
      });

      test('the routine init of the signed-in user does not take over a pending value set in another tab', async ({ page }) => {
        await setup(page);
        await openAs(page, ALIAS_A);
        // another tab, on a logged-out page, called set(false)
        await page.evaluate((k) => localStorage.setItem(k, JSON.stringify({ '': false })), FLAG_KEY);

        // the next page of this tab queues init(A) again, then calls it once more after load
        await openAs(page, ALIAS_A);
        await page.evaluate(
          (a) => (window as any).PulsateSDK.addUser({ alias: a, guid: a, firstName: 'Test', lastName: 'User' }),
          ALIAS_A
        );
        await settle(page);

        expect(await flagMap(page)).toEqual({ '': false });
        expect((await isEnabled(page)).value).toBe(true);
      });

      test('a sign-in after endSession on the same page takes over the pending value', async ({ page }) => {
        await setup(page);
        await openAs(page, ALIAS_A);
        await endSession(page);
        await setEnabled(page, false);

        const updated = page.waitForRequest('**/api/v1/session/update');
        await page.evaluate(
          (a) => (window as any).PulsateSDK.addUser({ alias: a, guid: a, firstName: 'Test', lastName: 'User' }),
          ALIAS_A
        );
        await updated;

        expect(await flagMap(page)).toEqual({ [ALIAS_A]: false });
      });
    });

    test.describe('InApp enable/disable — Interface', () => {
      test('the bundle exposes the new methods on window.PulsateSDK', async ({ page }) => {
        await setup(page);
        await openLoggedOut(page);

        const types = await page.evaluate(() => [
          typeof (window as any).PulsateSDK.setInAppNotificationEnabled,
          typeof (window as any).PulsateSDK.isInAppNotificationEnabled,
          typeof (window as any).PulsateSDK.showLastInAppNotification,
        ]);
        expect(types).toEqual(['function', 'function', 'function']);
      });

      test('isInAppNotificationEnabled without a callback does nothing', async ({ page }) => {
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await setup(page);
        await openLoggedOut(page);

        await page.evaluate(() => (window as any).PulsateSDK.isInAppNotificationEnabled());
        expect(errors).toEqual([]);
      });
    });

    test.describe('InApp enable/disable — Exceptions', () => {
      test('localStorage throws: in-apps still show and set works for the page', async ({ page }) => {
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        await page.addInitScript((key) => {
          const getItem = Storage.prototype.getItem;
          const setItem = Storage.prototype.setItem;
          Storage.prototype.getItem = function (k: string) {
            if (k === key) throw new DOMException('blocked', 'SecurityError');
            return getItem.call(this, k);
          };
          Storage.prototype.setItem = function (k: string, v: string) {
            if (k === key) throw new DOMException('blocked', 'SecurityError');
            return setItem.call(this, k, v);
          };
        }, FLAG_KEY);
        const { stats } = await setup(page, [LARGE]);

        await openAs(page, ALIAS_A);
        await expect(page.locator('.pws-modal')).toBeVisible();
        await expect.poll(() => keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_impression']);

        await setEnabled(page, false);
        expect((await isEnabled(page)).value).toBe(false);
        expect(errors).toEqual([]);
      });

      test('a write that fails once does not hide a later one that succeeds', async ({ page }) => {
        await page.addInitScript((key) => {
          const setItem = Storage.prototype.setItem;
          let failNext = true;
          Storage.prototype.setItem = function (k: string, v: string) {
            if (k === key && failNext) {
              failNext = false;
              throw new DOMException('full', 'QuotaExceededError');
            }
            return setItem.call(this, k, v);
          };
        }, FLAG_KEY);
        await setup(page);
        await openAs(page, ALIAS_A);

        await setEnabled(page, false);
        expect((await isEnabled(page)).value).toBe(false);
        await setEnabled(page, true);

        expect((await isEnabled(page)).value).toBe(true);
        expect(await flagMap(page)).toEqual({});
      });

      test('sessionStorage throws: the session still starts, as it did before these methods existed', async ({ page }) => {
        // The class calls addUser only after its constructor, whose session-resume read
        // throws first: it never started a session with sessionStorage blocked.
        test.skip(isNpmClass(), 'npm class: no session with sessionStorage blocked, before or after');
        await page.addInitScript(() => {
          for (const method of ['getItem', 'setItem', 'removeItem'] as const) {
            const original = Storage.prototype[method] as (...a: any[]) => any;
            (Storage.prototype as any)[method] = function (this: Storage, ...a: any[]) {
              if (this === window.sessionStorage) throw new DOMException('blocked', 'SecurityError');
              return original.apply(this, a);
            };
          }
        });
        await setup(page, [LARGE]);

        const sessionStarted = page.waitForRequest('**/api/v1/session/start');
        await page.goto(harness(`?alias=${ALIAS_A}`));

        await sessionStarted;
      });

      test('showLast applies the branding to the blocked in-app before showing it', async ({ page }) => {
        const FEED_URL = 'https://bank.example/feed';
        const openFeedInApp = structuredClone(LARGE);
        const cta = openFeedInApp.in_app_notification.front.find((f: any) => f.type === 'call_to_action');
        cta.attrs[0].destination_type = 'openfeed';
        await setup(page, [openFeedInApp]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();
        await page.route('**/api/v1/branding**', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ enabled: true, feed_web_url: FEED_URL }),
          })
        );

        await showLast(page);

        await expect(page.locator('.pws-cta-item').first()).toHaveAttribute('href', FEED_URL);
      });

      test('the branding request fails during showLast: the in-app still shows', async ({ page }) => {
        await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();
        await page.route('**/api/v1/branding**', (route) => route.fulfill({ status: 500, body: '' }));

        await showLast(page);

        await expect(page.locator('.pws-modal')).toBeVisible();
      });

      test('a corrupt stored flag counts as enabled', async ({ page }) => {
        await setup(page, [LARGE]);
        await openLoggedOut(page);
        await page.evaluate((k) => localStorage.setItem(k, 'not json'), FLAG_KEY);

        await openAs(page, ALIAS_A);
        await expect(page.locator('.pws-modal')).toBeVisible();
      });

      test('set with a non-boolean reports an error and changes nothing', async ({ page }) => {
        await setup(page);
        await openAs(page, ALIAS_A);

        const message = await page.evaluate(
          () =>
            new Promise<string>((resolve) => {
              (window as any).PulsateSDK.setErrorHandler((e: Error) => resolve(e.message));
              (window as any).PulsateSDK.setInAppNotificationEnabled('false');
            })
        );

        expect(message).toContain('setInAppNotificationEnabled expects a boolean');
        expect(await flagMap(page)).toBeNull();
        expect((await isEnabled(page)).value).toBe(true);
      });
    });

    test.describe('InApp enable/disable — Simple', () => {
      test('set(false) while branding is loading blocks the in-app', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await page.route('**/api/v1/branding**', async (route) => {
          await page.evaluate(() => (window as any).PulsateSDK.setInAppNotificationEnabled(false));
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) });
        });

        await openAs(page, ALIAS_A);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        await expect.poll(() => keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(await blockedInApp(page)).toMatchObject({ alias: ALIAS_A, inApp: { campaign_guid: CAMPAIGN } });
      });

      test('set(false) then endSession while branding is loading: the in-app is neither shown nor kept', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await page.route('**/api/v1/branding**', async (route) => {
          await page.evaluate(() => {
            (window as any).PulsateSDK.setInAppNotificationEnabled(false);
            (window as any).PulsateSDK.endSession();
          });
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) });
        });

        await openAs(page, ALIAS_A);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual([]);
        expect(await blockedInApp(page)).toBeNull();
      });

      test("set(false) then endSession while branding is loading: the next user on the page does not get that in-app", async ({ page }) => {
        const { stats } = await setup(page, [LARGE, NONE]);
        await page.route('**/api/v1/branding**', async (route) => {
          await page.evaluate(() => {
            (window as any).PulsateSDK.setInAppNotificationEnabled(false);
            (window as any).PulsateSDK.endSession();
          });
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) });
        });
        await openAs(page, ALIAS_A);
        await settle(page);

        const sessionUpdated = page.waitForRequest('**/api/v1/session/update');
        await page.evaluate(
          (alias) => (window as any).PulsateSDK.addUser({ alias, guid: alias, firstName: 'Test', lastName: 'User' }),
          ALIAS_B
        );
        await sessionUpdated;
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual([]);
      });

      test('set(true) then set(false) while the branding loads: the in-app stays held back', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);
        const sessionBranding = page.waitForResponse('**/api/v1/branding**');
        await openAs(page, ALIAS_A);
        await sessionBranding;
        await expect.poll(() => blockedInApp(page)).not.toBeNull();
        await page.route('**/api/v1/branding**', async (route) => {
          await page.evaluate(() => (window as any).PulsateSDK.setInAppNotificationEnabled(false));
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) });
        });

        await setEnabled(page, true);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(await blockedInApp(page)).toMatchObject({ alias: ALIAS_A, inApp: { campaign_guid: CAMPAIGN } });
      });

      test('endSession while showLast loads the branding: the in-app is not shown', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();
        await page.route('**/api/v1/branding**', async (route) => {
          await page.evaluate(() => (window as any).PulsateSDK.endSession());
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ enabled: false }) });
        });

        await showLast(page);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(await blockedInApp(page)).toBeNull();
      });
    });

    test.describe('InApp enable/disable — late replies and pages left mid-request', () => {
      const addUser = (page: Page, alias: string) =>
        page.evaluate(
          (a) => (window as any).PulsateSDK.addUser({ alias: a, guid: a, firstName: 'Test', lastName: 'User' }),
          alias
        );

      const getInapp = (page: Page) =>
        page.evaluate(
          () =>
            new Promise((resolve) =>
              (window as any).PulsateSDK.getInappNotification((m: unknown) => resolve(m ?? null))
            )
        );

      const sessionStartOf = (page: Page, alias: string) =>
        page.waitForResponse(
          (r) => r.url().includes('/api/v1/session/start') && r.request().postDataJSON()?.alias === alias
        );

      test("A's session-start reply after A logs out and B logs in is dropped: B never sees A's in-app", async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        await openLoggedOut(page);
        await page.route('**/api/v1/session/start', async (route) => {
          if (route.request().postDataJSON()?.alias !== ALIAS_A) {
            return route.fallback();
          }
          // A's reply is late: A logs out and B's session starts before it arrives
          const bUpdated = page.waitForRequest('**/api/v1/session/update');
          await page.evaluate((b) => {
            const sdk = (window as any).PulsateSDK;
            sdk.endSession();
            sdk.addUser({ alias: b, guid: b, firstName: 'Test', lastName: 'User' });
          }, ALIAS_B);
          await bUpdated;
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(LARGE) });
        });

        const aReplied = sessionStartOf(page, ALIAS_A);
        await addUser(page, ALIAS_A);
        await aReplied;
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(await getInapp(page)).toBeNull();
        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual([]);
        expect(await blockedInApp(page)).toBeNull();
        expect(await page.evaluate(() => JSON.parse(sessionStorage.getItem('pws') || 'null')?.alias)).toBe(ALIAS_B);
      });

      test("a session-start reply after endSession does not restart the session or show its in-app", async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        await openLoggedOut(page);
        await page.route('**/api/v1/session/start', async (route) => {
          const ended = page.waitForRequest('**/api/v1/session/end');
          await page.evaluate(() => (window as any).PulsateSDK.endSession());
          await ended;
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(LARGE) });
        });

        const aReplied = sessionStartOf(page, ALIAS_A);
        await addUser(page, ALIAS_A);
        await aReplied;
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual([]);
        expect(await page.evaluate(() => sessionStorage.getItem('pws'))).toBeNull();
      });

      test('getInappNotification showing a newer in-app clears the older held-back one', async ({ page }) => {
        test.skip(isNpmClass(), NO_NEW_SESSION_ON_RELOAD);
        const { stats } = await setup(page, [LARGE, LARGE_NEWER]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).toMatchObject({ inApp: { campaign_guid: CAMPAIGN } });
        await openAs(page, ALIAS_A, { showInapp: false });

        expect(await getInapp(page)).not.toBeNull();
        await expect(page.locator('.pws-modal')).toHaveCount(1);
        expect(await blockedInApp(page)).toBeNull();

        await showLast(page);
        await settle(page);
        await expect(page.locator('.pws-modal')).toHaveCount(1);
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
      });

      test('a page left while showLast loads the branding keeps the held-back in-app for the next page', async ({ page }) => {
        const { stats } = await setup(page, [LARGE, NONE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();
        let hold = true;
        // never answered while `hold`: the page is left before the branding arrives
        await page.route('**/api/v1/branding**', (route) => (hold ? undefined : route.fallback()));

        const brandingRequested = page.waitForRequest('**/api/v1/branding**');
        await showLast(page);
        await brandingRequested;
        expect(await blockedInApp(page)).toMatchObject({ alias: ALIAS_A, inApp: { campaign_guid: CAMPAIGN } });

        hold = false;
        await openAs(page, ALIAS_A);
        await showLast(page);

        await expect(page.locator('.pws-modal')).toBeVisible();
        await expect
          .poll(() => keysFor(stats, CAMPAIGN))
          .toEqual(['in_app_delivery', 'in_app_bounce', 'in_app_impression']);
        expect(await blockedInApp(page)).toBeNull();
      });

      test('two showLast calls while the branding loads show the in-app once', async ({ page }) => {
        const { stats } = await setup(page, [LARGE]);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).not.toBeNull();

        await page.evaluate(() => {
          const sdk = (window as any).PulsateSDK;
          sdk.showLastInAppNotification();
          sdk.showLastInAppNotification();
        });
        await expect(page.locator('.pws-modal')).toBeVisible();
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(1);
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce', 'in_app_impression']);
      });

      test('two session starts while disabled: the second reply, with no in-app, does not show the held-back one', async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        await disableFor(page, ALIAS_A);
        let starts = 0;
        await page.route('**/api/v1/session/start', async (route) => {
          starts += 1;
          if (starts > 1) {
            // init run twice (e.g. StrictMode): the second reply comes after the first was handled
            await new Promise((r) => setTimeout(r, 300));
          }
          const body = starts === 1 ? LARGE : NONE;
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        });

        let updates = 0;
        page.on('request', (r) => {
          if (r.url().includes('/api/v1/session/update')) updates += 1;
        });
        await page.evaluate((a) => {
          const sdk = (window as any).PulsateSDK;
          const user = { alias: a, guid: a, firstName: 'Test', lastName: 'User' };
          sdk.addUser(user);
          sdk.addUser(user);
        }, ALIAS_A);
        await expect.poll(() => updates).toBe(2);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(await blockedInApp(page)).toMatchObject({ alias: ALIAS_A, inApp: { campaign_guid: CAMPAIGN } });
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
      });

      test('endSession before the session-start reply: the waiting callbacks still run once, nothing is shown', async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        const feed = fixture('feed-notifications.json');
        await page.route('**/api/v1/notification/feed**', (route) =>
          route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(feed) })
        );
        await openLoggedOut(page);
        await page.route('**/api/v1/session/start', async (route) => {
          const ended = page.waitForRequest('**/api/v1/session/end');
          await page.evaluate(() => {
            const w = window as any;
            w.__counts = [];
            w.__inapps = [];
            w.PulsateSDK.getUnreadCount((r: { unreadCount: number }) => w.__counts.push(r.unreadCount));
            w.PulsateSDK.getInappNotification((m: unknown) => w.__inapps.push(m ?? null));
            w.PulsateSDK.endSession();
          });
          await ended;
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(LARGE) });
        });

        // the user details are still sent, as before
        const updated = page.waitForRequest('**/api/v1/session/update');
        await addUser(page, ALIAS_A);
        await updated;

        await expect.poll(() => page.evaluate(() => (window as any).__counts)).toEqual([feed.total_unread]);
        await settle(page);
        expect(await page.evaluate(() => (window as any).__counts)).toEqual([feed.total_unread]);
        expect(await page.evaluate(() => (window as any).__inapps)).toEqual([null]);
        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual([]);
        expect(await page.evaluate(() => sessionStorage.getItem('pws'))).toBeNull();
      });

      test('endSession before the session-start reply: an event queued by the snippet is still sent for the ended user', async ({ page }) => {
        test.skip(isNpmClass(), 'npm class: no snippet queue, calls run on the instance');
        await setup(page, [NONE]);
        const sent: { alias: string }[] = [];
        await page.route('**/api/v1/notification/inapp_events', (route) => {
          sent.push(route.request().postDataJSON());
          return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        });
        await page.route('**/api/v1/session/start', async (route) => {
          const ended = page.waitForRequest('**/api/v1/session/end');
          await page.evaluate(() => (window as any).PulsateSDK.endSession());
          await ended;
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(LARGE) });
        });
        await queueBeforeLoad(page, (sdk) => sdk.saveEvent(['checkout']));

        const updated = page.waitForRequest('**/api/v1/session/update');
        await page.goto(harness(`?alias=${ALIAS_A}&queue=1`));
        await updated;

        await expect.poll(() => sent.length).toBe(1);
        expect(sent[0]).toMatchObject({ alias: ALIAS_A });
        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(await page.evaluate(() => sessionStorage.getItem('pws'))).toBeNull();
      });

      test('endSession then another sign-in before the first reply: the waiting callbacks run once, for the new user', async ({ page }) => {
        await setup(page, [NONE]);
        const feed = fixture('feed-notifications.json');
        const feedAliases: string[] = [];
        await page.route('**/api/v1/notification/feed**', (route) => {
          feedAliases.push(new URL(route.request().url()).searchParams.get('alias') || '');
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(feed) });
        });
        await openLoggedOut(page);
        await page.route('**/api/v1/session/start', async (route) => {
          if (route.request().postDataJSON()?.alias !== ALIAS_A) {
            return route.fallback();
          }
          const bUpdated = page.waitForRequest('**/api/v1/session/update');
          await page.evaluate((b) => {
            const w = window as any;
            w.__counts = [];
            w.PulsateSDK.getUnreadCount((r: { unreadCount: number }) => w.__counts.push(r.unreadCount));
            w.PulsateSDK.endSession();
            w.PulsateSDK.addUser({ alias: b, guid: b, firstName: 'Test', lastName: 'User' });
          }, ALIAS_B);
          await bUpdated;
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(LARGE) });
        });

        const aReplied = sessionStartOf(page, ALIAS_A);
        await addUser(page, ALIAS_A);
        await aReplied;
        await settle(page);

        expect(await page.evaluate(() => (window as any).__counts)).toEqual([feed.total_unread]);
        expect(feedAliases).toEqual([ALIAS_B]);
        await expect(page.locator('.pws-modal')).toHaveCount(0);
      });

      test("a late reply after A and B both signed out runs only A's waiting callbacks: B's get B's data", async ({ page }) => {
        await setup(page, [NONE]);
        const feedAliases: string[] = [];
        await page.route('**/api/v1/notification/feed**', (route) => {
          const alias = new URL(route.request().url()).searchParams.get('alias') || '';
          feedAliases.push(alias);
          const body = { ...fixture('feed-notifications.json'), total_unread: alias === ALIAS_A ? 1 : 2 };
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
        });
        await openLoggedOut(page);
        // both replies are held until A and B have each signed in and out
        const held: Record<string, () => Promise<void>> = {};
        await page.route('**/api/v1/session/start', async (route) => {
          const alias = route.request().postDataJSON()?.alias;
          await new Promise<void>((resolve) => {
            held[alias] = async () => {
              await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(NONE) });
              resolve();
            };
          });
        });

        await addUser(page, ALIAS_A);
        await expect.poll(() => Boolean(held[ALIAS_A])).toBe(true);
        await page.evaluate((b) => {
          const w = window as any;
          w.__counts = [];
          w.PulsateSDK.endSession();
          w.PulsateSDK.addUser({ alias: b, guid: b, firstName: 'Test', lastName: 'User' });
          w.PulsateSDK.getUnreadCount((r: { unreadCount: number }) => w.__counts.push(r.unreadCount));
          w.PulsateSDK.endSession();
        }, ALIAS_B);
        await expect.poll(() => Boolean(held[ALIAS_B])).toBe(true);

        await held[ALIAS_A]();
        await settle(page);
        expect(await page.evaluate(() => (window as any).__counts)).toEqual([]);

        await held[ALIAS_B]();
        await expect.poll(() => page.evaluate(() => (window as any).__counts)).toEqual([2]);
        expect(feedAliases).toEqual([ALIAS_B]);
      });

      test('showLast while a newer held-back in-app replaces the older one during the branding load shows the newer one', async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        await disableFor(page, ALIAS_A);
        let starts = 0;
        let releaseSecond: () => void = () => {};
        await page.route('**/api/v1/session/start', async (route) => {
          starts += 1;
          if (starts === 1) {
            return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(LARGE) });
          }
          // init run twice: the second reply, with a newer in-app, comes while showLast loads the branding
          await new Promise<void>((r) => (releaseSecond = r));
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(LARGE_NEWER) });
        });
        let brandingCalls = 0;
        let releaseBranding: () => void = () => {};
        await page.route('**/api/v1/branding**', async (route) => {
          brandingCalls += 1;
          if (brandingCalls === 2) {
            // the branding for showLast: held until the newer in-app is held back
            await new Promise<void>((r) => (releaseBranding = r));
          }
          await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
        });

        await page.evaluate((a) => {
          const sdk = (window as any).PulsateSDK;
          const user = { alias: a, guid: a, firstName: 'Test', lastName: 'User' };
          sdk.addUser(user);
          sdk.addUser(user);
        }, ALIAS_A);
        await expect.poll(() => blockedInApp(page)).toMatchObject({ inApp: { campaign_guid: CAMPAIGN } });
        await expect.poll(() => starts).toBe(2);

        await showLast(page);
        await expect.poll(() => brandingCalls).toBeGreaterThanOrEqual(2);
        releaseSecond();
        await expect.poll(() => blockedInApp(page)).toMatchObject({ inApp: { campaign_guid: CAMPAIGN_NEWER } });
        releaseBranding();

        await expect(page.locator('.pws-modal')).toBeVisible();
        await settle(page);
        await expect(page.locator('.pws-modal')).toHaveCount(1);
        expect(keysFor(stats, CAMPAIGN_NEWER)).toEqual(['in_app_delivery', 'in_app_bounce', 'in_app_impression']);
        expect(keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(await blockedInApp(page)).toBeNull();
      });
    });

    test.describe('InApp enable/disable: In-app returned by saveEvent', () => {
      const mockEvent = (page: Page, body: object) =>
        page.route('**/api/v1/notification/inapp_events', (route) =>
          route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
        );

      const saveEvent = async (page: Page) => {
        const responded = page.waitForResponse('**/api/v1/notification/inapp_events');
        await page.evaluate(() => (window as any).PulsateSDK.saveEvent(['viewed_transfers']));
        await responded;
      };

      test('enabled: the in-app shows and sends delivery + impression', async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        await mockEvent(page, LARGE.in_app_notification);
        await openAs(page, ALIAS_A);

        await saveEvent(page);

        await expect(page.locator('.pws-modal')).toBeVisible();
        await expect.poll(() => keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_impression']);
        expect(await blockedInApp(page)).toBeNull();
      });

      test('disabled: the in-app is blocked, counted as delivered + bounced, and showLast shows it', async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        await mockEvent(page, LARGE.in_app_notification);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);

        await saveEvent(page);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        await expect.poll(() => keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(await blockedInApp(page)).toMatchObject({ alias: ALIAS_A, inApp: { campaign_guid: CAMPAIGN } });

        await showLast(page);

        await expect(page.locator('.pws-modal')).toBeVisible();
        await expect
          .poll(() => keysFor(stats, CAMPAIGN))
          .toEqual(['in_app_delivery', 'in_app_bounce', 'in_app_impression']);
      });

      test('disabled, event response before the session start: the in-app stays blocked', async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        await mockEvent(page, LARGE.in_app_notification);
        await disableFor(page, ALIAS_A);
        await openAs(page, ALIAS_A);
        await endSession(page);
        let releaseStart = () => {};
        const startReleased = new Promise<void>((resolve) => (releaseStart = resolve));
        await page.route('**/api/v1/session/start', async (route) => {
          await startReleased;
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(NONE) });
        });

        const started = page.waitForResponse('**/api/v1/session/start');
        const responded = page.waitForResponse('**/api/v1/notification/inapp_events');
        await page.evaluate((alias) => {
          (window as any).PulsateSDK.addUser({ alias, guid: alias });
          (window as any).PulsateSDK.saveEvent(['viewed_transfers']);
        }, ALIAS_A);
        await responded;
        releaseStart();
        await started;
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        await expect.poll(() => keysFor(stats, CAMPAIGN)).toEqual(['in_app_delivery', 'in_app_bounce']);
        expect(await blockedInApp(page)).toMatchObject({ alias: ALIAS_A, inApp: { campaign_guid: CAMPAIGN } });
      });

      test('showInapp: false passed to addUser, reload without it: the in-app waits for getInappNotification', async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        await mockEvent(page, LARGE.in_app_notification);
        await openAs(page, ALIAS_A, { showInapp: false });

        await openLoggedOut(page);
        await page.waitForFunction(
          (npm) => npm || (window as any).PulsateSDK.saveEvent.name.startsWith('bound'),
          isNpmClass()
        );
        await saveEvent(page);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual([]);
        expect(await blockedInApp(page)).toBeNull();

        await page.evaluate(() => (window as any).PulsateSDK.getInappNotification(() => {}));

        await expect(page.locator('.pws-modal')).toBeVisible();
      });

      test('endSession while the event is sent: the in-app is neither shown nor counted', async ({ page }) => {
        const { stats } = await setup(page, [NONE]);
        await page.route('**/api/v1/notification/inapp_events', async (route) => {
          await page.evaluate(() => (window as any).PulsateSDK.endSession());
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(LARGE.in_app_notification),
          });
        });
        await openAs(page, ALIAS_A);

        await saveEvent(page);
        await settle(page);

        await expect(page.locator('.pws-modal')).toHaveCount(0);
        expect(keysFor(stats, CAMPAIGN)).toEqual([]);
      });
    });
  });
}
