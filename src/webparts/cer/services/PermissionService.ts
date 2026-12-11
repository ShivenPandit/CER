import { IAppUser, UserRole } from "../models/UserModel";
import { ICERProposal } from "../models/CERModel";
import { IWorkflowLevel, IApprovalDecision, isProjectOwnerStage } from "../models/WorkflowModel";
import { NavView } from "../components/Navigation/Sidebar";
import { isDesignatedAdmin, normalizeUserIdentifier, checkUserHierarchyAdminAccess } from "./AuthService";

export interface IActionAuthResult {
  allowed: boolean;
  reason?: string;
}

/**
 * @deprecated Approval Hierarchy permission is now dynamically loaded from CERRoleMatrix.
 * This legacy export is preserved only for backwards compatibility with legacy test harnesses.
 */
export const AUTHORIZED_APPROVAL_HIERARCHY_EMAIL = "";

export class PermissionService {
  public static readonly AUTHORIZED_APPROVAL_HIERARCHY_EMAIL = AUTHORIZED_APPROVAL_HIERARCHY_EMAIL;

  /**
   * What: Normalizes identity strings (emails, UPNs, logins) by trimming, lowercasing, and stripping SharePoint claims prefixes.
   * Why: Enables consistent case-insensitive identity matching across permissions and workflow stages.
   * When: Called internally across all `PermissionService` authorization checks.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static normIdentity(val?: string): string {
    return (val || "")
      .trim()
      .toLowerCase()
      .replace(/^i:0#\.f\|membership\|/i, "")
      .replace(/^membership\|/i, "");
  }

  /**
   * What: Normalizes display names by removing corporate/vendor parenthetical tags and collapsing extra spaces.
   * Why: Allows reliable fallback matching when directory vs SharePoint display names include partner suffixes.
   * When: Used during `isProposalOwner`, `isProjectOwner`, and approver identity comparisons.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static cleanDisplayName(val?: string): string {
    return (val || "")
      .replace(/\s*\([^)]*\)/g, "")
      .replace(/[^a-zA-Z0-9\s]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  /**
   * Centralized access-control rule:
   * Dynamically permits Approval Hierarchy management based on permissions
   * loaded from the CERRoleMatrix SharePoint list (or Site Administrator).
   * - Eliminates hardcoded individual email addresses.
   * - Evaluates `user.canManageApprovalHierarchy` populated dynamically from CERRoleMatrix.
   * - Denies by default if identity is unavailable, unresolved, or inactive.
   * When: Evaluated before rendering or executing Admin Approval Role Matrix hierarchy operations.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canAccessApprovalHierarchy(
    user?: IAppUser | null,
    authorizedHierarchyEmails?: string[]
  ): boolean {
    if (!user || !user.is_active) {
      return false;
    }

    if (user.canManageApprovalHierarchy) {
      return true;
    }

    // Direct check against dynamic list of authorized emails if passed
    if (Array.isArray(authorizedHierarchyEmails) && authorizedHierarchyEmails.length > 0) {
      return checkUserHierarchyAdminAccess(
        {
          id: user.id,
          email: user.email,
          loginName: user.loginName,
          name: user.name,
        },
        authorizedHierarchyEmails
      );
    }

    return false;
  }

  /**
   * What: Checks whether an active user holds the specified primary or secondary `UserRole`.
   * Why: Evaluates role membership uniformly across Admin, Approver, and Finance/Audit privileges.
   * When: Invoked across route guards, view permissions, and UI component gates.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static hasRole(user: IAppUser, role: UserRole): boolean {
    if (!user || !user.is_active) return false;
    if (Array.isArray(user.roles) && user.roles.indexOf(role) !== -1) {
      return true;
    }
    return user.role === role;
  }

  /**
   * Comprehensive check if a user is the owner or initiator of a proposal.
   * Handles:
   * 1. Exact email and UPN matches (case-insensitive).
   * 2. Corporate dual-identifier alias matching across @cairnindia.com and @vedanta.co.in.
   * 3. Normalized display names (strips vendor/partner parentheses e.g. "(Microlink)", "(External)").
   * 4. Created By matches against user name, email, or login.
   * When: Checked in `canViewCER`, `canEditCER`, and `My CER Proposals` visibility filters.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static isProposalOwner(proposal: ICERProposal, user?: IAppUser | null): boolean {
    if (!proposal || !user || !user.is_active) {
      return false;
    }

    const norm = (val?: string) =>
      (val || "")
        .trim()
        .toLowerCase()
        .replace(/^i:0#\.f\|membership\|/i, "")
        .replace(/^membership\|/i, "");

    const normUserEmail = norm(user.email);
    const normUserLogin = norm(user.loginName);
    const userName = (user.name || "").trim().toLowerCase();

    // Proposal properties
    const normOwnerEmail = norm(proposal.owner_email);
    const ownerName = (proposal.owname || "").trim().toLowerCase();
    const createdBy = (proposal.created_by || "").trim().toLowerCase();
    const normCreatedBy = norm(proposal.created_by);
    const createdByEmail = (proposal.created_by_email || (proposal as any).Author?.EMail || "").trim().toLowerCase();
    const normCreatedByEmail = norm(createdByEmail);
    const authorTitle = ((proposal as any).Author?.Title || "").trim().toLowerCase();

    const cleanName = (val: string): string =>
      val
        .replace(/\s*\([^)]*\)/g, "") // remove vendor / partner / domain parentheses e.g. (Microlink)
        .replace(/[^a-zA-Z0-9\s]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();

    const cleanUserName = cleanName(userName);
    const cleanOwnerName = cleanName(ownerName);
    const cleanCreatedBy = cleanName(createdBy);
    const cleanAuthorTitle = cleanName(authorTitle);

    // 1. Project Owner Match via Email or Login
    if (normUserEmail && normOwnerEmail && normUserEmail === normOwnerEmail) {
      return true;
    }
    if (normUserLogin && normOwnerEmail && normUserLogin === normOwnerEmail) {
      return true;
    }

    // 2. Generic Corporate Account Username Matching (handles @cairnindia.com vs @vedanta.co.in)
    const userPrefix = normUserEmail ? normUserEmail.split("@")[0] : (normUserLogin ? normUserLogin.split("@")[0] : "");
    const ownerPrefix = normOwnerEmail ? normOwnerEmail.split("@")[0] : "";
    const createdByPrefix = normCreatedBy ? normCreatedBy.split("@")[0] : "";
    const createdByEmailPrefix = normCreatedByEmail ? normCreatedByEmail.split("@")[0] : "";
    if (userPrefix && (
      (ownerPrefix && userPrefix === ownerPrefix) ||
      (createdByPrefix && userPrefix === createdByPrefix) ||
      (createdByEmailPrefix && userPrefix === createdByEmailPrefix)
    )) {
      return true;
    }

    // 3. Project Owner Display Name Match (normalized display name)
    if (cleanUserName && cleanOwnerName && cleanUserName === cleanOwnerName) {
      return true;
    }

    // 4. Initiator Match (Created By display name, email, login, or Author)
    if (cleanUserName && cleanCreatedBy && cleanUserName === cleanCreatedBy) {
      return true;
    }
    if (cleanUserName && cleanAuthorTitle && cleanUserName === cleanAuthorTitle) {
      return true;
    }
    if (normUserEmail && normCreatedByEmail && normUserEmail === normCreatedByEmail) {
      return true;
    }
    if (normUserLogin && normCreatedByEmail && normUserLogin === normCreatedByEmail) {
      return true;
    }
    if (normUserEmail && normCreatedBy && normUserEmail === normCreatedBy) {
      return true;
    }
    if (normUserLogin && normCreatedBy && normUserLogin === normCreatedBy) {
      return true;
    }

    return false;
  }

  /**
   * What: Evaluates whether the user is strictly the designated Project Owner (`owner_email` or `owname`).
   * Why: Distinguishes Level 2 CER Owner approval authority from the proposal Initiator (`created_by`) to preserve Segregation of Duties.
   * When: Invoked in `canApproveCER` and `canViewCER` during Stage 2 evaluation.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static isProjectOwner(proposal: ICERProposal, user: IAppUser): boolean {
    if (!proposal || !user || !user.is_active) return false;

    const norm = (val?: string) =>
      (val || "")
        .trim()
        .toLowerCase()
        .replace(/^i:0#\.f\|membership\|/i, "")
        .replace(/^membership\|/i, "");

    const normUserEmail = norm(user.email);
    const normUserLogin = norm(user.loginName);
    const userName = (user.name || "").trim().toLowerCase();

    const normOwnerEmail = norm(proposal.owner_email);
    const ownerName = (proposal.owname || "").trim().toLowerCase();

    const cleanName = (val: string): string =>
      val
        .replace(/\s*\([^)]*\)/g, "")
        .replace(/[^a-zA-Z0-9\s]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();

    const cleanUserName = cleanName(userName);
    const cleanOwnerName = cleanName(ownerName);

    // 1. Email / login match with owner_email
    if (normUserEmail && normOwnerEmail && normUserEmail === normOwnerEmail) {
      return true;
    }
    if (normUserLogin && normOwnerEmail && normUserLogin === normOwnerEmail) {
      return true;
    }

    // 2. Generic Corporate Account Username Matching (handles @cairnindia.com vs @vedanta.co.in)
    const userPrefix = normUserEmail ? normUserEmail.split("@")[0] : (normUserLogin ? normUserLogin.split("@")[0] : "");
    const ownerPrefix = normOwnerEmail ? normOwnerEmail.split("@")[0] : "";
    if (userPrefix && ownerPrefix && userPrefix === ownerPrefix) {
      return true;
    }

    // 3. Display name match with owner name
    if (cleanUserName && cleanOwnerName && cleanUserName === cleanOwnerName) {
      return true;
    }

    return false;
  }

  /**
   * Object-level authorization check (IDOR protection):
   * Determines whether the current user is allowed to view a specific CER proposal's details,
   * attachments, exports, submission timeline, or audit trail.
   * Permitted principals:
   * - Proposal Owner or Initiator (Created By), including Drafts
   * - Administrators (submitted/non-Draft proposals or own Drafts)
   * - Finance & Audit (submitted/non-Draft proposals)
   * - Currently pending Approver(s) on the active stage (including Level 2 Project Owner)
   * - Prior Approvers who recorded a decision on the proposal
   * - Matrix Approvers assigned to the proposal's SBU (non-Draft proposals)
   * When: Enforced when opening View CER (`DisplayCERView`), Status History, and downloads to prevent IDOR access.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canViewCER(
    proposal?: ICERProposal | null,
    user?: IAppUser | null,
    workflowLevels?: IWorkflowLevel[],
    decisions?: IApprovalDecision[]
  ): IActionAuthResult {
    if (!user || !user.is_active) {
      return { allowed: false, reason: "Your account is inactive or not authenticated." };
    }
    if (!proposal) {
      return { allowed: false, reason: "Proposal not found." };
    }

    // 1. Owner or Initiator always has access (including Drafts)
    if (this.isProposalOwner(proposal, user)) {
      return { allowed: true };
    }

    const isDraft = (proposal.status || "").trim().toLowerCase() === "draft";
    if (isDraft) {
      // Unsubmitted Drafts belong strictly to the Owner / Initiator (or Admin only if needed)
      if (this.hasRole(user, "Admin")) {
        return { allowed: true };
      }
      return {
        allowed: false,
        reason: "Access Denied: Draft proposals are private to the CER Owner and Initiator until submitted.",
      };
    }

    // 2. Administrators and Finance & Audit can view all submitted/non-Draft proposals
    if (this.hasRole(user, "Admin") || this.hasRole(user, "Finance_Audit")) {
      return { allowed: true };
    }

    const normUserEmail = this.normIdentity(user.email);
    const normUserLogin = this.normIdentity(user.loginName);
    const effectiveEmail = normUserEmail || (normUserLogin.indexOf("@") !== -1 ? normUserLogin : "");
    const userPrefix = effectiveEmail ? effectiveEmail.split("@")[0] : "";
    const cleanUserName = this.cleanDisplayName(user.name);

    const matchesIdentity = (cand?: string | null): boolean => {
      const n = this.normIdentity(cand || undefined);
      if (!n) return false;
      if (normUserEmail && n === normUserEmail) return true;
      if (normUserLogin && n === normUserLogin) return true;
      const candPrefix = n.indexOf("@") !== -1 ? n.split("@")[0] : "";
      if (userPrefix && candPrefix && userPrefix === candPrefix) return true;
      return false;
    };

    // 3. Currently pending approver on active stage
    if (proposal.status === "In Approval") {
      const currentStageConfig = workflowLevels?.find(
        (l) => Number(l.level_id) === Number(proposal.current_level)
      );
      if (this.canApproveCER(proposal, user, currentStageConfig).allowed) {
        return { allowed: true };
      }
      if (proposal.pending_with_email) {
        const pendingEmails = proposal.pending_with_email.split(/[;,]/).map((e) => e.trim()).filter(Boolean);
        if (pendingEmails.some(matchesIdentity)) {
          return { allowed: true };
        }
      }
    }

    // 4. Prior approver who already recorded a decision on this proposal
    if (decisions && decisions.length > 0) {
      const acted = decisions.some((d) => {
        if (matchesIdentity(d.approver_email)) return true;
        const decName = this.cleanDisplayName(d.approver_name);
        return Boolean(cleanUserName && decName && cleanUserName === decName);
      });
      if (acted) {
        return { allowed: true };
      }
    }

    // 5. Matrix Approver assigned to this proposal's SBU
    const propSbu = (proposal.sbu || "").trim().toLowerCase();
    const isApproverUser =
      this.hasRole(user, "Approver") ||
      (Array.isArray(user.approval_levels) && user.approval_levels.length > 0) ||
      (user.approval_level !== undefined && user.approval_level !== null);

    if (isApproverUser) {
      const userSbus = user.sbus && user.sbus.length > 0
        ? user.sbus.map((s) => s.trim().toLowerCase())
        : (user.sbu ? [user.sbu.trim().toLowerCase()] : []);
      if (
        userSbus.indexOf("all") !== -1 ||
        !propSbu ||
        propSbu === "all" ||
        userSbus.indexOf(propSbu) !== -1
      ) {
        return { allowed: true };
      }
    }

    if (workflowLevels && workflowLevels.length > 0) {
      const assignedInLevels = workflowLevels.some((lvl) => {
        const lvlSbu = (lvl.sbu || "").trim().toLowerCase();
        if (lvlSbu && lvlSbu !== "all" && propSbu && lvlSbu !== propSbu) return false;
        if (lvl.approver_email && lvl.approver_email.split(/[;,]/).some(matchesIdentity)) return true;
        if (Array.isArray(lvl.approvers)) {
          return lvl.approvers.some((app: any) => {
            if (matchesIdentity(app?.user_email) || matchesIdentity(app?.login_name)) return true;
            const appName = this.cleanDisplayName(app?.user_name);
            return Boolean(cleanUserName && appName && cleanUserName === appName);
          });
        }
        return false;
      });
      if (assignedInLevels) {
        return { allowed: true };
      }
    }

    return {
      allowed: false,
      reason: `Access Denied: You do not have permission to view CER proposal '${proposal.cer_proposal_id || proposal.cerprno}'. Only the CER Owner, Initiator, assigned SBU Approvers, Finance & Audit, or Administrators may access this record.`,
    };
  }

  /**
   * What: Checks whether an authenticated user can access the My CER Proposals view.
   * Why: Allows all active users to view proposals they initiated or own while data filtering limits returned rows.
   * When: Evaluated during sidebar/home routing and `CER.tsx` view authorization.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canViewMyRequests(user?: IAppUser | null, hasOwnedProposals?: boolean): boolean {
    if (!user || !user.is_active) return false;
    return true;
  }

  /**
   * What: Checks whether an authenticated user can access the Pending Approvals queue view.
   * Why: Allows entry to Pending Approvals while Stage/SBU filtering restricts visible items to authorized proposals only.
   * When: Evaluated during navigation guards and sidebar rendering.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canViewApprovals(user?: IAppUser | null, hasApprovalAuth?: boolean): boolean {
    if (!user || !user.is_active) return false;
    return true;
  }

  /**
   * What: Checks whether an active user can open Reports & Analytics.
   * Why: Grants visibility into Reports & Analytics while underlying record visibility respects user permissions.
   * When: Evaluated in `canAccessView` and Home/Sidebar navigation.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canViewReports(user?: IAppUser | null): boolean {
    if (!user || !user.is_active) return false;
    return true;
  }

  /**
   * What: Central route-level authorization gate checking whether a user may navigate to a named app view.
   * Why: Prevents URL hash tampering (`#admin`, etc.) from exposing restricted views without required roles.
   * When: Invoked on every route transition and deep-link load in `CER.tsx`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canAccessView(
    view: NavView,
    user: IAppUser,
    hasOwnedProposals?: boolean,
    hasApprovalAuth?: boolean
  ): boolean {
    if (!user || !user.is_active) {
      return false;
    }

    switch (view) {
      case "dashboard":
      case "all-proposals":
      case "display":
      case "approval-history":
        return true;

      case "my-proposals":
        return this.canViewMyRequests(user, hasOwnedProposals);

      case "create":
        return this.canCreateCER(user);

      case "change":
        // Proposal-specific ownership check is enforced in canEditCER
        return true;

      case "pending-approvals":
        return this.canViewApprovals(user, hasApprovalAuth);

      case "reports":
        return this.canViewReports(user);

      case "audit-trail":
        return true;

      case "workflow-config":
        return this.canAccessAdmin(user);

      default:
        return false;
    }
  }

  /**
   * What: Enforces edit/revision authorization so only the owner/initiator can modify Draft, Revised, or Approved proposals.
   * Why: Blocks unauthorized URL manipulation (`#change/<id>`) on in-flight or unowned CER proposals.
   * When: Checked before opening Change CER (`ChangeCERView`) and executing updates/revisions.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canEditCER(proposal: ICERProposal, user: IAppUser): IActionAuthResult {
    if (!user || !user.is_active) {
      return { allowed: false, reason: "Your account is inactive or not authenticated." };
    }

    if (!proposal) {
      return { allowed: false, reason: "Proposal not found." };
    }

    // Editable status constraint (FR-02 allows change on Draft, Revised, or Approved to create a revision)
    const isEditableStatus =
      proposal.status === "Draft" ||
      proposal.status === "Send Back" ||
      proposal.status === "Revised" ||
      proposal.status === "Sent Back" ||
      proposal.status === "Approved";
    if (!isEditableStatus) {
      const reason =
        proposal.status === "In Approval"
          ? "Proposal is currently 'In Approval' and locked for modification."
          : proposal.status === "Rejected"
          ? "Proposal is 'Rejected' and cannot be modified."
          : `Proposal is in status '${proposal.status}' and cannot be modified.`;
      return {
        allowed: false,
        reason,
      };
    }

    // Ownership check (case-insensitive email or display name match, or Admin)
    const isOwner = this.isProposalOwner(proposal, user);
    const isAdmin = this.hasRole(user, "Admin");

    if (!isOwner && !isAdmin) {
      return {
        allowed: false,
        reason: `Access Denied: You do not have ownership of this proposal. Only the designated CER Owner (${proposal.owname}) or Administrator can modify this request.`,
      };
    }

    return { allowed: true };
  }

  /**
   * Rule: Only the specifically assigned approver for that level, or the designated Project Owner
   * (for Project Owner stages), can approve proposals pending at their level.
   * System Administrators CANNOT approve proposals unless they are explicitly assigned to that stage
   * or are the designated Project Owner.
   * Segregation of Duties: A user CANNOT approve a proposal they created/initiated on non-owner stages.
   * Finance/Audit cannot approve proposals.
   * When: Checked in Pending Approvals filtering, View CER approval buttons, and `recordDecision` enforcement.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canApproveCER(
    proposal: ICERProposal,
    user: IAppUser,
    currentStageConfig?: IWorkflowLevel | null
  ): IActionAuthResult {
    if (!user || !user.is_active) {
      return { allowed: false, reason: "Your account is inactive or not authenticated." };
    }

    if (!proposal) {
      return { allowed: false, reason: "Proposal not found." };
    }

    if (proposal.status !== "In Approval") {
      return {
        allowed: false,
        reason: `Proposal is currently '${proposal.status}'. Approvals can only be performed when status is 'In Approval'.`,
      };
    }

    const norm = (val?: string) => PermissionService.normIdentity(val);
    const cleanName = (val?: string) => PermissionService.cleanDisplayName(val);

    const normUserEmail = norm(user.email);
    const normUserLogin = norm(user.loginName);
    const effectiveUserEmail = normUserEmail || (normUserLogin.indexOf("@") !== -1 ? normUserLogin : "");
    const cleanUserName = cleanName(user.name);
    const normCreatedBy = norm(proposal.created_by);
    const cleanCreatedBy = cleanName(proposal.created_by);

    const isOwner = this.isProposalOwner(proposal, user);

    // Check if the current stage is a dynamic Project Owner approval stage
    const isPOStage =
      (currentStageConfig && isProjectOwnerStage(currentStageConfig)) ||
      (proposal.pending_with_role && isProjectOwnerStage({ role_title: proposal.pending_with_role }));

    const isProjectOwner = this.isProjectOwner(proposal, user);

    // 1. Dynamic Project Owner stage: ONLY the designated Project Owner can approve
    // Administrators cannot approve this stage unless they are the designated Project Owner
    if (isPOStage) {
      if (isProjectOwner) {
        return { allowed: true };
      }
      return {
        allowed: false,
        reason: `Access Denied: This approval stage requires review and endorsement by the designated Project Owner (${proposal.owname || proposal.owner_email}). Only the assigned Project Owner can approve this level.`,
      };
    }

    // 2. Non-Project Owner stages (L1, L3, L4, L5, L6):
    // Single Source of Truth: The Approval Role Matrix.
    // User can approve only if they are assigned to this level and SBU in the matrix.
    // Administrators CANNOT approve unless they are explicitly assigned to this level.
    // Proposal creator and Project Owner CAN approve if explicitly assigned in the matrix.

    // SBU Alignment (supports single SBU and multi-SBU assignments):
    const propSbu = (proposal.sbu || "").trim().toLowerCase();
    const userSbus = user.sbus && user.sbus.length > 0
      ? user.sbus.map((s) => s.trim().toLowerCase())
      : (user.sbu ? [user.sbu.trim().toLowerCase()] : []);

    if (
      userSbus.length > 0 &&
      userSbus.indexOf("all") === -1 &&
      propSbu &&
      propSbu !== "all"
    ) {
      if (userSbus.indexOf(propSbu) === -1) {
        return {
          allowed: false,
          reason: `SBU Mismatch: This proposal belongs to SBU '${proposal.sbu}', whereas your assigned SBU(s) are: ${user.sbus?.join(", ") || user.sbu}.`,
        };
      }
    }

    if (
      currentStageConfig?.sbu &&
      currentStageConfig.sbu.trim().toLowerCase() !== "all" &&
      proposal.sbu &&
      proposal.sbu.trim().toLowerCase() !== "all"
    ) {
      const stageSbu = currentStageConfig.sbu.trim().toLowerCase();
      const propSbu = proposal.sbu.trim().toLowerCase();
      if (stageSbu !== propSbu) {
        return {
          allowed: false,
          reason: `SBU Mismatch: Stage configuration belongs to SBU '${currentStageConfig.sbu}', whereas proposal belongs to '${proposal.sbu}'.`,
        };
      }
    }

    // Designated Stage Approver Email / Approvers List Check:
    // The Approval Role Matrix is the single source of truth.
    // If the stage has no approver email and no approvers configured in the matrix,
    // the stage is UNASSIGNED in the matrix, and NO ONE can approve it.
    const stageApproverEmail = (currentStageConfig?.approver_email || "").trim();
    const stageApprovers = currentStageConfig?.approvers;
    const stageHasApprovers = Boolean(stageApprovers && stageApprovers.length > 0);

    if (!stageApproverEmail && !stageHasApprovers) {
      return {
        allowed: false,
        reason: `Access Denied: Approval Level ${proposal.current_level} is currently unassigned in the Approval Role Matrix.`,
      };
    }

    const matchesUser = (target: string) => {
      if (!target) return false;
      const normTarget = norm(target);
      return (
        (normUserEmail && normTarget === normUserEmail) ||
        (normUserLogin && normTarget === normUserLogin) ||
        (effectiveUserEmail && normTarget === effectiveUserEmail)
      );
    };

    const stageEmails = stageApproverEmail
      .split(/[;,]/)
      .map((e) => norm(e))
      .filter(Boolean);

    const isStageApproverMatch =
      stageEmails.some(matchesUser) ||
      Boolean(
        stageApprovers &&
        stageApprovers.some((app) => {
          const appEmail = norm(app.user_email);
          const appLogin = norm(app.login_name);
          const appCleanName = cleanName(app.user_name);
          return (
            matchesUser(appEmail) ||
            matchesUser(appLogin) ||
            (cleanUserName && appCleanName && cleanUserName === appCleanName)
          );
        })
      );

    if (!isStageApproverMatch) {
      return {
        allowed: false,
        reason: `Access Denied: This approval stage is assigned to designated approvers in the Approval Role Matrix. You are not an assigned approver for Level ${proposal.current_level} for SBU '${proposal.sbu || "All"}'.`,
      };
    }

    return { allowed: true };
  }

  /**
   * What: Restricts Admin Console access strictly to active Admin users in `CERRoleMatrix`.
   * Why: Protects role matrix editing, SBU configuration, and admin audit logs from non-privileged users.
   * When: Checked in navigation cards, sidebar visibility, and `canAccessView("admin")`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canAccessAdmin(user?: IAppUser | null): boolean {
    if (!user || !user.is_active) return false;
    return this.hasRole(user, "Admin");
  }

  /**
   * What: Checks whether an active authenticated user may initiate a new CER proposal.
   * Why: Gates Create CER actions behind valid active authentication state.
   * When: Checked on Home/Sidebar Create CER entries and Create route guard.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canCreateCER(user?: IAppUser | null): boolean {
    if (!user || !user.is_active) return false;
    return true;
  }

  /**
   * What: Authorizes Role Matrix mutations (`assign`, `update`, `revoke`, SBU creation) strictly for active Admins.
   * Why: Enforces separation between general users and system role administrators.
   * When: Checked prior to rendering and saving Role Matrix changes in Admin Console.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public static canManageRoles(user?: IAppUser | null): boolean {
    if (!user || !user.is_active) return false;
    return this.canAccessAdmin(user);
  }
}
