import { Feed } from "./Feed/Feed.js";
import { InAppLarge } from "./Inapp/InAppLarge.js";
import { Statistics } from "./Statistics.js";
import { UnreadCount } from "./UnreadCount.js";
import {
  InAppNotificationLarge,
  NotificationAttrCallToAction,
  NotificationAttrHeadline,
  NotificationAttrImage,
  NotificationAttrText,
  NotificationAttrImageHeaderWithMessage,
  NotificationAttrAdminHeaderWithMessage,
  InAppNotificationSmall,
} from "./types/notification.type.js";
import { endSession, fetchBranding, startSession, updateSession } from "./api.js";
import { GUID, User } from "./types/lib.js";
import { DOM } from "./DOM/index.js";
import {
  clearBlockedInApp,
  clearBlockedInAppOfOtherUser,
  consumePendingInAppEnabled,
  getBlockedInApp,
  isInAppEnabled,
  setBlockedInApp,
  setInAppEnabled,
} from "./inAppStorage.js";

export interface PulsateSDKModelOptions {
  /**
   * Whether to pull the stylesheet from the middleware at runtime.
   *
   * True for the UMD bundle, where the stylesheet is served next to the script.
   * The npm package sets this to false and ships the CSS inside the package, so
   * that a pinned version never loads styles it was not published with.
   */
  injectStylesheet?: boolean;
}

type WaitingEvents =
  | "addUser"
  | "endSession"
  | "showFeed"
  | "getUnreadCount"
  | "saveEvent"
  | "setErrorHandler"
  | "getInappNotification"
  | "setInAppNotificationEnabled"
  | "isInAppNotificationEnabled"
  | "showLastInAppNotification";

type Branding = Awaited<ReturnType<typeof fetchBranding>>;

export default class PulsateSDKModel {
  user: User;
  #clientKey: GUID;
  #inApp: InAppNotificationLarge | InAppNotificationSmall | null = null;
  #unreadCount: UnreadCount | null = null;
  // The feed being loaded: a count asked meanwhile waits for it, as it can mark posts as read.
  #feedLoading: Promise<void> | null = null;
  #errorHandler: (error: any) => void = (error) => {
    console.error("PulsateSDK", error.message, error.status);
  };

  // ifEnabled: a showLastInAppNotification queued by setInAppNotificationEnabled(true),
  // dropped if in-apps are disabled again before it runs.
  // gen: the #sessionGen it was queued in (none: queued by the snippet, i.e. 0), so a late
  // session-start reply settles only the calls made for its own session.
  waitingEvents: { c: WaitingEvents; args?: any[]; ifEnabled?: boolean; gen?: number }[] = [];

  #session: "active" | "inactive" = "inactive";
  #showInapp = true;

  // endSession keeps `user` (its alias is still needed by the API call), but after
  // it no alias is known for the in-app flag until the next addUser.
  #loggedOut = false;

  // Bumped when the session ends or the user changes (bumpSession): a session-start reply
  // or a branding that arrives after that belongs to the previous session and is dropped.
  #sessionGen = 0;

  // The showBlockedInApp waiting for its branding. A second call joins it instead of
  // showing the in-app twice; ifEnabled stays true only if every call asked for it.
  #blockedInAppShow: { ifEnabled: boolean } | null = null;

  // The page is being left (pagehide): its pending requests are aborted, and a held-back
  // in-app "shown" now would be lost with the page, so it stays stored for the next one.
  #pageHidden = false;

  constructor(...args: any[]) {
    const options: PulsateSDKModelOptions = args[1] || {};

    this.#clientKey = args[0].find((a: any) => a.key)?.key || null;
    this.user = args[0].find((a: any) => a.alias) || null;

    this.waitingEvents = args[0].filter((a: any) => a.c) || [];

    const showInappSetting = args[0].find((a: any) => "showInapp" in a);
    let showInapp = true;
    if (showInappSetting) {
      showInapp = showInappSetting.showInapp;
    }

    //exception for error handler
    const handler = this.waitingEvents.find(
      (a: any) => a.c === "setErrorHandler"
    );

    if (handler?.args) {
      this.setErrorHandler(handler.args[0]);
    }

    this.addUser = this.addUser.bind(this);
    this.endSession = this.endSession.bind(this);
    this.showFeed = this.showFeed.bind(this);
    this.saveEvent = this.saveEvent.bind(this);
    this.getUnreadCount = this.getUnreadCount.bind(this);
    this.setErrorHandler = this.setErrorHandler.bind(this);
    this.getInappNotification = this.getInappNotification.bind(this);
    this.setInAppNotificationEnabled =
      this.setInAppNotificationEnabled.bind(this);
    this.isInAppNotificationEnabled =
      this.isInAppNotificationEnabled.bind(this);
    this.showLastInAppNotification =
      this.showLastInAppNotification.bind(this);

    if (options.injectStylesheet !== false) {
      DOM.attachStylesheet();
    }

    window.addEventListener("pagehide", () => (this.#pageHidden = true));
    // restored from the back/forward cache: the page is in use again
    window.addEventListener("pageshow", () => (this.#pageHidden = false));

    // In-app enable/disable: the queued set/isEnabled calls run before the session starts
    // or resumes, so a queued set(false) blocks this page's in-app. Only a sign-in takes
    // over a pending value: neither a resumed session nor the routine init of the user
    // this tab is already signed in as (the pending value may come from another tab).
    if (this.userAlias) {
      if (this.readSessionAlias() !== this.userAlias) {
        consumePendingInAppEnabled(this.userAlias);
      }
      clearBlockedInAppOfOtherUser(this.userAlias);
    }
    this.applyQueuedInAppCalls(this.userAlias || this.readSessionAlias());

    if (this.isActiveIntegration) {
      this.startUserSession(showInapp)
        .then((started) => {
          if (started) return this.addUserDetails();
        })
        .catch((error) => this.#errorHandler(error));
    }

    const session = sessionStorage.getItem("pws");
    if (session && !this.userAlias) {
      const user = JSON.parse(session);
      this.user = user;
      this.setShowInapp(
        showInappSetting
          ? showInapp
          : sessionStorage.getItem("pws_show_inapp") !== "false"
      );

      this.storeSession();
    }
  }

  /**
   * Private
   */

  get userAlias(): GUID {
    return this.user?.alias || "";
  }

  get isActiveSession(): boolean {
    return this.#session === "active";
  }

  get isActiveIntegration(): boolean {
    return Boolean(this.userAlias && this.#clientKey);
  }

  /**
   * The alias of the session this tab would resume ("pws"), read without throwing, so the
   * in-app calls queued before the session resumes apply to that user.
   */
  private readSessionAlias(): GUID {
    try {
      const raw = sessionStorage.getItem("pws");
      const alias = raw ? JSON.parse(raw)?.alias : "";
      return typeof alias === "string" ? alias : "";
    } catch {
      return "";
    }
  }

  /** The alias the in-app flag is read from / written to; "" = none known (pending). */
  get inAppFlagAlias(): GUID {
    return this.#loggedOut ? "" : this.userAlias;
  }

  /**
   * Runs the set/isEnabled calls queued by the snippet, in queue order, and removes them
   * from the queue so none runs twice. A set(true) leaves its showLastInAppNotification
   * in their place, which runs with the other waiting events once the session is active.
   * `alias` is the user they apply to: the queued addUser's, or the session being resumed.
   * A queued endSession ends that session, so the calls queued after it are pending.
   */
  private applyQueuedInAppCalls(alias: GUID) {
    const queued = this.waitingEvents;
    this.waitingEvents = [];
    let current = alias;

    queued.forEach((event) => {
      if (event.c === "setInAppNotificationEnabled") {
        this.setInAppEnabledFor(current, event.args?.[0]);
      } else if (event.c === "isInAppNotificationEnabled") {
        const callback = event.args?.[0];
        if (typeof callback === "function") {
          // read now, in queue order; called once window.PulsateSDK is fully wired
          const enabled = isInAppEnabled(current);
          Promise.resolve().then(() => callback(enabled));
        }
      } else {
        if (event.c === "endSession") {
          current = "";
        }
        this.waitingEvents.push(event);
      }
    });
  }

  private async triggerWaitingEvents() {
    this.waitingEvents.forEach((event) => {
      if (event.c === "endSession") {
        this[event.c]();
      } else if (event.c === "showLastInAppNotification") {
        this.showBlockedInApp({ ifEnabled: Boolean(event.ifEnabled) });
      } else if (
        event.c === "showFeed" ||
        event.c === "saveEvent" ||
        event.c === "getUnreadCount" ||
        event.c === "setErrorHandler" ||
        event.c === "getInappNotification"
      ) {
        this[event.c](event.args?.[0]);
      }
    });
    this.waitingEvents = [];
  }

  private setShowInapp(showInapp: boolean) {
    this.#showInapp = showInapp;
    try {
      if (showInapp) {
        sessionStorage.removeItem("pws_show_inapp");
      } else {
        sessionStorage.setItem("pws_show_inapp", "false");
      }
    } catch {}
  }

  /** Resolves false if the session ended or the user changed before the reply came. */
  private async startUserSession(showInapp: boolean = true): Promise<boolean> {
    this.setShowInapp(showInapp);

    if (this.#session === "active") return true;

    if (!this.isActiveIntegration) {
      throw new Error("PulsateSDK: User Alias and Client Key are required");
    }

    const alias = this.userAlias;
    const user = this.user;
    const gen = this.#sessionGen;
    const response = await startSession(alias, this.#clientKey);
    if (gen !== this.#sessionGen) {
      // the reply for a session that has ended since: none of it applies to the current one
      if (this.#loggedOut) {
        // endSession, and no newer session start will run what waits for this one
        this.settleEndedSessionStart(alias, user, gen);
      }
      return false;
    }
    const incoming = response.in_app_notification;

    // Block before storeSession(): it drains the waiting events.
    const present = incoming ? this.holdInapp(incoming, showInapp) : null;

    this.storeSession();

    if (present) {
      present();
    }

    return true;
  }

  private holdInapp(
    incoming: InAppNotificationLarge | InAppNotificationSmall,
    showInapp: boolean
  ): () => void {
    this.#inApp = incoming;

    if (!showInapp) {
      return () => {};
    }

    const alias = this.userAlias;
    const gen = this.#sessionGen;
    // Only large in-apps are rendered, so only they can be blocked.
    const blockable = incoming.size === "large";
    // A copy before branding mutates #inApp: the blocked in-app is stored unbranded.
    const rawInApp: InAppNotificationLarge | null = blockable
      ? JSON.parse(JSON.stringify(incoming))
      : null;

    let blocked = false;
    if (rawInApp && !isInAppEnabled(alias)) {
      this.blockInApp(alias, rawInApp);
      blocked = true;
    } else if (rawInApp) {
      // The newer in-app supersedes an older blocked one. Cleared before storeSession(),
      // so a queued showLastInAppNotification does not show the older one next to it.
      clearBlockedInApp();
    }

    // Replaces showInapp(): a blocked in-app still gets the branding (getInappNotification
    // can render it from #inApp), but is not shown.
    const showOrBlock = () => {
      if (blocked || gen !== this.#sessionGen) {
        // held back already, or the session ended (or another user signed in) meanwhile
        return;
      }
      if (rawInApp && !isInAppEnabled(alias)) {
        // disabled while branding was loading
        this.blockInApp(alias, rawInApp);
        return;
      }
      this.showInapp(incoming);
    };

    // Fetch branding in parallel and show inApp after branding completes
    return () => {
      fetchBranding(this.userAlias, this.#clientKey)
        .then((branding) => {
          this.applyBranding(incoming, branding);
          showOrBlock();
        })
        .catch((error) => {
          console.error("Failed to fetch branding:", error);
          showOrBlock();
        });
    };
  }

  /**
   * endSession was called before the session-start reply came: the session is not restarted
   * and nothing is shown, but what waited for the reply still runs for the ended user, as it
   * did before, so no callback is left waiting and no event moves to the next user.
   */
  private settleEndedSessionStart(alias: GUID, user: User, gen: number) {
    // only what was queued for this session: a later user's calls wait for their own reply
    const waiting = this.waitingEvents.filter((event) => (event.gen ?? 0) === gen);
    this.waitingEvents = this.waitingEvents.filter((event) => (event.gen ?? 0) !== gen);

    // a count of its own: this.#unreadCount is not left holding the ended user's
    const unreadCount = new UnreadCount(alias, this.#clientKey);

    waiting.forEach((event) => {
      const arg = event.args?.[0];
      if (event.c === "getUnreadCount" && typeof arg === "function") {
        unreadCount
          .get()
          .then((count) => arg({ unreadCount: count }))
          .catch((error) => this.#errorHandler(error));
      } else if (event.c === "getInappNotification" && typeof arg === "function") {
        // the ended user's in-app is not shown after endSession
        arg(null);
      } else if (event.c === "saveEvent" && Array.isArray(arg) && arg.length > 0) {
        Statistics.saveInappEvents(alias, arg, this.#clientKey, this.#errorHandler);
      } else if (event.c === "setErrorHandler" && typeof arg === "function") {
        this.setErrorHandler(arg);
      }
      // showFeed, showLastInAppNotification and endSession are dropped: the session ended
    });

    updateSession(user, this.#clientKey).catch((error) => this.#errorHandler(error));
  }

  /** Merges the app branding (feed URL) into the in-app, in place. */
  private applyBranding(
    inApp: InAppNotificationLarge | InAppNotificationSmall,
    branding: Branding
  ) {
    if (!branding.enabled || !branding.feed_web_url || !inApp.front) {
      return;
    }

    inApp.front = inApp.front.map(
      (
        item:
          | NotificationAttrImageHeaderWithMessage
          | NotificationAttrAdminHeaderWithMessage
          | NotificationAttrHeadline
          | NotificationAttrText
          | NotificationAttrImage
          | NotificationAttrCallToAction
      ) => {
        const isCallToAction = item.type === "call_to_action";
        const isFeedDestination =
          isCallToAction &&
          (item.attrs[0]?.destination_type === "openfeed" ||
            item.attrs[0]?.destination_type === "card");

        if (isFeedDestination) {
          item.attrs[0].destination_url = branding.feed_web_url;
        }

        return item;
      }
    ) as (InAppNotificationLarge | InAppNotificationSmall)["front"];
  }

  /** Not shown: counted as delivered + bounced, and kept to be shown later. */
  private blockInApp(alias: GUID, inApp: InAppNotificationLarge) {
    setBlockedInApp(alias, inApp);
    Statistics.save(
      alias,
      this.#clientKey,
      inApp.campaign_guid,
      "in_app_delivery",
      this.#errorHandler
    );
    Statistics.save(
      alias,
      this.#clientKey,
      inApp.campaign_guid,
      "in_app_bounce",
      this.#errorHandler
    );
  }

  private storeSession() {
    this.#session = "active";
    sessionStorage.setItem("pws", JSON.stringify(this.user));
    this.triggerWaitingEvents();
  }

  /** The session ended or the user changed: drops what is still loading for the previous one. */
  private bumpSession() {
    this.#sessionGen += 1;
    this.#blockedInAppShow = null;
    this.#unreadCount = null;
    this.#feedLoading = null;
  }

  private clearSession() {
    this.bumpSession();
    this.#session = "inactive";
    sessionStorage.removeItem("pws");
    clearBlockedInApp();
    // the ended user's in-app is not shown after it, to them or to the next user
    this.#inApp = null;
  }

  private async addUserDetails() {
    if (!this.isActiveIntegration) {
      throw new Error("User Alias and Client Key are required");
    }

    await updateSession(this.user, this.#clientKey);
    //TODO: check if needed
    // try {
    // } catch (error) {
    //   this.#errorHandler(error);
    // }
  }

  private async endUserSession() {
    if (!this.isActiveIntegration) {
      throw new Error("User Alias and Client Key are required");
    }

    try {
      this.clearSession();
      this.#loggedOut = true;
      await endSession(this.userAlias, this.#clientKey);
    } catch (error) {
      this.#errorHandler(error);
    }
  }

  private async showInapp(inApp = this.#inApp) {
    if (!inApp || !this.isActiveIntegration) {
      return;
    }
    // PUL-2051: Small in-apps are not supported on Web SDK; mirror the Q2 web
    // plugin which drops them (see q2/pulsate/PulsateMain/frontend/public/render_inapp.js).
    if (inApp.size !== "large") {
      return;
    }
    this.showInappLarge(inApp);
  }

  private async showInappLarge(notification = this.#inApp) {
    if (!notification || !this.isActiveIntegration) {
      return;
    }

    // Any in-app shown supersedes the held-back one, as on iOS: showLastInAppNotification
    // must not show an older in-app after this one.
    clearBlockedInApp();

    const inApp = new InAppLarge(
      this.userAlias,
      this.#clientKey,
      this.#errorHandler
    );

    inApp.showInapp(notification as InAppNotificationLarge);
  }

  private receiveInapp(
    inApp: InAppNotificationLarge | InAppNotificationSmall,
    gen: number
  ) {
    if (gen !== this.#sessionGen || this.#loggedOut || inApp.size !== "large") {
      return;
    }

    this.holdInapp(inApp, this.#showInapp)();
  }

  private feedEventSent(alias: GUID) {
    const gen = this.#sessionGen;
    return (inApp: InAppNotificationLarge | InAppNotificationSmall) => {
      if (alias === this.userAlias) {
        this.receiveInapp(inApp, gen);
      }
    };
  }

  private async onShowFeedEvent(cId?: string) {
    if (this.isActiveIntegration) {
      const alias = this.userAlias;
      const feed = new Feed(
        alias,
        this.#clientKey,
        this.#errorHandler,
        () => this.feedEventSent(alias),
        () => this.#unreadCount?.invalidate(),
        cId
      );
      this.#feedLoading = feed.showFeed();
    }
  }

  private async saveInappEvents(events: string[]) {
    if (this.isActiveIntegration) {
      const gen = this.#sessionGen;
      const inApp = await Statistics.saveInappEvents(
        this.userAlias,
        events,
        this.#clientKey,
        this.#errorHandler
      );

      if (inApp) {
        this.receiveInapp(inApp, gen);
      }
    }
  }

  private async onGetUnreadCount(): Promise<number> {
    if (!this.isActiveIntegration) {
      return 0;
    }

    this.#unreadCount ??= new UnreadCount(this.userAlias, this.#clientKey);
    const unreadCount = this.#unreadCount;

    await this.#feedLoading?.catch(() => {}); // a feed that failed to render does not block it
    return unreadCount.get();
  }

  /**
   * Public API
   */

  public addUser(
    user: User,
    { showInapp }: { showInapp: boolean } = { showInapp: true }
  ): void {
    const previousAlias = this.userAlias;
    const wasLoggedOut = this.#loggedOut;
    this.user = user;
    this.#loggedOut = false;
    // a sign-in, not the routine init of the user already signed in: see the constructor
    if (wasLoggedOut || previousAlias !== this.userAlias) {
      consumePendingInAppEnabled(this.userAlias);
    }
    // another user without endSession: the previous user's in-app is dropped
    clearBlockedInAppOfOtherUser(this.userAlias);
    if (previousAlias !== this.userAlias) {
      this.#inApp = null;
      this.bumpSession();
    }
    this.startUserSession(showInapp)
      .then((started) => {
        if (started) return this.addUserDetails();
      })
      .catch((error) => this.#errorHandler(error));
  }

  public async getInappNotification(
    callback: (markup: any | null) => void
  ): Promise<void> {
    if (!this.isActiveSession) {
      this.waitingEvents.push({ c: "getInappNotification", args: [callback], gen: this.#sessionGen });
      return;
    }

    // PUL-2051: Small in-apps are not supported on Web SDK (see showInapp above).
    if (this.#inApp && this.#inApp.size === "large") {
      // showInappLarge clears the held-back in-app: showLastInAppNotification shows nothing after
      callback(this.showInappLarge());
    } else {
      callback(null);
    }
  }

  public endSession(): void {
    this.endUserSession();
  }

  public showFeed(cId?: string): void {
    this.onShowFeedEvent(cId);
  }

  public async getUnreadCount(
    callback: ({ unreadCount }: { unreadCount: number }) => void
  ): Promise<void> {
    if (!this.isActiveSession) {
      this.waitingEvents.push({ c: "getUnreadCount", args: [callback], gen: this.#sessionGen });
      return;
    }

    const gen = this.#sessionGen;
    try {
      const response = await this.onGetUnreadCount();
      if (gen !== this.#sessionGen && !this.#loggedOut) {
        // another sign-in meanwhile: answered with the current user's count
        return this.getUnreadCount(callback);
      }
      callback({ unreadCount: response });
    } catch (error) {
      this.#errorHandler(error);
    }
  }

  public saveEvent(events?: string[]): void {
    if (events && events.length > 0) {
      this.saveInappEvents(events);
    }
  }

  public setErrorHandler(handler: (error: any) => void) {
    this.#errorHandler = handler;
  }

  /**
   * Enables or disables in-app notifications for the current user (alias), persisted
   * across sessions. Called before any user is known, it applies to the next addUser.
   */
  public setInAppNotificationEnabled(enabled: boolean): void {
    this.setInAppEnabledFor(this.inAppFlagAlias, enabled);
  }

  private setInAppEnabledFor(alias: GUID, enabled: boolean): void {
    if (typeof enabled !== "boolean") {
      this.#errorHandler(
        new Error("PulsateSDK: setInAppNotificationEnabled expects a boolean")
      );
      return;
    }

    setInAppEnabled(alias, enabled);

    if (enabled) {
      // as on Android: re-enabling shows the in-app blocked meanwhile. If the session is
      // not active yet, this waits for it and is dropped if in-apps are disabled again first.
      this.showBlockedInApp({ ifEnabled: true });
    }
  }

  public isInAppNotificationEnabled(callback: (enabled: boolean) => void): void {
    if (typeof callback !== "function") {
      return;
    }

    callback(isInAppEnabled(this.inAppFlagAlias));
  }

  /**
   * Shows the in-app blocked while in-apps were disabled, even if they still are.
   * Records the impression only: the delivery was recorded when it was blocked.
   * Does nothing when no in-app is blocked for the current user.
   */
  public showLastInAppNotification(): void {
    this.showBlockedInApp({ ifEnabled: false });
  }

  /**
   * Shows the blocked in-app once the session is active. With `ifEnabled`, only if in-apps
   * are enabled by then; otherwise the blocked in-app stays for a later call.
   */
  private showBlockedInApp({ ifEnabled }: { ifEnabled: boolean }): void {
    if (!this.isActiveSession) {
      this.waitingEvents.push({ c: "showLastInAppNotification", ifEnabled, gen: this.#sessionGen });
      return;
    }

    if (ifEnabled && !isInAppEnabled(this.inAppFlagAlias)) {
      return;
    }

    if (this.#blockedInAppShow) {
      // already loading the branding for it: shown once, by that call
      this.#blockedInAppShow.ifEnabled &&= ifEnabled;
      return;
    }

    const blocked = getBlockedInApp();
    if (!blocked) {
      return;
    }

    if (blocked.alias !== this.userAlias) {
      // another user's in-app: never shown to this one
      clearBlockedInApp();
      return;
    }

    // Kept in storage until it is shown: a page left while the branding loads keeps it.
    const alias = this.userAlias;
    const gen = this.#sessionGen;
    const show = { ifEnabled };
    this.#blockedInAppShow = show;

    const render = (branding: Branding | null) => {
      if (this.#blockedInAppShow === show) {
        this.#blockedInAppShow = null;
      }
      if (gen !== this.#sessionGen || this.#pageHidden) {
        // the session ended (or another user signed in), or the page is being left,
        // while the branding was loading
        return;
      }
      if (show.ifEnabled && !isInAppEnabled(alias)) {
        // disabled again while the branding was loading: stays held back, already counted
        return;
      }
      const current = getBlockedInApp();
      if (current?.alias !== alias) {
        // shown meanwhile (getInappNotification)
        return;
      }
      if (current.inApp.campaign_guid !== blocked.inApp.campaign_guid) {
        // a newer in-app was held back meanwhile: show that one instead (with its branding)
        this.showBlockedInApp({ ifEnabled: show.ifEnabled });
        return;
      }
      clearBlockedInApp();
      if (branding) {
        this.applyBranding(blocked.inApp, branding);
      }
      new InAppLarge(alias, this.#clientKey, this.#errorHandler).showInapp(
        blocked.inApp,
        true,
        { sendDelivery: false }
      );
    };

    fetchBranding(this.userAlias, this.#clientKey)
      .then((branding) => render(branding))
      .catch((error) => {
        console.error("Failed to fetch branding:", error);
        render(null);
      });
  }
}
