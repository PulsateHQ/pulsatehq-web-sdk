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

async function openHarness(page: Page, harness = '/test/visual/inapp-large.html') {
  await page.goto(harness);
  await page.waitForFunction(() => sessionStorage.getItem('pws') !== null);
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
