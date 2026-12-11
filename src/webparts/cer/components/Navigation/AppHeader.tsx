import React from "react";
import {
  Home,
  Calendar as CalendarIcon,
  LogOut,
} from "lucide-react";
import { IAppUser } from "../../models/UserModel";
import { NavView } from "./Sidebar";
import { UserAvatar } from "../Common/UserAvatar";
import {
  getVedantaLogoUrl,
  handleAssetError,
  DEFAULT_SITE_ASSETS,
  vedantaLogoFallback,
} from "../../utils/assetUtils";

interface IAppHeaderProps {
  currentUser: IAppUser;
  currentView: NavView;
  onNavigate: (view: NavView, proposalId?: string) => void;
  onGoBack?: () => void;
  canGoBack?: boolean;
  onSelectUser?: (user: IAppUser) => void;
  onOpenNotifications?: () => void;
  notificationCount?: number;
  siteUrl?: string;
  onSync?: () => Promise<void>;
  isSyncing?: boolean;
  onLogout?: () => void;
}

/**
 * What: Top application navigation bar displaying corporate branding, Home shortcut, live date, signed-in user name, and Logout action.
 * Why: Keeps global navigation and explicit sign-out accessible from every CER portal view without cluttering the header with modal popovers.
 * When: Mounted persistently at the top of the `CER` root shell.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export const AppHeader: React.FC<IAppHeaderProps> = ({
  currentUser,
  currentView,
  onNavigate,
  siteUrl,
  onLogout,
}) => {
  // Formatted date matching reference: "Tue, Oct 21, 2025"
  const formattedDate = new Date().toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });

  const cleanName = currentUser.name.replace(/\s*\([^)]*\)/g, "").trim();

  /**
   * What: Triggers application sign-out cleanup and SharePoint session termination redirect.
   * Why: Prevents accidental cached session restoration via browser Back navigation after sign-out.
   * When: Invoked when the user clicks the Logout icon button in `AppHeader`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  const handleLogoutClick = (): void => {
    if (onLogout) {
      onLogout();
      return;
    }
    const cleanSiteUrl = (siteUrl || "").replace(/\/+$/, "");
    const isSharePoint =
      (typeof window !== "undefined" && window.location.hostname.indexOf(".sharepoint.com") !== -1) ||
      (Boolean(cleanSiteUrl) && !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(cleanSiteUrl));

    if (isSharePoint && typeof window !== "undefined") {
      const baseSite =
        cleanSiteUrl && !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(cleanSiteUrl)
          ? cleanSiteUrl
          : window.location.origin;
      window.location.href = `${baseSite}/_layouts/15/SignOut.aspx`;
    } else if (typeof window !== "undefined") {
      window.location.reload();
    }
  };

  const isHomeActive = currentView === "dashboard";

  return (
    <header className="h-12 sm:h-13 lg:h-14 bg-white border-b border-slate-200/90 shrink-0 shadow-2xs z-30 sticky top-0 w-full select-none">
      <div className="w-full max-w-[2560px] mx-auto h-full px-4 sm:px-6 lg:px-8 xl:px-10 2xl:px-12 3xl:px-16 flex items-center justify-between">
        {/* Left side: Platform Logo & Titles */}
        <div className="flex items-center gap-2 sm:gap-2.5 min-w-0">
          {/* Brand Link (Clicking logo / title returns to home) */}
          <div
            onClick={() => onNavigate("dashboard")}
            className="flex items-center gap-2 sm:gap-2.5 cursor-pointer group min-w-0"
            role="button"
            tabIndex={0}
            title="Return to Home"
          >
            {/* Official Vedanta Logo from SharePoint SiteAssets */}
            <div className="shrink-0 flex items-center pr-0.5">
              <img
                src={getVedantaLogoUrl(siteUrl)}
                alt="Vedanta"
                onError={(e) =>
                  handleAssetError(e, DEFAULT_SITE_ASSETS.VEDANTA_LOGO, siteUrl, vedantaLogoFallback)
                }
                className="h-7 sm:h-7.5 lg:h-8 w-auto max-w-[140px] sm:max-w-[170px] md:max-w-[195px] 2xl:max-w-[220px] object-contain transform group-hover:scale-105 transition-transform"
              />
            </div>

            {/* Titles */}
            <div className="flex flex-col justify-center shrink-0">
              <h1 className="text-sm sm:text-[15px] lg:text-[16px] xl:text-[16.5px] 2xl:text-[17.5px] font-bold text-[#0A1E38] tracking-tight leading-tight whitespace-nowrap group-hover:text-blue-700 transition-colors">
                Capital Expenditure Request (CER)
              </h1>
              <p className="hidden xs:block text-[9.5px] sm:text-[10.5px] 2xl:text-[11.5px] font-medium text-slate-500 tracking-tight leading-none mt-0.5 whitespace-nowrap">
                Management System
              </p>
            </div>
          </div>
        </div>

        {/* Right side: Home, Date, Notification Bell, User Avatar */}
        <div className="flex items-center gap-1 xs:gap-1.5 sm:gap-2 lg:gap-2.5 shrink-0">
          {/* Home Navigation Indicator */}
          <button
            onClick={() => onNavigate("dashboard")}
            className={`flex items-center gap-1 xs:gap-1.5 p-1 xs:px-2 xs:py-1 rounded-lg text-xs sm:text-sm font-semibold transition-all relative ${
              isHomeActive
                ? "text-[#012964] font-bold"
                : "text-slate-600 hover:text-[#012964] hover:bg-slate-50"
            }`}
            title="Home Page"
          >
            <Home className={`w-3.5 h-3.5 sm:w-4 sm:h-4 ${isHomeActive ? "text-[#012964]" : "text-slate-500"}`} />
            <span className="hidden md:inline">Home</span>
            {isHomeActive && (
              <span className="absolute bottom-[-9px] sm:bottom-[-10px] lg:bottom-[-11px] inset-x-1 h-0.5 bg-[#012964] rounded-full" />
            )}
          </button>

          {/* Separator */}
          <div className="h-3.5 sm:h-4 w-px bg-slate-200 mx-0.5 hidden sm:block" />

          {/* Current Date Display (Desktop & large screens) */}
          <div className="hidden lg:flex items-center gap-1.5 text-xs font-medium text-slate-600 px-1">
            <CalendarIcon className="w-3.5 h-3.5 text-slate-400" />
            <span className="whitespace-nowrap">{formattedDate}</span>
          </div>

          {/* Separator */}
          <div className="h-3.5 sm:h-4 w-px bg-slate-200 mx-0.5 hidden lg:block" />

          {/* Static Authenticated User Display (non-clickable, no profile popup) */}
          <div className="flex items-center gap-1.5 py-0.5 pl-0.5 pr-2 sm:pr-2.5 rounded-full border border-slate-200/90 bg-slate-50/70 shadow-2xs shrink-0 cursor-default">
            <UserAvatar
              name={cleanName}
              email={currentUser.email}
              size="sm"
            />
            <div className="hidden sm:flex items-center min-w-0">
              <span className="text-xs sm:text-[13px] 2xl:text-[14px] font-bold text-[#0A1E38] leading-none max-w-[90px] md:max-w-[130px] lg:max-w-[180px] 2xl:max-w-[220px] truncate">
                {cleanName}
              </span>
            </div>
          </div>

          {/* Separator */}
          <div className="h-3.5 sm:h-4 w-px bg-slate-200 mx-0.5 shrink-0" />

          {/* Direct Logout Button */}
          <button
            type="button"
            onClick={handleLogoutClick}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs sm:text-[13px] font-semibold text-slate-600 hover:text-rose-700 hover:bg-rose-50 border border-slate-200/90 hover:border-rose-200 transition-all cursor-pointer shrink-0"
            title="Logout"
            aria-label="Logout"
          >
            <LogOut className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
            <span className="hidden sm:inline">Logout</span>
          </button>
        </div>
      </div>
    </header>
  );
};
