import { test, expect, type Locator, type Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { mockCommonRoutes } from './helpers/mock-routes.js';

/**
 * Text sent by an outside caller through the Messages API arrives with `plain: true` in the
 * part's first attrs entry and must show exactly as sent, never as HTML.
 * Behaviour only: asserts on the DOM and computed styles, no screenshots.
 * Every test runs against the UMD bundle and the npm package's class, JS and stylesheet.
 */

// The surfaces are independent, and one worker per file would run them all in a row.
test.describe.configure({ mode: 'parallel' });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const fixture = (name: string) =>
  JSON.parse(fs.readFileSync(path.resolve(__dirname, `../fixtures/${name}`), 'utf-8'));

// Clean URLs: `serve` redirects `*.html` to them and drops the query string on the way.
const HARNESSES = [
  { build: 'UMD bundle', harness: '/test/visual/inapp-enable-disable' },
  { build: 'npm PulsateSDK class', harness: '/test/visual/inapp-enable-disable-npm' },
];
const ALIAS = 'user-a';

type SDK = { showFeed(containerId: string): void; showLastInAppNotification(): void };
type SDKWindow = Window & { PulsateSDK: SDK };

type PartType = 'headline' | 'text' | 'heading';
type Attrs = { text: string; plain?: boolean };
type Part = { type: string; attrs: Attrs[] };

function setParts(parts: Part[], type: PartType, attrs: Attrs) {
  const matching = parts.filter((part) => part.type === type);
  if (matching.length === 0) throw new Error(`the fixture has no ${type} part`);
  matching.forEach((part) => (part.attrs = [attrs]));
}

async function openFeed(page: Page, harness: string, feed: object) {
  await mockCommonRoutes(page);
  await page.route('**/api/v1/notification/feed**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(feed) })
  );
  await page.goto(`${harness}?alias=${ALIAS}&showInapp=0`);
  await page.evaluate(() => {
    const container = document.createElement('div');
    container.id = 'feed-container';
    document.body.append(container);
    (window as unknown as SDKWindow).PulsateSDK.showFeed(container.id);
  });
  await page.waitForSelector('.pws-feedpost', { state: 'visible' });
}

const selectorOf = (type: PartType) => `.pws-${type}`;

type Surface = {
  name: string;
  types: PartType[];
  show: (page: Page, harness: string, type: PartType, attrs: Attrs) => Promise<Locator>;
};

const SURFACES: Surface[] = [
  {
    name: 'card front',
    types: ['headline', 'text'],
    show: async (page, harness, type, attrs) => {
      const feed = fixture('feed-text-only.json');
      setParts(feed.inbox_items[0].front, type, attrs);
      await openFeed(page, harness, feed);
      return page.locator(`.pws-feedpost ${selectorOf(type)}`);
    },
  },
  {
    name: 'card back',
    types: ['headline', 'text', 'heading'],
    show: async (page, harness, type, attrs) => {
      const feed = fixture('feed-text-only.json');
      const back = feed.inbox_items[0].back;
      if (type === 'headline') {
        back.push({ type, active: true, position: 0, attrs: [{ text: '' }] });
      }
      setParts(back, type, attrs);
      await openFeed(page, harness, feed);
      await page.locator('.pws-event[data-destination="card_back"]').click();
      const suffix = type === 'heading' ? '' : '-back';
      return page.locator(`.pws-feedpost-back ${selectorOf(type)}${suffix}`);
    },
  },
  {
    name: 'large in-app',
    types: ['headline', 'text'],
    show: async (page, harness, type, attrs) => {
      const session = fixture('inapp-large-notification.json');
      setParts(session.in_app_notification.front, type, attrs);
      await mockCommonRoutes(page, session);
      await page.goto(`${harness}?alias=${ALIAS}`);
      await page.waitForSelector('.pws-modal', { state: 'visible' });
      return page.locator(`.pws-modal ${selectorOf(type)}`);
    },
  },
];

const LITERAL: Record<string, string> = {
  'plain words': 'Your new card is on its way',
  'an empty string': '',
  'a script tag': 'Hi <script>alert(1)</script> there',
  'an img with onerror': 'Hi <img src=x onerror="alert(1)"> there',
  'an svg with onload': '<svg onload="alert(1)"></svg>',
  'tags that close the surrounding markup': '</div></div><h1 class="pws-injected">x</h1>',
  'formatting tags': '<b>bold</b> and <ul><li>item</li></ul>',
  'special characters': `He said "hi" & it's {{ first_name }} \\ $& \${x} 5 < 6 > 4 é 日本 🎉`,
  'text that looks like entities': '&amp; &lt;b&gt; &#39; &nbsp; &copy',
  'spaces and tabs': '  two  spaces\tand a tab  ',
};

const whiteSpaceOf = (el: Locator) => el.evaluate((node) => getComputedStyle(node).whiteSpace);

/** The top of each rendered line, so a break that collapses to a space is seen. */
const lineCount = (el: Locator) =>
  el.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size;
  });

for (const { build, harness } of HARNESSES) {
  test.describe(build, () => {
    for (const { name, types, show } of SURFACES) {
      for (const type of types) {
        test.describe(`${name} ${type}`, () => {
          for (const [what, text] of Object.entries(LITERAL)) {
            test(`marked plain: ${what} shows exactly as sent`, async ({ page }) => {
              const el = await show(page, harness, type, { text, plain: true });

              await expect(el).toHaveCount(1);
              expect(await el.evaluate((node) => node.textContent)).toBe(text);
              await expect(el.locator('*')).toHaveCount(0);
              await expect(page.locator('.pws-injected')).toHaveCount(0);
            });
          }

          test('marked plain: every kind of line break is kept, next to tags too', async ({ page }) => {
            const el = await show(page, harness, type, { text: '<b>a</b>\nb\r\nc\rd', plain: true });

            expect(await el.evaluate((node) => node.textContent)).toBe('<b>a</b>\nb\nc\nd');
            expect(await whiteSpaceOf(el)).toBe('pre-wrap');
            expect(await lineCount(el)).toBe(4);
          });

          test('not marked: author HTML still renders as HTML', async ({ page }) => {
            const el = await show(page, harness, type, { text: '<b>bold</b> &amp; <i>italic</i>' });

            await expect(el.locator('b')).toHaveText('bold');
            await expect(el.locator('i')).toHaveText('italic');
            expect(await el.evaluate((node) => node.textContent)).toBe('bold & italic');
            expect(await whiteSpaceOf(el)).toBe('normal');
          });
        });
      }
    }

    test('a marked part does not change the unmarked part next to it', async ({ page }) => {
      const feed = fixture('feed-text-only.json');
      setParts(feed.inbox_items[0].front, 'headline', { text: '<b>as sent</b>', plain: true });
      setParts(feed.inbox_items[0].front, 'text', { text: '<ul><li>alpha</li></ul>' });
      await openFeed(page, harness, feed);

      await expect(page.locator('.pws-headline')).toHaveText('<b>as sent</b>');
      await expect(page.locator('.pws-text ul > li')).toHaveText('alpha');
    });

    test('an in-app held back while in-apps are disabled is still plain when shown later', async ({
      page,
    }) => {
      const text = '<img src=x onerror="alert(1)">\nline 2';
      const session = fixture('inapp-large-notification.json');
      setParts(session.in_app_notification.front, 'headline', { text, plain: true });
      setParts(session.in_app_notification.front, 'text', { text, plain: true });
      await mockCommonRoutes(page, session);
      await page.addInitScript(
        (alias) => localStorage.setItem('pws_inapp_enabled', JSON.stringify({ [alias]: false })),
        ALIAS
      );

      await page.goto(`${harness}?alias=${ALIAS}`);
      await page.waitForFunction(() => sessionStorage.getItem('pws_blocked_inapp') !== null);
      await page.evaluate(() =>
        (window as unknown as SDKWindow).PulsateSDK.showLastInAppNotification()
      );
      await page.waitForSelector('.pws-modal', { state: 'visible' });

      for (const type of ['headline', 'text'] as const) {
        const el = page.locator(`.pws-modal ${selectorOf(type)}`);
        expect(await el.evaluate((node) => node.textContent)).toBe(text);
        await expect(el.locator('*')).toHaveCount(0);
      }
    });
  });
}
