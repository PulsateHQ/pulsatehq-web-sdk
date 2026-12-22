import { test, expect, type Page, type Request } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { mockCommonRoutes } from './helpers/mock-routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const readFixture = (name: string) =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, `../fixtures/${name}`), 'utf-8'));

const eventResponse = readFixture('inapp-large-notification.json').in_app_notification;
const smallEventResponse = readFixture('inapp-small-notification.json').in_app_notification;
const sessionInappResponse = readFixture('inapp-large-text-only.json');
const feedResponse = readFixture('feed-notifications.json');

async function mockEventRoute(page: Page, status: number, body: object) {
  const requests: Request[] = [];
  await page.route('**/api/v1/notification/inapp_events', (route) => {
    requests.push(route.request());
    return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return requests;
}

function recordStatistics(page: Page) {
  const keys: { campaignGuid: string; key: string }[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/api/v1/statistics')) {
      keys.push(request.postDataJSON());
    }
  });
  return keys;
}

async function holdRoute(page: Page, url: string, body: object) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(url, async (route) => {
    await released;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  return release;
}

async function mockSessionEnd(page: Page) {
  await page.route('**/api/v1/session/end', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({}) })
  );
}

async function mockFeed(page: Page, body: object = feedResponse) {
  await page.route('**/api/v1/notification/feed**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  );
}

const member = { alias: 'visual-test-user', guid: 'visual-test-user' };
const nextMember = { alias: 'next-test-user', guid: 'next-test-user' };

async function signInNextMember(page: Page, options?: { showInapp: boolean }) {
  const started = page.waitForResponse('**/api/v1/session/start');
  await page.evaluate(
    ([user, opts]) => {
      window.PulsateSDK.endSession();
      window.PulsateSDK.addUser(user, opts);
    },
    [nextMember, options] as const
  );
  await started;
  await page.waitForFunction((alias) => sessionStorage.getItem('pws')?.includes(alias), nextMember.alias);
}

async function openHarness(page: Page, harness = '/test/visual/inapp-large.html') {
  await page.goto(harness);
  await page.waitForFunction(() => sessionStorage.getItem('pws') !== null);
}

async function resume(page: Page, query = '') {
  await page.goto(`/test/visual/inapp-resume${query}`);
  await page.waitForFunction(() => window.PulsateSDK.saveEvent.name.startsWith('bound'));
}

async function saveEvent(page: Page) {
  const responded = page.waitForResponse('**/api/v1/notification/inapp_events');
  await page.evaluate(() => window.PulsateSDK.saveEvent(['viewed_transfers']));
  await responded;
}

test.describe('InApp triggered by saveEvent', () => {
  test('shows the large in-app returned by the event and records delivery and impression', async ({ page }) => {
    await mockCommonRoutes(page);
    const eventRequests = await mockEventRoute(page, 200, eventResponse);
    const statistics = recordStatistics(page);
    await openHarness(page);

    await saveEvent(page);

    await expect(page.locator('.pws-modal')).toBeVisible();
    await expect(page.locator('.pws-modal')).toContainText('Welcome to Pulsate');
    expect(eventRequests[0].postDataJSON().in_app_events[0].name).toBe('viewed_transfers');
    await expect
      .poll(() => statistics.filter((s) => s.campaignGuid === eventResponse.campaign_guid).map((s) => s.key).sort())
      .toEqual(['in_app_delivery', 'in_app_impression']);
  });

  test('shows nothing when the event returns no in-app', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 200, {});
    await openHarness(page);

    await saveEvent(page);

    await page.waitForTimeout(300);
    await expect(page.locator('.pws-modal')).toHaveCount(0);
  });

  test('does not show a small in-app, as at session start', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 200, smallEventResponse);
    await openHarness(page);

    await saveEvent(page);

    await page.waitForTimeout(300);
    await expect(page.locator('.pws-modal')).toHaveCount(0);
    await expect(page.locator('.pws-small')).toHaveCount(0);
  });

  test('applies the branding feed URL, as at session start', async ({ page }) => {
    await mockCommonRoutes(page);
    await page.route('**/api/v1/branding**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ enabled: true, feed_web_url: 'https://bank.example/feed' }),
      })
    );
    const feedButtonEventResponse = structuredClone(eventResponse);
    const callToAction = feedButtonEventResponse.front.find((part: any) => part.type === 'call_to_action');
    callToAction.attrs[0] = { ...callToAction.attrs[0], destination_type: 'openfeed', destination_url: 'pulsate://feed' };
    await mockEventRoute(page, 200, feedButtonEventResponse);
    await openHarness(page);

    await saveEvent(page);

    const primary = page.locator('.pws-modal .pws-cta-item').first();
    await expect(primary).toBeVisible();
    await expect(primary).toHaveAttribute('href', 'https://bank.example/feed');
  });

  test('passes a failed request to the error handler and shows nothing', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 500, { error: 'Internal server error' });
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    await openHarness(page);
    await page.evaluate(() => {
      (window as any).handledErrors = [];
      window.PulsateSDK.setErrorHandler((error: any) => (window as any).handledErrors.push(error.status));
    });

    await saveEvent(page);

    await expect.poll(() => page.evaluate(() => (window as any).handledErrors)).toEqual([500]);
    await expect(page.locator('.pws-modal')).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  });

  test('shows the in-app for an event queued before the SDK loaded', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 200, eventResponse);

    await page.goto('/test/visual/inapp-event.html');

    await expect(page.locator('.pws-modal')).toBeVisible();
    await expect(page.locator('.pws-modal')).toContainText('Welcome to Pulsate');
  });

  test('closes the in-app the member dismissed when the session in-app is still open', async ({ page }) => {
    await mockCommonRoutes(page, sessionInappResponse);
    await mockEventRoute(page, 200, eventResponse);
    await openHarness(page);
    await expect(page.locator('.pws-modal')).toHaveCount(1);

    await saveEvent(page);
    await expect(page.locator('.pws-modal')).toHaveCount(2);

    await page.locator('.pws-modal').last().locator('.pws-close').click();

    await expect(page.locator('.pws-modal')).toHaveCount(1);
    await expect(page.locator('.pws-modal')).toContainText('Important Announcement');
    await expect(page.locator('.pws-backdrop')).toHaveCount(1);

    await page.locator('.pws-modal .pws-close').click();

    await expect(page.locator('.pws-modal')).toHaveCount(0);
    await expect(page.locator('.pws-backdrop')).toHaveCount(0);
  });

  test('waits for getInappNotification when automatic display is off', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 200, eventResponse);
    await page.route('**/api/v1/notification/feed**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(feedResponse) })
    );
    await openHarness(page, '/test/visual/feed.html');

    await saveEvent(page);

    await page.waitForTimeout(300);
    await expect(page.locator('.pws-modal')).toHaveCount(0);

    await page.evaluate(() => window.PulsateSDK.getInappNotification(() => {}));

    await expect(page.locator('.pws-modal')).toBeVisible();
    await expect(page.locator('.pws-modal')).toContainText('Welcome to Pulsate');
  });
});

test.describe('InApp triggered by a feed button event', () => {
  test('shows the large in-app returned by the event', async ({ page }) => {
    await mockCommonRoutes(page);
    const feedWithEvent = structuredClone(feedResponse);
    const viewDetails = feedWithEvent.inbox_items[0].front.find((part: any) => part.type === 'call_to_action').attrs[0];
    viewDetails.in_app_events = [{ value: 'viewed_transfers' }];
    await page.route('**/api/v1/notification/feed**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(feedWithEvent) })
    );
    const eventRequests = await mockEventRoute(page, 200, eventResponse);
    await openHarness(page);
    await page.evaluate(() => window.PulsateSDK.showFeed());

    const responded = page.waitForResponse('**/api/v1/notification/inapp_events');
    await page.locator('.pws-event[data-events="viewed_transfers"]').click();
    await responded;

    expect(eventRequests).toHaveLength(1);
    await expect(page.locator('.pws-modal')).toBeVisible();
    await expect(page.locator('.pws-modal')).toContainText('Welcome to Pulsate');
  });
});

test.describe('InApp triggered by saveEvent, across the member session', () => {
  test('shows the in-app once when the event response arrives before the session start', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockSessionEnd(page);
    await mockEventRoute(page, 200, eventResponse);
    await openHarness(page);
    await page.evaluate(() => window.PulsateSDK.endSession());
    const releaseStart = await holdRoute(page, '**/api/v1/session/start', {});

    const started = page.waitForResponse('**/api/v1/session/start');
    const responded = page.waitForResponse('**/api/v1/notification/inapp_events');
    await page.evaluate((user) => {
      window.PulsateSDK.addUser(user);
      window.PulsateSDK.saveEvent(['viewed_transfers']);
    }, member);
    await responded;
    await expect(page.locator('.pws-modal')).toHaveCount(1);

    releaseStart();
    await started;
    await page.waitForTimeout(300);

    await expect(page.locator('.pws-modal')).toHaveCount(1);
  });

  test('keeps showInapp: false when the session resumes on the next page', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 200, eventResponse);
    await mockFeed(page);
    await openHarness(page);
    const sessionStarts: Request[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/api/v1/session/start')) sessionStarts.push(request);
    });

    await resume(page, '?showInapp=0');
    await saveEvent(page);
    await page.waitForTimeout(300);

    expect(sessionStarts).toHaveLength(0);
    await expect(page.locator('.pws-modal')).toHaveCount(0);

    await page.evaluate(() => window.PulsateSDK.getInappNotification(() => {}));

    await expect(page.locator('.pws-modal')).toBeVisible();
  });

  test('keeps showInapp: false passed to addUser when the session resumes without a setting', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 200, eventResponse);
    await mockFeed(page);
    await openHarness(page, '/test/visual/feed.html');

    await resume(page);
    await saveEvent(page);
    await page.waitForTimeout(300);

    await expect(page.locator('.pws-modal')).toHaveCount(0);

    await page.evaluate(() => window.PulsateSDK.getInappNotification(() => {}));

    await expect(page.locator('.pws-modal')).toBeVisible();
  });

  test('lets showInapp passed on the resumed page replace the one kept from addUser', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 200, eventResponse);
    await mockFeed(page);
    await openHarness(page, '/test/visual/feed.html');

    await resume(page, '?showInapp=1');
    await saveEvent(page);

    await expect(page.locator('.pws-modal')).toBeVisible();
  });

  test('lets a later addUser without showInapp: false show event in-apps after a reload', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 200, eventResponse);
    await mockFeed(page);
    await openHarness(page, '/test/visual/feed.html');
    await page.evaluate((user) => window.PulsateSDK.addUser(user), member);

    await resume(page);
    await saveEvent(page);

    await expect(page.locator('.pws-modal')).toBeVisible();
  });

  test('keeps showInapp: false passed to addUser on an active session', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 200, eventResponse);
    await openHarness(page);

    await page.evaluate((user) => window.PulsateSDK.addUser(user, { showInapp: false }), member);
    await saveEvent(page);
    await page.waitForTimeout(300);

    await expect(page.locator('.pws-modal')).toHaveCount(0);
  });

  test('keeps the session in-app for getInappNotification when the event returns a small one', async ({ page }) => {
    await mockCommonRoutes(page, sessionInappResponse);
    await mockEventRoute(page, 200, smallEventResponse);
    await mockFeed(page);
    await openHarness(page, '/test/visual/feed.html');

    await saveEvent(page);
    await page.waitForTimeout(300);
    await page.evaluate(() => window.PulsateSDK.getInappNotification(() => {}));

    await expect(page.locator('.pws-modal')).toBeVisible();
    await expect(page.locator('.pws-modal')).toContainText('Important Announcement');
  });

  test('drops the in-app when the member signs out before the event response arrives', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockSessionEnd(page);
    const releaseEvent = await holdRoute(page, '**/api/v1/notification/inapp_events', eventResponse);
    const statistics = recordStatistics(page);
    await openHarness(page);

    const responded = page.waitForResponse('**/api/v1/notification/inapp_events');
    await page.evaluate(() => window.PulsateSDK.saveEvent(['viewed_transfers']));
    await page.evaluate(() => window.PulsateSDK.endSession());
    releaseEvent();
    await responded;
    await page.waitForTimeout(300);

    await expect(page.locator('.pws-modal')).toHaveCount(0);
    expect(statistics).toEqual([]);
  });

  test('does not show the in-app returned by an event sent after the member signed out', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockSessionEnd(page);
    await mockEventRoute(page, 200, eventResponse);
    const statistics = recordStatistics(page);
    await openHarness(page);
    await page.evaluate(() => window.PulsateSDK.endSession());

    await saveEvent(page);
    await page.waitForTimeout(300);

    await expect(page.locator('.pws-modal')).toHaveCount(0);
    expect(statistics).toEqual([]);
  });

  test('does not show the in-app to the next member who signs in before the event response arrives', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockSessionEnd(page);
    const releaseEvent = await holdRoute(page, '**/api/v1/notification/inapp_events', eventResponse);
    const statistics = recordStatistics(page);
    await openHarness(page);

    const responded = page.waitForResponse('**/api/v1/notification/inapp_events');
    await page.evaluate(() => window.PulsateSDK.saveEvent(['viewed_transfers']));
    await signInNextMember(page);
    releaseEvent();
    await responded;
    await page.waitForTimeout(300);

    await expect(page.locator('.pws-modal')).toHaveCount(0);
    expect(statistics).toEqual([]);
  });

  test('shows the next member only their own in-app when they sign in while branding loads', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockSessionEnd(page);
    await mockEventRoute(page, 200, eventResponse);
    const releaseBranding = await holdRoute(page, '**/api/v1/branding**', { enabled: false });
    const statistics = recordStatistics(page);
    await openHarness(page);
    await page.route('**/api/v1/session/start', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(sessionInappResponse) })
    );

    const brandingRequested = page.waitForRequest('**/api/v1/branding**');
    await saveEvent(page);
    await brandingRequested;
    await signInNextMember(page);
    const branded = page.waitForResponse('**/api/v1/branding**');
    releaseBranding();
    await branded;
    await page.waitForTimeout(300);

    await expect(page.locator('.pws-modal')).toHaveCount(1);
    await expect(page.locator('.pws-modal')).toContainText('Important Announcement');
    expect(statistics.filter((s) => s.campaignGuid === eventResponse.campaign_guid)).toEqual([]);
  });

  test('does not keep the in-app for getInappNotification after the member signs out', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockSessionEnd(page);
    await mockEventRoute(page, 200, eventResponse);
    await mockFeed(page);
    await openHarness(page, '/test/visual/feed.html');
    await saveEvent(page);

    const started = page.waitForResponse('**/api/v1/session/start');
    await page.evaluate((user) => {
      window.PulsateSDK.endSession();
      window.PulsateSDK.addUser(user, { showInapp: false });
    }, member);
    await started;
    await page.waitForFunction(() => sessionStorage.getItem('pws') !== null);
    await page.evaluate(() => window.PulsateSDK.getInappNotification(() => {}));
    await page.waitForTimeout(300);

    await expect(page.locator('.pws-modal')).toHaveCount(0);
  });

  test('drops the in-app of the previous member when another member is added without signing out', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockEventRoute(page, 200, eventResponse);
    await mockFeed(page);
    await openHarness(page, '/test/visual/feed.html');
    await saveEvent(page);

    await page.evaluate((user) => window.PulsateSDK.addUser(user, { showInapp: false }), nextMember);
    await page.evaluate(() => window.PulsateSDK.getInappNotification(() => {}));
    await page.waitForTimeout(300);

    await expect(page.locator('.pws-modal')).toHaveCount(0);
  });

  test('does not show the in-app from the previous member\'s feed to the next member', async ({ page }) => {
    await mockCommonRoutes(page);
    const feedWithEvent = structuredClone(feedResponse);
    const viewDetails = feedWithEvent.inbox_items[0].front.find((part: any) => part.type === 'call_to_action').attrs[0];
    viewDetails.in_app_events = [{ value: 'viewed_transfers' }];
    await mockFeed(page, feedWithEvent);
    const eventRequests = await mockEventRoute(page, 200, eventResponse);
    await openHarness(page);
    await page.evaluate(() => window.PulsateSDK.showFeed());

    await page.evaluate((user) => window.PulsateSDK.addUser(user), nextMember);
    const responded = page.waitForResponse('**/api/v1/notification/inapp_events');
    await page.locator('.pws-event[data-events="viewed_transfers"]').click();
    await responded;
    await page.waitForTimeout(300);

    expect(eventRequests[0].postDataJSON().alias).toBe(member.alias);
    await expect(page.locator('.pws-modal')).toHaveCount(0);
  });

  test('shows the in-app from a feed button after the same member signs out and back in', async ({ page }) => {
    await mockCommonRoutes(page);
    await mockSessionEnd(page);
    const feedWithEvent = structuredClone(feedResponse);
    const viewDetails = feedWithEvent.inbox_items[0].front.find((part: any) => part.type === 'call_to_action').attrs[0];
    viewDetails.in_app_events = [{ value: 'viewed_transfers' }];
    await mockFeed(page, feedWithEvent);
    const eventRequests = await mockEventRoute(page, 200, eventResponse);
    await openHarness(page);
    await page.evaluate(() => window.PulsateSDK.showFeed());

    const started = page.waitForResponse('**/api/v1/session/start');
    await page.evaluate((user) => {
      window.PulsateSDK.endSession();
      window.PulsateSDK.addUser(user);
    }, member);
    await started;
    await page.waitForFunction(() => sessionStorage.getItem('pws') !== null);
    const responded = page.waitForResponse('**/api/v1/notification/inapp_events');
    await page.locator('.pws-event[data-events="viewed_transfers"]').click();
    await responded;

    expect(eventRequests).toHaveLength(1);
    await expect(page.locator('.pws-modal')).toHaveCount(1);
    await expect(page.locator('.pws-modal')).toContainText('Welcome to Pulsate');
  });
});
