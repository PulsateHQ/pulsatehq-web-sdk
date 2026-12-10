import PulsateSDKModel from "./PulsateSDK.js";
import { setApiUrl } from "./apiUrl.js";
import { User } from "./types/lib.js";

export interface PulsateOptions {
  /** Web SDK key, from App settings → Web SDK Credentials. */
  key: string;
  /** Middleware base URL. Defaults to production. */
  apiUrl?: string;
  /** Show an in-app notification when the session starts. Defaults to true. */
  showInapp?: boolean;
}

/**
 * Pulsate Web SDK.
 *
 * Touches `document`, `sessionStorage` and `localStorage` on construction, so in a
 * server-rendered application it must be instantiated on the client only.
 */
export default class PulsateSDK {
  readonly #sdk: PulsateSDKModel;

  constructor({ key, apiUrl, showInapp }: PulsateOptions) {
    setApiUrl(apiUrl);

    const queue: Record<string, unknown>[] = [{ key }];
    if (showInapp !== undefined) {
      queue.push({ showInapp });
    }

    this.#sdk = new PulsateSDKModel(queue, { injectStylesheet: false });
  }

  init(user: User, options?: { showInapp: boolean }): void {
    this.#sdk.addUser(user, options);
  }

  addUser(user: User, options?: { showInapp: boolean }): void {
    this.#sdk.addUser(user, options);
  }

  showFeed(containerId?: string): void {
    this.#sdk.showFeed(containerId);
  }

  getUnreadCount(
    callback: ({ unreadCount }: { unreadCount: number }) => void
  ): Promise<void> {
    return this.#sdk.getUnreadCount(callback);
  }

  getInappNotification(
    callback: (markup: any | null) => void
  ): Promise<void> {
    return this.#sdk.getInappNotification(callback);
  }

  saveEvent(events?: string[]): void {
    this.#sdk.saveEvent(events);
  }

  setErrorHandler(handler: (error: any) => void): void {
    this.#sdk.setErrorHandler(handler);
  }

  /**
   * Enables or disables in-app notifications for the current user, kept across sessions.
   * Called before `addUser`, it applies to the user who is added next. `true` also shows
   * the in-app blocked while they were disabled.
   */
  setInAppNotificationEnabled(enabled: boolean): void {
    this.#sdk.setInAppNotificationEnabled(enabled);
  }

  /** Calls `callback` with the current user's setting (`true` by default). */
  isInAppNotificationEnabled(callback: (enabled: boolean) => void): void {
    this.#sdk.isInAppNotificationEnabled(callback);
  }

  /**
   * Shows the in-app blocked while in-app notifications were disabled, even if they still
   * are. Does nothing if none was blocked.
   */
  showLastInAppNotification(): void {
    this.#sdk.showLastInAppNotification();
  }

  endSession(): void {
    this.#sdk.endSession();
  }
}

export { DEFAULT_API_URL } from "./apiUrl.js";
export * from "./types/lib.js";
export * from "./types/notification.type.js";
