import React, { useState, useEffect } from "react";
import { RotateCw, LogOut } from "lucide-react";
import { ICERProps } from "./ICERProps";
import { ICERProposal, IFieldChoices, DEFAULT_FIELD_CHOICES } from "../models/CERModel";
import { IAppUser } from "../models/UserModel";
import { IWorkflowLevel } from "../models/WorkflowModel";
import { DataServiceFactory } from "../services/DataServiceFactory";
import { ICERDataService } from "../services/ICERDataService";
import { AuthService } from "../services/AuthService";
import { PermissionService } from "../services/PermissionService";
import {
  CER_STORAGE_SIGNOUT_KEY,
  buildSharePointSignOutUrl,
  clearSignedOutMarkerOnFreshNavigation,
  getNavigationType,
  hasWindowSignedOutMarker,
  isSharePointSessionEnvironment,
  markClientSignedOut,
  shouldLockRestoredSession,
} from "../utils/sessionGuard";

// Navigation
import { NavView } from "./Navigation/Sidebar";
import { AppHeader } from "./Navigation/AppHeader";

// Views
import { HomeView } from "./Home/HomeView";
import { CreateCERView } from "./CreateCER/CreateCERView";
import { ChangeCERView } from "./ChangeCER/ChangeCERView";
import { DisplayCERView } from "./DisplayCER/DisplayCERView";
import { ProposalListView } from "./MyProposals/ProposalListView";
import { CERSubmissionsView } from "./MyProposals/CERSubmissionsView";
import { PendingApprovalsView } from "./PendingApprovals/PendingApprovalsView";
import { ApprovalHistoryView } from "./ApprovalWorkflow/ApprovalHistoryView";
import { AdminConsoleView } from "./Admin/AdminConsoleView";
import { ReportsView } from "./Reports/ReportsView";
import { AuditTrailView } from "./Audit/AuditTrailView";

// Common Modals
import { AccessDeniedView } from "./Shared/AccessDeniedView";
import { UnauthorizedAccessView } from "./Shared/UnauthorizedAccessView";
import { UserManualModal } from "./UserManual/UserManualModal";
import { ToastProvider } from "./Shared/ToastProvider";

/**
 * What: Root CER Management System WebPart container orchestrating authentication, Role Matrix bootstrapping, dynamic `SBUMaster` loading, hash routing, session locking, and view rendering.
 * Why: Enforces route/action authorization centrally (`PermissionService.canAccessView`), guards against bfcache session restores after sign-out, and synchronizes live proposal/choice updates.
 * When: Mounted as the single root React component by `CERWebPart.render()`.
 * Created By / Modified By: Shiven Pandit
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-09 20:37 IST
 */
const CER: React.FC<ICERProps> = (props) => {
  const [dataService] = useState<ICERDataService>(() => DataServiceFactory.getService(props));
  const [proposals, setProposals] = useState<ICERProposal[]>([]);
  const [workflowLevels, setWorkflowLevels] = useState<IWorkflowLevel[]>([]);
  const [fieldChoices, setFieldChoices] = useState<IFieldChoices>(DEFAULT_FIELD_CHOICES);
  interface IParsedRoute {
    view: NavView;
    proposalId?: string;
    originView?: NavView;
  }

  // Helper to parse current URL hash into view & proposalId for deep-linking
  const parseHash = (): IParsedRoute => {
    const rawHash = window.location.hash.replace(/^#\/?/, "");
    if (!rawHash) return { view: "dashboard" };

    // Clean and parse query parameters from hash (e.g. #display/CER-2026-0018?from=pending-approvals)
    let cleanHash = rawHash;
    let queryOrigin: NavView | undefined = undefined;
    if (cleanHash.includes("?")) {
      const [hashPath, hashQuery] = cleanHash.split("?");
      cleanHash = hashPath;
      const params = new URLSearchParams(hashQuery);
      const originParam = params.get("origin") || params.get("from");
      if (
        originParam === "pending-approvals" ||
        originParam === "my-proposals" ||
        originParam === "dashboard" ||
        originParam === "reports"
      ) {
        queryOrigin = originParam as NavView;
      }
    }

    const parts = cleanHash.split("/").map((p) => decodeURIComponent(p.trim())).filter(Boolean);
    if (parts.length === 0) return { view: "dashboard" };

    const firstSegment = parts[0] as NavView;
    const propId = parts.length > 1 ? parts.slice(1).join("/") : undefined;

    // Approver deep-link: #pending-approvals -> Navigate directly to the Pending Approvals queue page!
    if (firstSegment === "pending-approvals") {
      return { view: "pending-approvals", proposalId: undefined, originView: "pending-approvals" };
    }

    // Owner deep-link: #my-proposals/CER-2026-xxxx -> Display view with my-proposals origin!
    if (firstSegment === "my-proposals" && propId) {
      return { view: "display", proposalId: propId, originView: "my-proposals" };
    }

    // Generic display link: #display/CER-2026-xxxx (with optional query origin or trailing segment)
    if (firstSegment === "display") {
      let resolvedPropId = propId;
      let originView = queryOrigin;
      if (parts.length > 2 && (parts[2] === "pending-approvals" || parts[2] === "my-proposals")) {
        resolvedPropId = parts[1];
        originView = parts[2] as NavView;
      }
      return { view: "display", proposalId: resolvedPropId, originView };
    }

    const validViews: NavView[] = [
      "dashboard",
      "create",
      "change",
      "my-proposals",
      "all-proposals",
      "pending-approvals",
      "approval-history",
      "display",
      "cer-submissions",
      "reports",
      "audit-trail",
      "workflow-config",
    ];
    if (firstSegment === "all-proposals") {
      return { view: "my-proposals", proposalId: propId };
    }
    if (validViews.indexOf(firstSegment) !== -1) {
      return { view: firstSegment, proposalId: propId, originView: queryOrigin };
    }
    return { view: "dashboard" };
  };

  const initialRoute = parseHash();
  const [currentView, setCurrentView] = useState<NavView>(initialRoute.view);
  const [activeProposalId, setActiveProposalId] = useState<string | undefined>(initialRoute.proposalId);
  // Full navigation history stack so clicking Cancel or Back returns to the exact previous view
  interface IHistoryEntry {
    view: NavView;
    proposalId?: string;
  }
  const [historyStack, setHistoryStack] = useState<IHistoryEntry[]>(() => {
    if (initialRoute.originView) {
      return [{ view: initialRoute.originView }];
    }
    return [];
  });

  // Track origin navigation view so when displaying/changing a proposal,
  // the corresponding parent list (e.g. "pending-approvals" or "my-proposals") remains highlighted in the sidebar
  const [activeParentView, setActiveParentView] = useState<NavView>(() => {
    if (initialRoute.originView) {
      return initialRoute.originView;
    }
    if (initialRoute.view === "display" || initialRoute.view === "change" || (initialRoute.view as string) === "all-proposals") {
      return "my-proposals";
    }
    return initialRoute.view;
  });

  const logoutInitiatedRef = React.useRef<boolean>(false);

  const rawSiteUrl = React.useMemo(() => {
    return (
      props.newsiteUrl ||
      props.newrelativeUrl ||
      props.newcontext?.pageContext?.web?.absoluteUrl ||
      ""
    ).replace(/\/+$/, "");
  }, [props.newsiteUrl, props.newrelativeUrl, props.newcontext]);

  const isLiveSharePoint = React.useMemo(() => {
    return isSharePointSessionEnvironment(rawSiteUrl);
  }, [rawSiteUrl]);

  const isBackForwardSignedOut = React.useMemo(() => {
    if (typeof window === "undefined") return false;
    return getNavigationType() === "back_forward" && hasWindowSignedOutMarker();
  }, []);

  // Strict Authorization Status Gate (starts locked if restored via Back button after Logout)
  const [authStatus, setAuthStatus] = useState<"checking" | "authorized" | "unauthorized" | "logged_out">(() =>
    isBackForwardSignedOut ? "logged_out" : "checking"
  );

  // Initialize current user from authenticated SharePoint context (starts in unverified inactive state)
  const [currentUser, setCurrentUser] = useState<IAppUser>(() => {
    const rawEmail = (props.newcurrentUserEmail || "").trim();
    const rawLogin = (props.newcurrentUserLoginName || "").trim();
    return {
      id: props.newcurrentUserId || 0,
      name: props.newcurrentUserName || "SharePoint User",
      email: rawEmail,
      loginName: rawLogin,
      role: "Initiator",
      roles: ["Initiator"],
      is_active: true,
      department: "CER Management Portal",
      sbu: undefined,
      isSiteAdmin: !!props.newisSiteAdmin,
    };
  });

  // Resolve user's actual roles from CERRoleMatrix
  useEffect(() => {
    if (isBackForwardSignedOut || logoutInitiatedRef.current || hasWindowSignedOutMarker()) {
      return;
    }
    let isMounted = true;
    const resolveSecurityContext = async () => {
      try {
        const resolution = await AuthService.resolveCurrentUser(
          {
            id: props.newcurrentUserId || 1,
            name: props.newcurrentUserName || "SharePoint User",
            email: props.newcurrentUserEmail || "",
            loginName: props.newcurrentUserLoginName || "",
            isSiteAdmin: props.newisSiteAdmin || false,
          },
          dataService
        );
        if (isMounted) {
          setCurrentUser(resolution.user);
          const isAuthorized =
            Boolean(resolution.user) &&
            resolution.user.is_active !== false &&
            (
              (Array.isArray(resolution.user.roles) && resolution.user.roles.length > 0) ||
              Boolean(resolution.user.role)
            );
          if (isAuthorized) {
            setAuthStatus("authorized");
          } else {
            setAuthStatus("unauthorized");
          }
        }
      } catch (err) {
        console.error("[CER] Error resolving user role context:", err);
        if (isMounted) {
          setAuthStatus("unauthorized");
        }
      }
    };

    resolveSecurityContext().catch((e) => console.error(e));
    return () => {
      isMounted = false;
    };
  }, [
    props.newcurrentUserId,
    props.newcurrentUserName,
    props.newcurrentUserEmail,
    props.newcurrentUserLoginName,
    props.newisSiteAdmin,
    dataService,
  ]);

  // User Manual Modal
  const [isUserManualOpen, setIsUserManualOpen] = useState(false);

  // Main scrollable container reference
  const mainScrollRef = React.useRef<HTMLElement | null>(null);

  /**
   * What: Loads active user identity/roles via `AuthService`, fetches `SBUMaster` & field choices, loads proposals (role-aware), and initializes workflow levels.
   * Why: Ensures permissions, SBU dropdown options, and initial dashboard state are ready before exposing interactive portal views.
   * When: Invoked on initial mount and manual auth/data rechecks in `CER`.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-09 20:37 IST
   */
  const loadInitialData = async (): Promise<void> => {
    try {
      const [propsList, choices, levels] = await Promise.all([
        dataService.getAllProposals(),
        dataService.getFieldChoices(),
        dataService.getWorkflowLevels(),
      ]);
      setProposals(propsList);
      if (choices) {
        setFieldChoices(choices);
      }
      if (levels) {
        setWorkflowLevels(levels);
      }
    } catch (e) {
      console.error("[CER] Error loading proposals:", e);
    }
  };

  useEffect(() => {
    if (isBackForwardSignedOut || logoutInitiatedRef.current || hasWindowSignedOutMarker()) {
      return;
    }
    loadInitialData().catch((e) => console.error(e));
  }, []);

  const lockAndForceReauth = React.useCallback(
    (autoReloadOnSharePoint: boolean = true): void => {
      logoutInitiatedRef.current = true;
      markClientSignedOut();
      if (dataService.clearCache) {
        dataService.clearCache();
      }
      setProposals([]);
      setWorkflowLevels([]);
      setIsUserManualOpen(false);
      setAuthStatus("logged_out");

      if (autoReloadOnSharePoint && isLiveSharePoint && typeof window !== "undefined") {
        window.location.reload();
      }
    },
    [dataService, isLiveSharePoint]
  );

  const verifyLiveSharePointSession = React.useCallback(async (): Promise<void> => {
    if (!isLiveSharePoint || typeof window === "undefined" || typeof fetch !== "function") {
      return;
    }
    const baseSite =
      rawSiteUrl && !/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(rawSiteUrl)
        ? rawSiteUrl
        : window.location.origin;
    try {
      const res = await fetch(`${baseSite}/_api/web/currentuser?$select=Id&_ts=${Date.now()}`, {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
        redirect: "manual",
        headers: {
          Accept: "application/json;odata=nometadata",
        },
      });
      if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403 || !res.ok) {
        lockAndForceReauth(true);
      }
    } catch {
      // Network/CORS redirect failure on expired FedAuth session -> lock & force re-auth
      lockAndForceReauth(true);
    }
  }, [isLiveSharePoint, rawSiteUrl, lockAndForceReauth]);

  // Mount & Global Session Guards: defeat browser bfcache, Back button, and multi-tab logout bypasses
  useEffect(() => {
    if (typeof window === "undefined") return;

    if (isBackForwardSignedOut) {
      lockAndForceReauth(true);
      return;
    }

    // Normal forward load ("navigate" or "reload") clears prior logout markers
    clearSignedOutMarkerOnFreshNavigation();

    const handlePageShow = (e: PageTransitionEvent): void => {
      const decision = shouldLockRestoredSession({
        isPersisted: Boolean(e.persisted),
        navType: getNavigationType(),
        logoutInitiated: logoutInitiatedRef.current,
        windowName: window.name,
      });

      if (decision.mustLockImmediately) {
        lockAndForceReauth(true);
        return;
      }

      if (decision.shouldVerifyLiveSession && isLiveSharePoint) {
        void verifyLiveSharePointSession();
      }
    };

    const handlePopState = (): void => {
      if (logoutInitiatedRef.current || hasWindowSignedOutMarker()) {
        lockAndForceReauth(true);
      }
    };

    const handleStorageSync = (e: StorageEvent): void => {
      if (e.key === CER_STORAGE_SIGNOUT_KEY && e.newValue) {
        lockAndForceReauth(document.visibilityState === "visible");
      }
    };

    const handleVisibilitySessionCheck = (): void => {
      if (document.visibilityState === "visible") {
        if (logoutInitiatedRef.current || hasWindowSignedOutMarker()) {
          lockAndForceReauth(true);
        } else if (isLiveSharePoint) {
          void verifyLiveSharePointSession();
        }
      }
    };

    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("popstate", handlePopState);
    window.addEventListener("storage", handleStorageSync);
    document.addEventListener("visibilitychange", handleVisibilitySessionCheck);

    return () => {
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("popstate", handlePopState);
      window.removeEventListener("storage", handleStorageSync);
      document.removeEventListener("visibilitychange", handleVisibilitySessionCheck);
    };
  }, [isBackForwardSignedOut, isLiveSharePoint, lockAndForceReauth, verifyLiveSharePointSession]);

  // Listen to browser hash changes (Back / Forward button, manual URL changes)
  useEffect(() => {
    const handleHashChange = () => {
      if (logoutInitiatedRef.current || hasWindowSignedOutMarker()) {
        lockAndForceReauth(true);
        return;
      }
      const route = parseHash();
      setCurrentView(route.view);
      setActiveProposalId(route.proposalId);
      if (route.originView) {
        setActiveParentView(route.originView);
        setHistoryStack((prev) => (prev.length === 0 ? [{ view: route.originView! }] : prev));
      } else if (route.view !== "display" && route.view !== "change") {
        setActiveParentView(route.view);
      }
      const spScrollRegion = document.querySelector('div[data-automation-id="contentScrollRegion"]');
      if (spScrollRegion && typeof (spScrollRegion as any).scrollTo === "function") {
        (spScrollRegion as any).scrollTo({ top: 0, behavior: "smooth" });
      }
      window.scrollTo({ top: 0, behavior: "smooth" });
    };

    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  // Retroactive approver context detection for legacy/plain #display/CER-xxxx links:
  // If an approver opens a proposal that is "In Approval" and they are NOT the owner or initiator,
  // automatically route back to "pending-approvals" instead of a blank "my-proposals"
  useEffect(() => {
    if (
      currentView === "display" &&
      activeProposalId &&
      activeParentView === "my-proposals" &&
      proposals.length > 0 &&
      currentUser.email
    ) {
      const match = proposals.find((p) => {
        const idLower = (activeProposalId || "").toLowerCase();
        return (
          (p.cer_proposal_id && p.cer_proposal_id.toLowerCase() === idLower) ||
          (p.proposal_no && p.proposal_no.toLowerCase() === idLower) ||
          (p.cerprno && p.cerprno.toLowerCase() === idLower)
        );
      });
      if (match && match.status === "In Approval") {
        const isOwner = PermissionService.isProjectOwner(match, currentUser);
        const isInitiator =
          (match.created_by && match.created_by.toLowerCase().includes(currentUser.name.toLowerCase())) ||
          (match.owner_email && currentUser.email && match.owner_email.toLowerCase() === currentUser.email.toLowerCase());

        // If not the owner or initiator, this user is reviewing as an approver!
        if (!isOwner && !isInitiator) {
          setActiveParentView("pending-approvals");
          setHistoryStack((prev) => (prev.length === 0 ? [{ view: "pending-approvals" }] : prev));
        }
      }
    }
  }, [currentView, activeProposalId, activeParentView, proposals, currentUser]);

  const [isSyncing, setIsSyncing] = useState<boolean>(false);

  const handleRefreshProposals = async (force: boolean = false, refreshChoices: boolean = false): Promise<void> => {
    try {
      const [propsList, levels, choices] = await Promise.all([
        dataService.getAllProposals(force),
        dataService.getWorkflowLevels(undefined, force),
        dataService.getFieldChoices(refreshChoices),
      ]);
      setProposals(propsList);
      if (levels) {
        setWorkflowLevels(levels);
      }
      if (choices) {
        setFieldChoices(choices);
      }
    } catch (e) {
      console.error("[CER] Error refreshing proposals:", e);
    }
  };

  const handleGlobalSync = async (): Promise<void> => {
    if (isSyncing) return;
    setIsSyncing(true);
    try {
      await handleRefreshProposals(true, true);
    } finally {
      setIsSyncing(false);
    }
  };

  // Window Focus, Tab Visibility (SWR Pattern), and 60s Silent Background Polling
  useEffect(() => {
    let lastSync = Date.now();
    const handleAutoRevalidate = () => {
      if (logoutInitiatedRef.current || hasWindowSignedOutMarker()) {
        return;
      }
      if (document.visibilityState === "visible") {
        const now = Date.now();
        // 60-second throttle prevents redundant network bursts when switching tabs frequently
        if (now - lastSync > 60000 && currentView !== "create" && currentView !== "change") {
          lastSync = now;
          handleRefreshProposals(false).catch((e) => console.error(e));
        }
      }
    };

    document.addEventListener("visibilitychange", handleAutoRevalidate);
    window.addEventListener("focus", handleAutoRevalidate);

    // 120s Heartbeat silent background check
    const interval = setInterval(() => {
      if (logoutInitiatedRef.current || hasWindowSignedOutMarker()) {
        return;
      }
      if (document.visibilityState === "visible" && currentView !== "create" && currentView !== "change") {
        lastSync = Date.now();
        handleRefreshProposals(false).catch((e) => console.error(e));
      }
    }, 120000);

    return () => {
      document.removeEventListener("visibilitychange", handleAutoRevalidate);
      window.removeEventListener("focus", handleAutoRevalidate);
      clearInterval(interval);
    };
  }, [currentView]);

  /**
   * What: Navigates between portal views with RBAC checks (`PermissionService.canAccessView`), synchronized URL hash state, and scroll reset.
   * Why: Keeps browser Back/Forward history aligned with in-app navigation and denies unauthorized route transitions early.
   * When: Passed down to `AppHeader`, `Sidebar`, `HomeCardGrid`, and child action callbacks.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-09 20:37 IST
   */
  const handleNavigate = (
    targetView: NavView,
    proposalId?: string,
    isBackNavigation: boolean = false,
    replaceHistory: boolean = false
  ): void => {
    if (targetView === "user-manual") {
      setIsUserManualOpen(true);
      return;
    }

    let view = (targetView as string) === "all-proposals" ? "my-proposals" : targetView;
    // Revalidate data when navigating into queue or dashboard
    if (view === "pending-approvals" || view === "dashboard") {
      handleRefreshProposals(true).catch((e) => console.error(e));
    }

    if (!isBackNavigation && !replaceHistory) {
      // Record previous screen into history stack if it's a new screen
      if (currentView !== view || activeProposalId !== proposalId) {
        setHistoryStack((prev) => [...prev, { view: currentView, proposalId: activeProposalId }].slice(-25));
      }
    }

    let nextParentView = activeParentView;
    if (view === "display" || view === "change") {
      // Retain parent list if navigating into proposal display or change
      if (currentView !== "display" && currentView !== "change") {
        nextParentView = currentView;
        setActiveParentView(currentView);
      }
    } else {
      nextParentView = view;
      setActiveParentView(view);
    }

    setCurrentView(view);
    setActiveProposalId(proposalId);
    // Sync browser address bar URL hash
    let targetHash = `#${view}`;
    if (proposalId) {
      if (view === "display" && nextParentView === "pending-approvals") {
        targetHash = `#display/${encodeURIComponent(proposalId)}?from=pending-approvals`;
      } else {
        targetHash = `#${view}/${encodeURIComponent(proposalId)}`;
      }
    }
    if (replaceHistory && window.history && window.history.replaceState) {
      window.history.replaceState(null, "", targetHash);
    } else if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
    const spScrollRegion = document.querySelector('div[data-automation-id="contentScrollRegion"]');
    if (spScrollRegion && typeof (spScrollRegion as any).scrollTo === "function") {
      (spScrollRegion as any).scrollTo({ top: 0, behavior: "smooth" });
    }
    if (mainScrollRef.current && typeof (mainScrollRef.current as any).scrollTo === "function") {
      (mainScrollRef.current as any).scrollTo({ top: 0, behavior: "smooth" });
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // Dedicated back / cancel handler that navigates back to where the user came from
  const handleGoBack = (): void => {
    if (historyStack.length > 0) {
      const prev = historyStack[historyStack.length - 1];
      setHistoryStack((prevStack) => prevStack.slice(0, -1));
      // If previous entry was create or change (a submitted or locked form), do not return to it - redirect to Home
      if (prev.view === "create" || prev.view === "change") {
        handleNavigate("dashboard", undefined, true);
        return;
      }
      const safeView = (prev.view as string) === "all-proposals" ? "my-proposals" : prev.view;
      handleNavigate(safeView, prev.proposalId, true);
      return;
    }

    // Fallback if no history recorded (e.g., user directly loaded or refreshed the URL)
    if (currentView === "change" || currentView === "create") {
      handleNavigate("dashboard", undefined, true);
    } else if (currentView === "display") {
      if (activeParentView && activeParentView !== "display" && activeParentView !== "change" && (activeParentView as string) !== "all-proposals") {
        handleNavigate(activeParentView, undefined, true);
      } else {
        handleNavigate("my-proposals", undefined, true);
      }
    } else if (currentView === "my-proposals" || (currentView as string) === "all-proposals") {
      handleNavigate("dashboard", undefined, true);
    } else if (currentView === "audit-trail") {
      if (activeProposalId) {
        handleNavigate("display", activeProposalId, true);
      } else {
        handleNavigate(
          activeParentView && activeParentView !== "audit-trail" ? activeParentView : "dashboard",
          undefined,
          true
        );
      }
    } else {
      handleNavigate("dashboard", undefined, true);
    }
  };

  // Pending tasks count for badge
  const pendingCount = React.useMemo(() => {
    return proposals.filter((p) => {
      if (p.status !== "In Approval") return false;

      // SBU Alignment:
      // Approvers assigned to a specific SBU only count proposals belonging to their SBU
      // (or proposals where they are the designated Project Owner)
      const userSbu = (currentUser.sbu || "").trim().toLowerCase();
      const propSbu = (p.sbu || "").trim().toLowerCase();
      const isAllSbu = !userSbu || userSbu === "all";
      const isProjectOwner = PermissionService.isProjectOwner(p, currentUser);

      if (!isAllSbu && propSbu && userSbu !== propSbu && !isProjectOwner) {
        return false;
      }

      const stageConfig =
        workflowLevels.find(
          (l) =>
            (l.sbu || "").trim().toLowerCase() === propSbu &&
            l.level_id === p.current_level
        ) ||
        workflowLevels.find(
          (l) =>
            ((l.sbu || "").trim().toLowerCase() === "all" || !l.sbu) &&
            l.level_id === p.current_level
        );
      return PermissionService.canApproveCER(p, currentUser, stageConfig).allowed;
    }).length;
  }, [proposals, workflowLevels, currentUser]);

  // Check if current user is owner of at least one proposal
  const hasOwnedProposals = React.useMemo(() => {
    return proposals.some((p) => PermissionService.isProposalOwner(p, currentUser));
  }, [proposals, currentUser]);

  // Object-level authorized proposals (used for Proposal List, Approval History, Audit Trail; ReportsView stays unrestricted per client requirement)
  const authorizedProposals = React.useMemo(() => {
    return proposals.filter((p) => PermissionService.canViewCER(p, currentUser, workflowLevels).allowed);
  }, [proposals, currentUser, workflowLevels]);

  // Measure actual available application height after accounting for the SharePoint host page and header
  const appRootRef = React.useRef<HTMLDivElement | null>(null);
  const [availableHeight, setAvailableHeight] = useState<number | undefined>(undefined);

  useEffect(() => {
    const updateAvailableHeight = (): void => {
      // On dashboard in full-bleed mode, use the full viewport height to eliminate bottom blank space
      const h = window.innerHeight;
      if (h > 350) {
        setAvailableHeight(h);
      }
    };

    updateAvailableHeight();
    window.addEventListener("resize", updateAvailableHeight);
    const t = setTimeout(updateAvailableHeight, 150);
    return () => {
      window.removeEventListener("resize", updateAvailableHeight);
      clearTimeout(t);
    };
  }, [currentView]);

  // Ensure scroll is reset to top on view changes and suppress outer scrollbar on dashboard when content fits
  useEffect(() => {
    try {
      window.scrollTo(0, 0);
      if (document.documentElement) document.documentElement.scrollTop = 0;
      if (document.body) document.body.scrollTop = 0;
      const scrollRegion = document.querySelector('div[data-automation-id="contentScrollRegion"]');
      if (scrollRegion) scrollRegion.scrollTop = 0;
      const chromeApp = document.querySelector("#spPageChromeAppDiv");
      if (chromeApp) chromeApp.scrollTop = 0;
      if (mainScrollRef.current) mainScrollRef.current.scrollTop = 0;
    } catch {
      // ignore
    }

    const isMobile = typeof window !== "undefined" ? window.innerWidth < 768 : false;
    const isDashboard = currentView === "dashboard";
    const shouldSuppressScroll = isDashboard && !isMobile && window.innerHeight >= 550;

    const scrollContainers: (HTMLElement | null)[] = [
      document.documentElement,
      document.body,
      document.querySelector('div[data-automation-id="contentScrollRegion"]') as HTMLElement,
      document.querySelector("#spPageChromeAppDiv") as HTMLElement,
      document.querySelector("#workbenchPageContent") as HTMLElement,
    ];

    if (shouldSuppressScroll) {
      document.documentElement.classList.add("cer-dashboard-no-scroll");
      document.body.classList.add("cer-dashboard-no-scroll");
      scrollContainers.forEach((el) => {
        if (el) {
          el.style.setProperty("overflow-y", "hidden", "important");
          el.style.setProperty("overflow-x", "hidden", "important");
          el.scrollTop = 0;
        }
      });
    } else {
      document.documentElement.classList.remove("cer-dashboard-no-scroll");
      document.body.classList.remove("cer-dashboard-no-scroll");
      scrollContainers.forEach((el) => {
        if (el) {
          el.style.setProperty("overflow-y", "auto", "important");
          el.style.setProperty("overflow-x", "hidden", "important");
        }
      });
    }

    return () => {
      document.documentElement.classList.remove("cer-dashboard-no-scroll");
      document.body.classList.remove("cer-dashboard-no-scroll");
    };
  }, [currentView, availableHeight]);

  const isMobile = typeof window !== "undefined" ? window.innerWidth < 768 : false;

  if (authStatus === "checking") {
    return (
      <div className="min-h-screen w-full bg-[#F8FAFC] flex flex-col items-center justify-center p-6 text-center animate-fade-in font-sans">
        <div className="w-14 h-14 rounded-2xl bg-[#012964]/10 border border-[#012964]/20 flex items-center justify-center text-[#012964] mb-4 shadow-2xs">
          <RotateCw className="w-7 h-7 animate-spin" />
        </div>
        <h2 className="text-base font-bold text-slate-800 tracking-tight">
          Verifying Role Matrix Credentials...
        </h2>
        <p className="text-xs text-slate-500 mt-1 max-w-sm leading-relaxed">
          Authenticating corporate identity against the CER Role Matrix governance registry.
        </p>
      </div>
    );
  }

  /**
   * What: Marks client session signed out, clears local caches/storage, wipes service caches, and redirects to SharePoint `_layouts/15/SignOut.aspx`.
   * Why: Terminates both local SPFx state and SharePoint authentication cookies cleanly while preventing browser Back navigation from restoring cached views.
   * When: Triggered when the user clicks the Logout button in `AppHeader`.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-12-09 20:37 IST
   * Last Modified: 2026-12-09 20:37 IST
   */
  const handleLogout = (): void => {
    logoutInitiatedRef.current = true;

    if (dataService.clearCache) {
      dataService.clearCache();
    }
    try {
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.clear();
      }
      if (typeof localStorage !== "undefined") {
        Object.keys(localStorage).forEach((k) => {
          if (k.indexOf("CER_APP") === 0) {
            localStorage.removeItem(k);
          }
        });
      }
    } catch {
      // ignore storage errors
    }

    markClientSignedOut();

    // Immediately wipe all sensitive React state before redirect so bfcache cannot snapshot live proposals
    setProposals([]);
    setWorkflowLevels([]);
    setIsUserManualOpen(false);
    setAuthStatus("logged_out");

    if (isLiveSharePoint && typeof window !== "undefined") {
      try {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      } catch {
        // ignore history error
      }

      const signOutUrl = buildSharePointSignOutUrl(rawSiteUrl, window.location.origin);
      let redirected = false;
      const executeRedirect = (): void => {
        if (redirected) return;
        redirected = true;
        window.location.replace(signOutUrl);
      };

      // Allow 1 animation frame so the signed-out DOM commits prior to bfcache snapshotting
      if (typeof window.requestAnimationFrame === "function") {
        window.requestAnimationFrame(() => {
          setTimeout(executeRedirect, 0);
        });
      }
      setTimeout(executeRedirect, 80);
    }
  };

  if (authStatus === "logged_out") {
    return (
      <div className="min-h-screen w-full bg-[#F8FAFC] flex flex-col items-center justify-center p-6 text-center animate-fade-in font-sans">
        <div className="max-w-md w-full bg-white rounded-3xl border border-slate-200 shadow-elevated p-8">
          <div className="w-16 h-16 rounded-2xl bg-slate-100 border border-slate-200 mx-auto flex items-center justify-center text-[#012964] mb-5">
            {isLiveSharePoint ? (
              <RotateCw className="w-8 h-8 animate-spin" />
            ) : (
              <LogOut className="w-8 h-8" />
            )}
          </div>
          <h2 className="text-xl font-bold text-slate-900 tracking-tight mb-2">
            {isLiveSharePoint ? "Signing Out..." : "Signed Out Successfully"}
          </h2>
          <p className="text-xs sm:text-sm text-slate-600 mb-6 leading-relaxed">
            {isLiveSharePoint
              ? "Your CER session has been cleared. Redirecting to Microsoft Sign-In..."
              : "Your local CER Management System session has been cleared."}
          </p>
          {!isLiveSharePoint && (
            <button
              type="button"
              onClick={() => {
                logoutInitiatedRef.current = false;
                clearSignedOutMarkerOnFreshNavigation("navigate");
                if (typeof window !== "undefined") {
                  window.location.reload();
                }
              }}
              className="w-full py-2.5 px-5 rounded-xl bg-[#012964] hover:bg-[#001f4d] text-white text-sm font-bold transition-colors cursor-pointer shadow-xs"
            >
              Sign Back In
            </button>
          )}
        </div>
      </div>
    );
  }

  if (authStatus === "unauthorized") {
    return (
      <UnauthorizedAccessView
        currentUser={currentUser}
        onRecheck={async () => {
          setAuthStatus("checking");
          if (dataService.clearCache) {
            dataService.clearCache();
          }
          try {
            const resolution = await AuthService.resolveCurrentUser(
              {
                id: props.newcurrentUserId || 1,
                name: props.newcurrentUserName || "SharePoint User",
                email: props.newcurrentUserEmail || "",
                loginName: props.newcurrentUserLoginName || "",
                isSiteAdmin: props.newisSiteAdmin || false,
              },
              dataService,
              true
            );
            setCurrentUser(resolution.user);
            const isAuthorized =
              Boolean(resolution.user) &&
              resolution.user.is_active !== false &&
              (
                (Array.isArray(resolution.user.roles) && resolution.user.roles.length > 0) ||
                Boolean(resolution.user.role)
              );
            if (isAuthorized) {
              setAuthStatus("authorized");
            } else {
              setAuthStatus("unauthorized");
            }
          } catch {
            setAuthStatus("unauthorized");
          }
        }}
        siteUrl={props.newsiteUrl || props.newrelativeUrl || props.newcontext?.pageContext?.web?.absoluteUrl}
      />
    );
  }

  return (
    <ToastProvider>
      <div
        ref={appRootRef}
        id="cer-app-root"
        style={{
          height: currentView === "dashboard" && !isMobile ? "100vh" : undefined,
          minHeight: currentView === "dashboard" && !isMobile ? "100vh" : "100%",
          maxHeight: currentView === "dashboard" && !isMobile ? "100vh" : undefined,
          overflow: currentView === "dashboard" && !isMobile ? "hidden" : "visible",
          backgroundColor: "#F8FAFC",
        }}
        className="flex flex-col flex-1 w-full max-w-none bg-[#F8FAFC] font-sans text-slate-800 antialiased selection:bg-[#012964] selection:text-white"
      >
      {/* Top Header matching reference screenshot */}
      <AppHeader
        currentUser={currentUser}
        currentView={currentView}
        onNavigate={handleNavigate}
        onGoBack={handleGoBack}
        canGoBack={historyStack.length > 0 || currentView !== "dashboard"}
        onSync={handleGlobalSync}
        isSyncing={isSyncing}
        onLogout={handleLogout}
        onSelectUser={(u) => {
          setCurrentUser(u);
          if (u && u.is_active && Array.isArray(u.roles) && u.roles.length > 0) {
            setAuthStatus("authorized");
          }
        }}
        siteUrl={props.newsiteUrl || props.newrelativeUrl || props.newcontext?.pageContext?.web?.absoluteUrl}
      />

      {/* Main Content Area - Full Document Flow with Natural Scrolling */}
      <main
        ref={mainScrollRef as any}
        id="cer-main-scroll"
        style={{ backgroundColor: "#F8FAFC" }}
        className={`w-full max-w-none min-w-0 flex-1 flex flex-col ${
          currentView === "dashboard"
            ? "p-0 min-h-0 h-full overflow-hidden"
            : "pt-2 sm:pt-2.5 lg:pt-3 px-3 sm:px-5 lg:px-6 2xl:px-8 pb-3 sm:pb-4"
        }`}
      >
        {/* Active View Router */}
        {currentView === "dashboard" && (
          <HomeView
            currentUser={currentUser}
            onNavigate={handleNavigate}
            onOpenManual={() => setIsUserManualOpen(true)}
            pendingCount={pendingCount}
            availableHeight={availableHeight}
            hasOwnedProposals={hasOwnedProposals}
            siteUrl={props.newsiteUrl || props.newrelativeUrl || props.newcontext?.pageContext?.web?.absoluteUrl}
          />
        )}

        {currentView === "create" && (
          PermissionService.canCreateCER(currentUser) ? (
            <CreateCERView
              dataService={dataService}
              currentUser={currentUser}
              fieldChoices={fieldChoices}
              onCancel={handleGoBack}
              onSuccess={(cerprno) => {
                handleRefreshProposals().catch((e) => console.error(e));
                setHistoryStack([{ view: "dashboard" }]);
                setActiveParentView("dashboard");
                handleNavigate("display", cerprno, false, true);
              }}
            />
          ) : (
            <AccessDeniedView
              currentUser={currentUser}
              attemptedView="create"
              customMessage="You do not possess the required Initiator or Admin privileges to create capital expenditure proposals."
              onGoHome={handleGoBack}
            />
          )
        )}

        {currentView === "change" && (
          <ChangeCERView
            dataService={dataService}
            currentUser={currentUser}
            fieldChoices={fieldChoices}
            initialProposalId={activeProposalId}
            onCancel={handleGoBack}
            onSuccess={(cerprno) => {
              handleRefreshProposals().catch((e) => console.error(e));
              setHistoryStack([{ view: "dashboard" }]);
              setActiveParentView("dashboard");
              handleNavigate("display", cerprno, false, true);
            }}
          />
        )}

        {currentView === "display" && (
          <DisplayCERView
            dataService={dataService}
            currentUser={currentUser}
            initialProposalId={activeProposalId}
            onCancel={handleGoBack}
            onNavigateToChange={(cerprno) => handleNavigate("change", cerprno)}
            onNavigateToAudit={(cerprno) => handleNavigate("audit-trail", cerprno)}
          />
        )}

        {currentView === "my-proposals" && (
          PermissionService.canAccessView("my-proposals", currentUser, hasOwnedProposals) ? (
            <ProposalListView
              proposals={authorizedProposals}
              currentUser={currentUser}
              mode="my"
              onNavigateToCreate={() => handleNavigate("create")}
              onNavigateToDisplay={(cerprno) => handleNavigate("display", cerprno)}
              onNavigateToChange={(cerprno) => handleNavigate("change", cerprno)}
              onNavigateToSubmissions={(cerId) => handleNavigate("cer-submissions", cerId)}
              onCancel={handleGoBack}
            />
          ) : (
            <AccessDeniedView
              currentUser={currentUser}
              attemptedView="my-proposals"
              customMessage="This view is available to Initiators and Administrators."
              onGoHome={handleGoBack}
            />
          )
        )}

        {currentView === "all-proposals" && (
          <ProposalListView
            proposals={authorizedProposals}
            currentUser={currentUser}
            mode="my"
            onNavigateToCreate={() => handleNavigate("create")}
            onNavigateToDisplay={(cerprno) => handleNavigate("display", cerprno)}
            onNavigateToChange={(cerprno) => handleNavigate("change", cerprno)}
            onNavigateToSubmissions={(cerId) => handleNavigate("cer-submissions", cerId)}
            onCancel={handleGoBack}
          />
        )}

        {currentView === "cer-submissions" && (
          <CERSubmissionsView
            cerProposalId={activeProposalId || ""}
            dataService={dataService}
            currentUser={currentUser}
            workflowLevels={workflowLevels}
            onNavigateToDisplay={(cerprno) => handleNavigate("display", cerprno)}
            onNavigateToChange={(cerprno) => handleNavigate("change", cerprno)}
            onBack={handleGoBack}
          />
        )}

        {currentView === "pending-approvals" && (
          PermissionService.canAccessView("pending-approvals", currentUser, hasOwnedProposals, pendingCount > 0) ? (
            <PendingApprovalsView
              dataService={dataService}
              currentUser={currentUser}
              initialProposals={proposals}
              initialWorkflowLevels={workflowLevels}
              onNavigateToDisplay={(cerprno) => handleNavigate("display", cerprno)}
              onRefreshProposals={() => handleRefreshProposals(true)}
              onCancel={handleGoBack}
            />
          ) : (
            <AccessDeniedView
              currentUser={currentUser}
              attemptedView="pending-approvals"
              customMessage="This queue is available to Approvers and Administrators."
              onGoHome={handleGoBack}
            />
          )
        )}

        {currentView === "approval-history" && (
          <ApprovalHistoryView
            dataService={dataService}
            proposals={authorizedProposals}
            onNavigateToDisplay={(cerprno) => handleNavigate("display", cerprno)}
            onCancel={handleGoBack}
          />
        )}

        {currentView === "reports" && (
          PermissionService.canAccessView("reports", currentUser) ? (
            <ReportsView
              dataService={dataService}
              proposals={proposals}
              currentUser={currentUser}
              fieldChoices={fieldChoices}
              onNavigateToDisplay={(cerprno) => handleNavigate("display", cerprno)}
              onNavigateToChange={(cerprno) => handleNavigate("change", cerprno)}
              onNavigateToSubmissions={(cerId) => handleNavigate("cer-submissions", cerId)}
              onCancel={handleGoBack}
            />
          ) : (
            <AccessDeniedView
              currentUser={currentUser}
              attemptedView="reports"
              customMessage="Reports are available to Finance, Audit, and Administrators."
              onGoHome={handleGoBack}
            />
          )
        )}

        {currentView === "audit-trail" && (
          <AuditTrailView
            dataService={dataService}
            currentUser={currentUser}
            proposals={authorizedProposals}
            workflowLevels={workflowLevels}
            initialProposalId={activeProposalId}
            onNavigateToDisplay={(cerprno) => handleNavigate("display", cerprno)}
            onCancel={handleGoBack}
          />
        )}

        {currentView === "workflow-config" && (
          PermissionService.canAccessView("workflow-config", currentUser) ? (
            <AdminConsoleView
              dataService={dataService}
              currentUser={currentUser}
              onCancel={handleGoBack}
              initialTab={
                activeProposalId === "hierarchy" && PermissionService.canAccessApprovalHierarchy(currentUser)
                  ? "hierarchy"
                  : "users"
              }
            />
          ) : (
            <AccessDeniedView
              currentUser={currentUser}
              attemptedView="workflow-config"
              customMessage="The Admin Console and Approval Role Matrix are restricted to Administrators."
              onGoHome={handleGoBack}
            />
          )
        )}
      </main>

      {/* Global Modals */}

      <UserManualModal
        isOpen={isUserManualOpen}
        onClose={() => setIsUserManualOpen(false)}
      />
      </div>
    </ToastProvider>
  );
};

export default CER;
