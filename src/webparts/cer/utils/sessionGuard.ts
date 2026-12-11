/**
 * Session Lifecycle & Back-Forward Cache (bfcache) Security Guard
 *
 * Prevents users from accessing frozen React/DOM state via browser Back/Forward
 * cache or cross-tab stale memory after signing out.
 */

export const CER_WINDOW_SIGNOUT_FLAG = "CER_SIGNED_OUT";
export const CER_STORAGE_SIGNOUT_KEY = "CER_SIGNED_OUT_AT";

export type BrowserNavigationType = "navigate" | "reload" | "back_forward" | "prerender";

/**
 * Safely returns the current browser navigation type using Navigation Timing Level 2
 * with legacy Navigation Timing Level 1 fallback.
 */
export function getNavigationType(win?: Window): BrowserNavigationType {
  const targetWin = win || (typeof window !== "undefined" ? window : undefined);
  if (!targetWin) return "navigate";

  try {
    const perf = targetWin.performance;
    if (perf && typeof perf.getEntriesByType === "function") {
      const entries = perf.getEntriesByType("navigation") as Array<{ type?: string }>;
      if (entries && entries.length > 0 && entries[0].type) {
        const t = entries[0].type;
        if (t === "back_forward" || t === "reload" || t === "prerender" || t === "navigate") {
          return t;
        }
      }
    }
    const legacyNav = (perf as any)?.navigation;
    if (legacyNav && typeof legacyNav.type === "number") {
      if (legacyNav.type === 2) return "back_forward";
      if (legacyNav.type === 1) return "reload";
    }
  } catch {
    // ignore performance API restrictions
  }
  return "navigate";
}

/**
 * Determines whether the application is running inside a live SharePoint Online environment
 * rather than local dev/workbench/test mode.
 */
export function isSharePointSessionEnvironment(rawSiteUrl?: string, hostname?: string): boolean {
  const cleanHost = (hostname !== undefined ? hostname : (typeof window !== "undefined" ? window.location.hostname : "")).toLowerCase();
  if (cleanHost.indexOf(".sharepoint.com") !== -1) {
    return true;
  }
  const cleanUrl = (rawSiteUrl || "").trim();
  if (cleanUrl && /^https?:\/\//i.test(cleanUrl) && !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(cleanUrl)) {
    return true;
  }
  return false;
}

/**
 * Builds the canonical SharePoint Online sign-out endpoint URL.
 */
export function buildSharePointSignOutUrl(rawSiteUrl?: string, fallbackOrigin?: string): string {
  const cleanSiteUrl = (rawSiteUrl || "").trim().replace(/\/+$/, "");
  const isRemoteSiteUrl =
    Boolean(cleanSiteUrl) &&
    /^https?:\/\//i.test(cleanSiteUrl) &&
    !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(cleanSiteUrl);

  const origin = (fallbackOrigin || (typeof window !== "undefined" ? window.location.origin : "")).replace(/\/+$/, "");
  const baseSite = isRemoteSiteUrl ? cleanSiteUrl : origin;
  return `${baseSite}/_layouts/15/SignOut.aspx`;
}

/**
 * What: Records synchronous client sign-out markers in both same-tab window.name and cross-tab localStorage.
 * Why: window.name survives SharePoint/Entra cross-origin redirects so pressing Browser Back never exposes cached screens.
 * When: Executed immediately before redirecting to SharePoint SignOut.aspx on explicit user logout.
 * Created By: Shiven Pandit | Created: 2026-12-09 20:37 IST
 * Modified By: Shiven Pandit | Last Modified: 2026-12-11 12:30 IST
 */
export function markClientSignedOut(
  win?: { name: string },
  storage?: Pick<Storage, "setItem">
): void {
  const targetWin = win || (typeof window !== "undefined" ? window : undefined);
  if (targetWin) {
    try {
      targetWin.name = CER_WINDOW_SIGNOUT_FLAG;
    } catch {
      // ignore read-only window.name edge cases
    }
  }

  const targetStorage = storage || (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (targetStorage) {
    try {
      targetStorage.setItem(CER_STORAGE_SIGNOUT_KEY, String(Date.now()));
    } catch {
      // ignore storage quota/privacy mode errors
    }
  }
}

/**
 * Checks whether the current browser tab holds a synchronous signed-out marker.
 */
export function hasWindowSignedOutMarker(win?: { name?: string }): boolean {
  const targetWin = win || (typeof window !== "undefined" ? window : undefined);
  if (!targetWin) return false;
  try {
    return targetWin.name === CER_WINDOW_SIGNOUT_FLAG;
  } catch {
    return false;
  }
}

/**
 * Clears signed-out markers ONLY on genuine forward navigation or manual refresh
 * (never when returning via browser Back/Forward history).
 */
export function clearSignedOutMarkerOnFreshNavigation(
  navType?: BrowserNavigationType,
  win?: { name: string },
  storage?: Pick<Storage, "removeItem">
): void {
  const effectiveNav = navType || getNavigationType();
  if (effectiveNav === "back_forward") {
    return;
  }

  const targetWin = win || (typeof window !== "undefined" ? window : undefined);
  if (targetWin) {
    try {
      if (targetWin.name === CER_WINDOW_SIGNOUT_FLAG) {
        targetWin.name = "";
      }
    } catch {
      // ignore
    }
  }

  const targetStorage = storage || (typeof localStorage !== "undefined" ? localStorage : undefined);
  if (targetStorage) {
    try {
      targetStorage.removeItem(CER_STORAGE_SIGNOUT_KEY);
    } catch {
      // ignore
    }
  }
}

/**
 * What: Evaluates whether a restored or mounted page should immediately lock UI and verify live SharePoint session state.
 * Why: Blocks BFCache (Back-Forward Cache) UI restoration after sign-out until server session validity is reconfirmed.
 * When: Invoked on initial WebPart mount and on browser `pageshow` / `popstate` events in CER.tsx.
 * Created By: Shiven Pandit | Created: 2026-12-09 20:37 IST
 * Modified By: Shiven Pandit | Last Modified: 2026-12-11 12:30 IST
 */
export function shouldLockRestoredSession(params: {
  isPersisted?: boolean;
  navType?: BrowserNavigationType;
  logoutInitiated?: boolean;
  windowName?: string;
}): { mustLockImmediately: boolean; shouldVerifyLiveSession: boolean } {
  const isSignedOutState = Boolean(
    params.logoutInitiated || params.windowName === CER_WINDOW_SIGNOUT_FLAG
  );
  const isBackForward = Boolean(params.isPersisted || params.navType === "back_forward");

  return {
    mustLockImmediately: isSignedOutState,
    shouldVerifyLiveSession: isSignedOutState || isBackForward,
  };
}
