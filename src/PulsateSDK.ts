import { Feed } from "./Feed/Feed.js";
import { InAppLarge } from "./Inapp/InAppLarge.js";
import { Statistics } from "./Statistics.js";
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
  #feed: Feed | null = null;
  #errorHandler: (error: any) => void = (error) => {
    console.error("PulsateSDK", error.message, error.status);
  };

  // ifEnabled: a showLastInAppNotification queued by setInAppNotificationEnabled(true),
  // dropped if in-apps are disabled again before it runs
  waitingEvents: { c: WaitingEvents; args?: any[]; ifEnabled?: boolean }[] = [];

  #session: "active" | "inactive" = "inactive";
  #showInapp = true;

  // endSession keeps `user` (its alias is still needed by the API call), but after
  // it no alias is known for the in-app flag until the next addUser.
  #loggedOut = false;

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
    this.#showInapp = showInapp;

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

    // In-app enable/disable: the queued set/isEnabled calls run before the session starts
    // or resumes, so a queued set(false) blocks this page's in-app. Only an addUser takes
    // over a pending value; a resumed session keeps its own.
    if (this.userAlias) {
      consumePendingInAppEnabled(this.userAlias);
      clearBlockedInAppOfOtherUser(this.userAlias);
    }
    this.applyQueuedInAppCalls(this.userAlias || this.readSessionAlias());

    if (this.isActiveIntegration) {
      this.startUserSession(showInapp)
        .then(() => this.addUserDetails())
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

  private async startUserSession(showInapp: boolean = true) {
    this.setShowInapp(showInapp);

    if (this.#session === "active") return;

    if (!this.isActiveIntegration) {
      throw new Error("PulsateSDK: User Alias and Client Key are required");
    }

    const response = await startSession(this.userAlias, this.#clientKey);
    const incoming = response.in_app_notification;

    // Block before storeSession(): it drains the waiting events.
    const present = incoming ? this.holdInapp(incoming, showInapp) : null;

    this.storeSession();

    if (present) {
      present();
    }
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
      if (blocked) {
        return;
      }
      if (rawInApp && !isInAppEnabled(alias)) {
        // disabled while branding was loading; not kept if the session ended meanwhile
        if (this.isActiveSession && this.userAlias === alias) {
          this.blockInApp(alias, rawInApp);
        }
        return;
      }
      if (this.isCurrentMember(alias)) {
        this.showInapp(incoming);
      }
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

  private clearSession() {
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

    const inApp = new InAppLarge(
      this.userAlias,
      this.#clientKey,
      this.#errorHandler
    );

    inApp.showInapp(notification as InAppNotificationLarge);
  }

  private isCurrentMember(alias: GUID): boolean {
    return !this.#loggedOut && this.userAlias === alias;
  }

  private receiveInapp(
    inApp: InAppNotificationLarge | InAppNotificationSmall,
    alias: GUID
  ) {
    if (!this.isCurrentMember(alias) || inApp.size !== "large") {
      return;
    }

    this.holdInapp(inApp, this.#showInapp)();
  }

  private async onShowFeedEvent(cId?: string) {
    if (this.isActiveIntegration) {
      this.#feed = new Feed(
        this.userAlias,
        this.#clientKey,
        this.#errorHandler,
        (inApp, alias) => this.receiveInapp(inApp, alias),
        cId
      );
      this.#feed.showFeed();
    }
  }

  private async saveInappEvents(events: string[]) {
    if (this.isActiveIntegration) {
      const alias = this.userAlias;
      const inApp = await Statistics.saveInappEvents(
        alias,
        events,
        this.#clientKey,
        this.#errorHandler
      );

      if (inApp) {
        this.receiveInapp(inApp, alias);
      }
    }
  }

  private async onGetUnreadCount(): Promise<number> {
    if (!this.#feed) {
      if (this.isActiveIntegration) {
        this.#feed = new Feed(
          this.userAlias,
          this.#clientKey,
          this.#errorHandler,
          (inApp, alias) => this.receiveInapp(inApp, alias)
        );
      }
    }

    let unreadCount = 0;
    if (this.#feed) {
      unreadCount = await this.#feed.getUnreadCount();
    }

    return unreadCount;
  }

  /**
   * Public API
   */

  public addUser(
    user: User,
    { showInapp }: { showInapp: boolean } = { showInapp: true }
  ): void {
    const previousAlias = this.userAlias;
    this.user = user;
    this.#loggedOut = false;
    consumePendingInAppEnabled(this.userAlias);
    // another user without endSession: the previous user's in-app is dropped
    clearBlockedInAppOfOtherUser(this.userAlias);
    if (previousAlias !== this.userAlias) {
      this.#inApp = null;
    }
    this.startUserSession(showInapp)
      .then(() => this.addUserDetails())
      .catch((error) => this.#errorHandler(error));
  }

  public async getInappNotification(
    callback: (markup: any | null) => void
  ): Promise<void> {
    if (!this.isActiveSession) {
      this.waitingEvents.push({ c: "getInappNotification", args: [callback] });
      return;
    }

    // PUL-2051: Small in-apps are not supported on Web SDK (see showInapp above).
    if (this.#inApp && this.#inApp.size === "large") {
      const blocked = getBlockedInApp();
      if (blocked?.inApp.campaign_guid === this.#inApp.campaign_guid) {
        // shown now: showLastInAppNotification must not show it a second time
        clearBlockedInApp();
      }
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
      this.waitingEvents.push({ c: "getUnreadCount", args: [callback] });
      return;
    }

    try {
      const response = await this.onGetUnreadCount();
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
      this.waitingEvents.push({ c: "showLastInAppNotification", ifEnabled });
      return;
    }

    if (ifEnabled && !isInAppEnabled(this.inAppFlagAlias)) {
      return;
    }

    const blocked = getBlockedInApp();
    if (!blocked) {
      return;
    }

    // cleared before rendering, so a second call is a no-op
    clearBlockedInApp();

    if (blocked.alias !== this.userAlias) {
      // another user's in-app: never shown to this one
      return;
    }

    const alias = this.userAlias;
    const render = (branding: Branding | null) => {
      if (!this.isActiveSession || this.userAlias !== alias) {
        // the session ended (or another user signed in) while the branding was loading
        return;
      }
      if (ifEnabled && !isInAppEnabled(alias)) {
        // disabled again while the branding was loading: held back again, already counted
        setBlockedInApp(alias, blocked.inApp);
        return;
      }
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
