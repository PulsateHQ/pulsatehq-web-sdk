# @pulsatehq/web-sdk

In-app notifications, message feed and event tracking for websites.

## Install

```bash
npm install @pulsatehq/web-sdk
```

## Usage

```js
import Pulsate from "@pulsatehq/web-sdk";
import "@pulsatehq/web-sdk/styles.css";

const pulsate = new Pulsate({ key: "your-web-sdk-key" });

pulsate.addUser({
  alias: "5ae07b2a4753364695030000",
  guid: "5ae07b2a4753364695030000",
  firstName: "John",
  lastName: "Doe",
  email: "john@example.com",
});
```

The stylesheet is a separate import and is **required**. Without it the feed and
in-app notifications render unstyled, with no error.

Get a key from **App settings → Web SDK Credentials**.

## Constructor

```ts
new Pulsate({ key, apiUrl?, showInapp? })
```

| Option | Type | Default | |
| --- | --- | --- | --- |
| `key` | `string` | — | Web SDK key. Required. |
| `apiUrl` | `string` | production | Middleware base URL. Set it if you target a staging environment. |
| `showInapp` | `boolean` | `true` | Show in-app notifications by itself: at session start and when `saveEvent` or a feed button returns one. If omitted, a resumed session keeps the value of its last `addUser`. |

The constructor touches `document` and `sessionStorage`, so in a server-rendered
application it must run on the client only:

```jsx
useEffect(() => {
  const pulsate = new Pulsate({ key: "your-web-sdk-key" });
  pulsate.addUser(user);
  return () => pulsate.endSession();
}, []);
```

## Methods

### `addUser(user, options?)`

Starts a session for a user. `alias` and `guid` are required; `firstName`,
`lastName`, `email`, `phone`, `age` and `gender` are optional. Pass
`{ showInapp: false }` if you render in-apps yourself with `getInappNotification`.
The SDK then shows none by itself, at session start or from `saveEvent` and feed
buttons. The setting is kept for the session in this tab, also after a reload,
until the next `addUser` or a `showInapp` passed to the constructor.

`init(user, options?)` is an alias of `addUser`.

### `showFeed(containerId?)`

Renders the message feed. With `containerId`, the feed is appended to the
element with that id; if no such element exists, or the argument is omitted, it
is appended to `document.body`.

```js
pulsate.showFeed("pulsate-feed");
```

### `getUnreadCount(callback)`

```js
pulsate.getUnreadCount(({ unreadCount }) => {
  console.log(unreadCount);
});
```

Calls back with the current number of unread feed posts. It never marks posts as
read, so it is safe to call for a badge. The server is asked at most once every
30 seconds: calls in between get the last count at once, so you can poll it.
Opening the feed, deleting a post or changing the user makes the next call ask again.

After a click on a post, the count can take about a minute to go down.

### `getInappNotification(callback)`

Hands you the notification markup instead of rendering it, so you can place it
yourself. The callback receives `null` when there is nothing to show.

```js
pulsate.getInappNotification((markup) => {
  if (!markup) return;
  document.body.appendChild(markup);
});
```

### `saveEvent(events)`

Records in-app events against the current user. Called with an empty or missing
array it does nothing.

```js
pulsate.saveEvent(["in_app_impression"]);
```

### `setErrorHandler(handler)`

Replaces the default error handler. Network and API failures are reported here
rather than thrown, so nothing in the SDK breaks the host page.

```js
pulsate.setErrorHandler((error) => {
  console.error(error.message, error.status);
});
```

Errors carry a `message` and an optional `status` holding the HTTP status code
when the failure came from the API. The default handler logs both to the
console.

### `endSession()`

Ends the current session.

### `setInAppNotificationEnabled(enabled)`

Enables or disables in-app notifications for the current user, for example to hold
them back during a payment flow or until the user has signed in. While disabled, an
in-app that arrives is not shown: it is reported as delivered and bounced, and kept so
it can be shown later. Passing `true` shows that held-back in-app.

```js
pulsate.setInAppNotificationEnabled(false); // hold in-apps back
// ...
pulsate.setInAppNotificationEnabled(true); // allow them again, and show the held-back one
```

### `isInAppNotificationEnabled(callback)`

Calls `callback` with the current user's setting, `true` by default.

```js
pulsate.isInAppNotificationEnabled((enabled) => console.log(enabled));
```

### `showLastInAppNotification()`

Shows the in-app held back while in-app notifications were disabled, even if they still
are. It reports an impression, which removes the bounce from the campaign stats (for
in-apps sent by a journey, the bounce stays). Does nothing if no in-app was held back.

## Controlling in-app notifications

- **Per user, kept across sessions.** The setting is saved in the browser for the current
  user (`alias`). It survives page loads, new tabs and browser restarts, and `endSession()`
  does not reset it. Another user on the same browser has their own setting.
- **Before `addUser`.** A call made before any user is added (for example on a login page)
  applies to the user who is added next, also on a later page. A session that was not
  ended is resumed on the next page, and its user still counts as the current one: call
  `endSession()` at logout, so that a call on the login page waits for the next user.
- **The held-back in-app** is kept for the current browser tab: it survives a reload but
  not a new tab. Only the latest one is kept, it is never shown to a different user, it
  is shown at most once, and `endSession()` discards it.
- Only in-apps the SDK shows by itself are affected: large ones, at session start or
  returned by `saveEvent` and feed buttons (the Web SDK does not show small ones). With
  `{ showInapp: false }` nothing is held back, and
  `getInappNotification` ignores the setting: it returns the in-app as it always has.
- The setting lives in `localStorage` (`pws_inapp_enabled`) and the held-back in-app in
  `sessionStorage` (`pws_blocked_inapp`). Only users who turned in-apps off are listed in
  `pws_inapp_enabled`: `setInAppNotificationEnabled(true)` removes the user's entry. If the browser refuses to save the setting, it
  only lasts for the current page; if it refuses to save the held-back in-app, that
  in-app cannot be shown later.

## Ordering

`addUser` sets the user synchronously and then starts the session in the
background. What that means per method:

| | requires | if called too early |
| --- | --- | --- |
| `showFeed`, `saveEvent` | a user to be set — so, `addUser` to have been *called* | **nothing happens, silently** |
| `getUnreadCount`, `getInappNotification`, `showLastInAppNotification` | the session to be *active* | queued, then replayed automatically |
| `setInAppNotificationEnabled`, `isInAppNotificationEnabled` | nothing | before `addUser` they apply to the user added next |

In practice: call `addUser` first and everything else works on the next line.

```js
pulsate.addUser(user);
pulsate.showFeed("pulsate-feed"); // fine — addUser set the user synchronously
```

Calling `showFeed` or `saveEvent` *before* `addUser` is the one case to avoid:
they return without doing anything and without reporting an error.

## TypeScript

Types ship with the package; nothing to install. `User`, `PulsateOptions`,
`GUID`, `UserActionKey` and the notification types are exported from the
package root.

```ts
import Pulsate, { type User, type PulsateOptions } from "@pulsatehq/web-sdk";
```

The package is ESM only. The declarations resolve under `node16`, `nodenext`,
`bundler` and legacy `node10` module resolution.

## Development

```
npm install
npm run dev
```

Opens the demo pages in `demo/` (Home and Feed), which load the SDK straight from `src/` with hot reload. Replace `<YOUR-WEB-SDK-KEY-HERE>` in the demo HTML with a real key before testing.

## Releasing

Releases are fully automated:

1. Commit to `main` using [Conventional Commits](https://www.conventionalcommits.org/) (`feat: ...`, `fix: ...`, `feat!: ...` for breaking changes).
2. [release-please](https://github.com/googleapis/release-please) opens/updates a "chore(main): release x.y.z" PR with the version bump and `CHANGELOG.md`.
3. Merging that PR creates the `vx.y.z` tag and GitHub Release.
4. The `Publish to npm` workflow runs the tests and publishes to npm with provenance. Stable versions go to the `latest` dist-tag, prereleases (`1.1.0-beta.1`) to `next`.

Never run `npm publish` or `npm version` by hand.

Dependency updates from Renovate are `chore(deps)` commits: they never open a release PR and do not appear in `CHANGELOG.md`, but build tooling among them changes the published bundle. Before merging the release PR, check what changed in the toolchain since the last release:

```bash
git diff vx.y.z..main -- package.json package-lock.json .nvmrc
```

## License

This package is not open source. It is provided under the Pulsate Web SDK
License; see [LICENSE](LICENSE). You may use it only if you have a valid written
agreement with Pulsate covering the Pulsate services.
