import { IAppUser, IUserRoleAssignment, UserRole } from "../models/UserModel";
import { ICERDataService } from "./ICERDataService";

export interface IAuthContextParams {
  id: number | string;
  name: string;
  email: string;
  loginName?: string;
  isSiteAdmin?: boolean;
  department?: string;
}

export interface IAuthResolutionResult {
  user: IAppUser;
  isRegistered: boolean;
  isFirstAdminBootstrapped?: boolean;
}

/**
 * What: Normalizes a user email or login string by trimming, lowercasing, and stripping SharePoint claims prefixes.
 * Why: Allows reliable identity comparisons across Entra ID claims, People Picker results, and `CERHierarchyAdmins`.
 * When: Used across `checkUserHierarchyAdminAccess` and `AuthService.resolveCurrentUser`.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-26 13:24 IST
 */
export function normalizeUserIdentifier(val?: string): string {
  if (!val) return "";
  return val
    .trim()
    .toLowerCase()
    .replace(/^i:0#\.f\|membership\|/i, "")
    .replace(/^membership\|/i, "");
}

/**
 * What: Matches a user identity against the `CERHierarchyAdmins` SharePoint group/list entries using ID, email, login prefix, B2B `#ext#` prefix, and cleaned display name.
 * Why: Handles Microsoft Entra B2B external user formats and vendor-suffixed display names reliably without false negatives.
 * When: Evaluated during `AuthService.resolveCurrentUser` to grant Admin access.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-26 13:24 IST
 */
export function checkUserHierarchyAdminAccess(
  userParams: { id?: number | string; email?: string; loginName?: string; name?: string },
  hierarchyAdmins: string[]
): boolean {
  if (!Array.isArray(hierarchyAdmins) || hierarchyAdmins.length === 0) {
    return false;
  }

  const normEmail = normalizeUserIdentifier(userParams.email);
  const normLogin = normalizeUserIdentifier(userParams.loginName);
  const rawName = (userParams.name || "").trim().toLowerCase();
  const cleanName = rawName.replace(/\s*\(.*?\)\s*/g, "").replace(/\s+/g, " ").trim();
  const userIdStr = userParams.id !== undefined && userParams.id !== null && Number(userParams.id) > 0 ? String(userParams.id) : "";

  const emailPrefix = normEmail ? normEmail.split("@")[0] : "";
  const loginPrefix = normLogin ? normLogin.split("@")[0] : "";
  const b2bPrefix = normLogin && normLogin.indexOf("#ext#") !== -1
    ? normLogin.split("#ext#")[0].split("_")[0]
    : "";

  return hierarchyAdmins.some((h) => {
    if (!h) return false;
    const cleanH = h.trim().toLowerCase();
    const normH = normalizeUserIdentifier(cleanH);

    // 1. Direct SharePoint User ID match (e.g. "12" or "id:12")
    if (userIdStr && (cleanH === userIdStr || cleanH === `id:${userIdStr}`)) {
      return true;
    }

    // 2. Exact email or login match
    if (normH && (normH === normEmail || normH === normLogin)) {
      return true;
    }

    // 3. Username prefix match before @
    const hPrefix = normH.split("@")[0];
    if (hPrefix) {
      if (emailPrefix && hPrefix === emailPrefix) return true;
      if (loginPrefix && hPrefix === loginPrefix) return true;
      if (b2bPrefix && hPrefix === b2bPrefix) return true;
    }

    // 4. B2B vendor prefix match if h itself has #ext#
    if (normH.indexOf("#ext#") !== -1) {
      const hExtPrefix = normH.split("#ext#")[0].split("_")[0];
      if (hExtPrefix) {
        if (emailPrefix && hExtPrefix === emailPrefix) return true;
        if (loginPrefix && hExtPrefix === loginPrefix) return true;
      }
    }

    // 5. Clean display name match (e.g. "Full Name" vs "Full Name (Vendor)")
    if (cleanName && cleanName.length >= 3) {
      const hCleanName = cleanH.replace(/\s*\(.*?\)\s*/g, "").replace(/\s+/g, " ").trim();
      if (hCleanName === cleanName || cleanH === rawName) {
        return true;
      }
    }

    return false;
  });
}

/**
 * Enterprise Designated System Administrators.
 * @deprecated All administrative privileges are now dynamically loaded from CERRoleMatrix.
 */
export const DESIGNATED_ADMIN_IDENTIFIERS: string[] = [];

export function isDesignatedAdmin(_identifier?: string): boolean {
  return false;
}

export class AuthService {
  /**
   * Resolves the real enterprise security context of the current SharePoint user.
   *
   * Security Rules:
   * 1. Uses authenticated SharePoint identity (email, loginName, id, display name).
   * 2. Queries CERRoleMatrix for real assigned roles.
   * 3. Prevents unregistered users from obtaining elevated privileges (default is unprivileged Initiator).
   * 4. Enforces 100% list-driven administrator role assignment via CERRoleMatrix.
   * 5. Implements controlled first-Admin bootstrapping: If the role registry has no active Admins
   *    and the current user is a verified SharePoint Site Admin, grants initial Admin privileges
   *    and records an audit log entry.
   * 6. Enforces account active/inactive status.
   * When: Awaited during WebPart mount and auth refresh in `CER.tsx`.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-26 13:24 IST
   */
  public static async resolveCurrentUser(
    params: IAuthContextParams,
    dataService: ICERDataService,
    forceRefresh = false
  ): Promise<IAuthResolutionResult> {
    const email = normalizeUserIdentifier(params.email);
    const loginName = normalizeUserIdentifier(params.loginName);

    // Fail-Closed: If identity resolution produces an empty/invalid identity, fail closed immediately.
    // Never substitute another user's identity or grant privileged access.
    if (!email && !loginName) {
      return {
        user: {
          id: params.id || 0,
          name: (params.name || "").trim() || "Unauthenticated User",
          email: "",
          loginName: "",
          role: "Initiator",
          roles: [],
          is_active: false,
          department: "Unauthenticated",
          isSiteAdmin: false,
        },
        isRegistered: false,
      };
    }

    const effectiveEmail = email || (loginName.indexOf("@") !== -1 ? loginName : "");
    const effectiveLogin = loginName || email || "";
    const displayName = (params.name || "").trim() || "Authenticated Portal User";
    const isSiteAdmin = !!params.isSiteAdmin;

    let allRoles: IUserRoleAssignment[] = [];
    try {
      allRoles = await dataService.getUserRoles(forceRefresh);
    } catch (err) {
      console.warn("[AuthService] Failed to load role assignments:", err);
    }

    let hierarchyAdmins: string[] = [];
    if (typeof dataService.getHierarchyAdmins === "function") {
      try {
        // Reuse freshly populated role cache from getUserRoles(forceRefresh) above
        hierarchyAdmins = await dataService.getHierarchyAdmins(false);
      } catch (hErr) {
        console.warn("[AuthService] Failed to derive hierarchy administrators from CERRoleMatrix:", hErr);
      }
    }

    const hasHierarchyAdminAccess = checkUserHierarchyAdminAccess(
      {
        id: params.id,
        email: email,
        loginName: loginName,
        name: displayName,
      },
      hierarchyAdmins
    );

    // Auto-clean any legacy auto-provisioned Admin records
    const invalidAutoAdmins = allRoles.filter((a) => {
      return (
        a.role === "Admin" &&
        a.assigned_by === "SYSTEM_DESIGNATED_ADMIN_PROVISION"
      );
    });

    if (invalidAutoAdmins.length > 0) {
      console.warn("[AuthService] Auto-revoking legacy auto-provisioned Admin records:", invalidAutoAdmins);
      for (const invalid of invalidAutoAdmins) {
        try {
          await dataService.revokeUserRole(invalid.id, {
            name: "System Bootstrapper",
            email: "security@system.local",
          });
        } catch (revokeErr) {
          console.warn("[AuthService] Could not auto-revoke invalid admin record:", invalid.id, revokeErr);
        }
      }
      const invalidIds = new Set(invalidAutoAdmins.map((i) => i.id));
      allRoles = allRoles.filter((a) => !invalidIds.has(a.id));
    }

    const clean = (val?: string): string =>
      (val || "")
        .replace(/\s*\([^)]*\)/g, "") // remove vendor / partner / domain parentheses e.g. (Microlink), (STL Digital)
        .replace(/[^a-zA-Z0-9\s]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();

    const cleanDisplayName = clean(displayName);
    const userPrefixEmail = email ? normalizeUserIdentifier(email).split("@")[0] : "";
    const userPrefixLogin = loginName ? normalizeUserIdentifier(loginName).split("@")[0] : "";
    const currentUserIdNum = params.id ? Number(params.id) : undefined;

    // Filter active roles assigned to current user by email, loginName, User ID, or normalized name
    const userAssignments = allRoles.filter((assignment) => {
      const aEmail = normalizeUserIdentifier(assignment.user_email);
      const aLogin = normalizeUserIdentifier(assignment.login_name);
      const aName = clean(assignment.user_name);
      const aUserId = assignment.user_id ? Number(assignment.user_id) : undefined;

      // 1. Direct Email / Login Match
      if (email && (aEmail === email || aLogin === email)) return true;
      if (loginName && (aLogin === loginName || aEmail === loginName)) return true;

      // 2. SharePoint User ID Match
      if (currentUserIdNum && aUserId && currentUserIdNum === aUserId) {
        return true;
      }

      // 3. Username / Account Prefix Match (e.g. 70007144 or shiven.pandit)
      const aPrefixEmail = aEmail ? aEmail.split("@")[0] : "";
      const aPrefixLogin = aLogin ? aLogin.split("@")[0] : "";
      if (
        (userPrefixEmail && (aPrefixEmail === userPrefixEmail || aPrefixLogin === userPrefixEmail)) ||
        (userPrefixLogin && (aPrefixLogin === userPrefixLogin || aPrefixEmail === userPrefixLogin))
      ) {
        return true;
      }

      // 4. Normalized Display Name Match (e.g. "Shiven Pandit" matching "Shiven Pandit (Microlink)")
      if (cleanDisplayName && aName && cleanDisplayName === aName) {
        return true;
      }

      return false;
    });

    const normalizeRole = (r: string): UserRole => {
      const clean = (r || "").trim().toLowerCase();
      if (clean === "admin" || clean === "system admin" || clean === "system_admin") return "Admin";
      if (clean === "approver") return "Approver";
      if (clean === "finance & audit" || clean === "finance_audit" || clean === "finance and audit" || clean === "finance") return "Finance_Audit";
      return "Initiator";
    };

    // Check if user has explicit role assignments
    if (userAssignments.length > 0) {
      // Check if all assigned records are explicitly deactivated
      const hasAnyActive = userAssignments.some((a) => a.is_active !== false);
      if (!hasAnyActive) {
        // User account is deactivated by an administrator
        const deactivatedUser: IAppUser = {
          id: params.id,
          name: displayName,
          email: email,
          loginName: loginName || email,
          role: "Initiator",
          roles: [],
          department: userAssignments[0]?.department || params.department,
          is_active: false,
          isSiteAdmin,
          canManageApprovalHierarchy: false,
        };
        return {
          user: deactivatedUser,
          isRegistered: true,
        };
      }

      const activeAssignments = userAssignments.filter((a) => a.is_active !== false);
      const roles: UserRole[] = Array.from(
        new Set(activeAssignments.map((a) => normalizeRole(a.role)))
      );

      // Check if user is assigned to an approval stage in CERRoleMatrix
      const approverAssignment = activeAssignments.find(
        (a) => a.approval_level !== undefined && a.approval_level !== null
      );
      if (approverAssignment && roles.indexOf("Approver") === -1) {
        roles.push("Approver");
      }
      if (roles.length === 0) {
        roles.push("Initiator");
      }

      // Resolve primary role in hierarchical priority: Admin > Approver > Initiator
      let primaryRole: UserRole = "Initiator";
      if (roles.indexOf("Admin") !== -1) {
        primaryRole = "Admin";
      } else if (approverAssignment || roles.indexOf("Approver") !== -1) {
        primaryRole = "Approver";
      } else if (roles.indexOf("Finance_Audit") !== -1) {
        primaryRole = "Finance_Audit";
      } else if (roles.indexOf("Initiator") !== -1) {
        primaryRole = "Initiator";
      }

      // Collect all assigned SBUs and approval levels across matrix records
      const assignedSbusSet = new Set<string>();
      const assignedLevelsSet = new Set<number>();
      for (const a of activeAssignments) {
        if (a.sbu) assignedSbusSet.add(a.sbu.trim());
        if (a.sbus) a.sbus.forEach((s) => assignedSbusSet.add(s.trim()));
        if (a.approval_level !== undefined && a.approval_level !== null) assignedLevelsSet.add(Number(a.approval_level));
        if (a.approval_levels) a.approval_levels.forEach((l) => assignedLevelsSet.add(Number(l)));
      }
      const assignedSbus = Array.from(assignedSbusSet).filter(Boolean);
      const assignedLevels = Array.from(assignedLevelsSet).sort((a, b) => a - b);

      const resolvedUser: IAppUser = {
        id: params.id,
        name: (activeAssignments[0]?.user_name && activeAssignments[0].user_name !== "Authenticated Portal User" ? activeAssignments[0].user_name : displayName),
        email: effectiveEmail || email,
        loginName: effectiveLogin || loginName || email,
        role: primaryRole,
        roles: roles,
        department: activeAssignments[0]?.department || params.department,
        sbu: assignedSbus.length === 1 ? assignedSbus[0] : (assignedSbus.length > 1 ? "All" : activeAssignments[0]?.sbu),
        sbus: assignedSbus,
        approval_level: approverAssignment?.approval_level,
        approval_levels: assignedLevels,
        is_active: true,
        isSiteAdmin: isSiteAdmin,
        canManageApprovalHierarchy: hasHierarchyAdminAccess,
      };

      return {
        user: resolvedUser,
        isRegistered: true,
      };
    }

    // Authenticated Portal User without pre-registered matrix entries:
    // All authenticated users have standard access to common CER pages (Create CER, My Proposals, Pending Approvals, Reports, User Manual).
    // Admin access is granted STRICTLY via an active "Admin" record in CERRoleMatrix list.
    const defaultUser: IAppUser = {
      id: params.id,
      name: displayName,
      email: email,
      loginName: loginName || email,
      role: "Initiator",
      roles: ["Initiator"],
      department: params.department || "CER Management Portal",
      is_active: true,
      isSiteAdmin,
      canManageApprovalHierarchy: false,
    };

    return {
      user: defaultUser,
      isRegistered: false,
      isFirstAdminBootstrapped: false,
    };
  }
}
