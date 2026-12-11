/**
 * SharePoint SiteAssets Image Resolver Utility
 *
 * Resolves images from the SharePoint SiteAssets Document Library,
 * supporting direct root files, folder paths, and bundled fallback assets.
 */
import vedantaLogoFallback from "../assets/Vedanta.png";
import heroImageFallback from "../assets/offshore_rig_hero.jpg";

export const DEFAULT_SITE_ASSETS = {
  VEDANTA_LOGO: "Vedanta.png",
  HERO_IMAGE: "offshore_rig_hero.jpg",
} as const;

/**
 * What: Extracts and normalizes the SharePoint site base URL from props, ambient SPFx context, or `window.location`.
 * Why: Ensures asset URL resolution works cleanly in both SharePoint Workbench and hosted production pages.
 * When: Called by asset helper functions whenever resolving SiteAssets image paths.
 * Created: 2026-11-02 10:11 IST
 * Last Modified: 2026-11-02 10:11 IST
 */
export function resolveSiteUrl(explicitSiteUrl?: string): string {
  let base = (explicitSiteUrl || "").trim().replace(/\/+$/, "");

  if (!base && typeof window !== "undefined") {
    const spInfo = (window as any)._spPageContextInfo;
    if (spInfo) {
      if (spInfo.webAbsoluteUrl) {
        base = String(spInfo.webAbsoluteUrl).replace(/\/+$/, "");
      } else if (spInfo.webServerRelativeUrl) {
        base = String(spInfo.webServerRelativeUrl).replace(/\/+$/, "");
      }
    }
  }

  return base;
}

/**
 * What: Resolves the primary URL of an image or file stored in the SharePoint `SiteAssets` library.
 * Why: Allows SharePoint admins to swap branding assets in `SiteAssets` without rebuilding the SPFx bundle.
 * When: Invoked when computing asset URLs for header logos and home banner imagery.
 * Created: 2026-11-02 10:11 IST
 * Last Modified: 2026-11-02 10:11 IST
 */
export function getSiteAssetUrl(
  fileName: string,
  siteUrl?: string,
  bundledFallback?: string
): string {
  const base = resolveSiteUrl(siteUrl);
  if (base) {
    const cleanFile = fileName.replace(/^\/+/, "");
    return `${base}/SiteAssets/${cleanFile}`;
  }
  return bundledFallback || "";
}

/**
 * What: Returns the resolved SiteAssets URL (with bundled fallback) for the Vedanta company logo.
 * Why: Centralizes logo path lookup for consistent branding across header and PDF exports.
 * When: Called during `AppHeader` and print/PDF view rendering.
 * Created: 2026-11-02 10:11 IST
 * Last Modified: 2026-11-02 10:11 IST
 */
export function getVedantaLogoUrl(siteUrl?: string): string {
  return getSiteAssetUrl(DEFAULT_SITE_ASSETS.VEDANTA_LOGO, siteUrl, vedantaLogoFallback);
}

/**
 * What: Returns the resolved SiteAssets URL (with bundled fallback) for the Home hero banner image.
 * Why: Keeps hero banner resolution decoupled from component markup and resilient in local dev mode.
 * When: Called when rendering the Home landing banner.
 * Created: 2026-11-02 10:11 IST
 * Last Modified: 2026-11-02 10:11 IST
 */
export function getHeroImageUrl(siteUrl?: string): string {
  return getSiteAssetUrl(DEFAULT_SITE_ASSETS.HERO_IMAGE, siteUrl, heroImageFallback);
}

/**
 * What: Creates a resilient `onError` handler for `<img>` tags pointing to SharePoint `SiteAssets`.
 * Why: Cascades automatically through primary SiteAssets path, `/assets/` subfolder, and finally the compiled local asset bundle so images never appear broken.
 * When: Attached to header logo and home hero `<img>` elements during render.
 * Created: 2026-11-02 10:11 IST
 * Last Modified: 2026-11-02 10:11 IST
 */
export function handleAssetError(
  e: React.SyntheticEvent<HTMLImageElement, Event>,
  fileName: string,
  siteUrl?: string,
  bundledFallback?: string
): void {
  const target = e.currentTarget;
  const base = resolveSiteUrl(siteUrl);

  if (base) {
    const directUrl = `${base}/SiteAssets/${fileName.replace(/^\/+/, "")}`;
    const subfolderUrl = `${base}/SiteAssets/assets/${fileName.replace(/^\/+/, "")}`;

    // If direct failed and current src isn't subfolder yet, try subfolder
    if (target.src.indexOf("/SiteAssets/assets/") === -1 && target.src.indexOf("/SiteAssets/") !== -1) {
      target.src = subfolderUrl;
      return;
    }
  }

  // Final fallback to bundled asset
  if (bundledFallback && target.src !== bundledFallback) {
    target.src = bundledFallback;
  }
}

export { vedantaLogoFallback, heroImageFallback };

