import { GUID } from "./types/lib.js";
import { InAppNotificationLarge } from "./types/notification.type.js";

/**
 * In-app enable/disable state (parity with the native SDKs' setInAppNotificationEnabled).
 *
 * - The flag lives in localStorage under one key, as a map { "<alias>": boolean }.
 *   A missing alias means enabled. The "" entry is the pending value of a `set` made
 *   while no alias is known; the next alias that logs in takes it over.
 * - The in-app blocked while disabled lives in sessionStorage, tagged with its alias.
 *
 * Storage can be unavailable (Safari private mode, disabled cookies): a failed read
 * counts as enabled / nothing blocked, and a failed write is kept in memory for the page.
 */

const ENABLED_KEY = "pws_inapp_enabled";
const BLOCKED_KEY = "pws_blocked_inapp";
const PENDING = "";

type EnabledMap = Record<string, boolean>;

export interface BlockedInApp {
  alias: GUID;
  inApp: InAppNotificationLarge;
}

let enabledFallback: EnabledMap | null = null;

function readEnabledMap(): EnabledMap {
  if (enabledFallback) {
    return { ...enabledFallback };
  }

  try {
    const raw = localStorage.getItem(ENABLED_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as EnabledMap;
    }
  } catch {
    // unreadable or corrupt: every alias counts as enabled
  }

  return {};
}

function writeEnabledMap(map: EnabledMap) {
  try {
    localStorage.setItem(ENABLED_KEY, JSON.stringify(map));
  } catch {
    enabledFallback = { ...map };
  }
}

/** The value for `alias`; with no alias, the pending value. Defaults to enabled. */
export function isInAppEnabled(alias: GUID): boolean {
  const value = readEnabledMap()[alias || PENDING];
  return value !== false;
}

/** Stores the value for `alias`; with no alias, stores it as pending. */
export function setInAppEnabled(alias: GUID, enabled: boolean) {
  const map = readEnabledMap();
  map[alias || PENDING] = enabled;
  writeEnabledMap(map);
}

/** Moves a pending value (a `set` made with no alias known) onto `alias`. */
export function consumePendingInAppEnabled(alias: GUID) {
  if (!alias) {
    return;
  }

  const map = readEnabledMap();
  if (!(PENDING in map)) {
    return;
  }

  map[alias] = map[PENDING];
  delete map[PENDING];
  writeEnabledMap(map);
}

export function getBlockedInApp(): BlockedInApp | null {
  try {
    const raw = sessionStorage.getItem(BLOCKED_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && parsed.alias && parsed.inApp) {
      return parsed as BlockedInApp;
    }
  } catch {
    // unreadable or corrupt: nothing blocked
  }

  return null;
}

export function setBlockedInApp(alias: GUID, inApp: InAppNotificationLarge) {
  try {
    sessionStorage.setItem(BLOCKED_KEY, JSON.stringify({ alias, inApp }));
  } catch {
    // the in-app is still counted as bounced; it just cannot be shown later
  }
}

export function clearBlockedInApp() {
  try {
    sessionStorage.removeItem(BLOCKED_KEY);
  } catch {
    // nothing to clear
  }
}

/**
 * The alias of the session this tab would resume ("pws"), read without throwing, so the
 * in-app calls queued before the session resumes apply to that user.
 */
export function readSessionAlias(): GUID {
  try {
    const raw = sessionStorage.getItem("pws");
    const alias = raw ? JSON.parse(raw)?.alias : "";
    return typeof alias === "string" ? alias : "";
  } catch {
    return "";
  }
}
