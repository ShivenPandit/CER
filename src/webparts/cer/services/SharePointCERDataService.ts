/* eslint-disable require-atomic-updates */
import { SPHttpClient } from "@microsoft/sp-http";
import { WebPartContext } from "@microsoft/sp-webpart-base";
import { ICERDataService, IRoleMatrixBatchOperation } from "./ICERDataService";
import { ICERProposal, IFieldChoices, DEFAULT_FIELD_CHOICES, ISBUItem } from "../models/CERModel";
import {
  ICERAuditRecord,
  ICERRemarksVersion,
  AUDIT_FIELD_DESCRIPTIONS,
  EXCLUDED_AUDIT_FIELDS,
} from "../models/AuditModel";
import {
  IWorkflowLevel,
  IApprovalDecision,
  ApprovalDecisionType,
  INotificationLog,
  isProjectOwnerStage,
  ApproverAssignmentType,
  isValidEmail,
} from "../models/WorkflowModel";
import { ICERAttachment, ICERAttachmentManifestEntry } from "../models/AttachmentModel";
import { IDirectoryUser, IUserRoleAssignment, IAdminAuditRecord, IAppUser, UserRole, SbuApprovalMap } from "../models/UserModel";
import { PermissionService } from "./PermissionService";
import { validateAttachment, verifyFileMagicBytes, sanitizeAttachmentFileName } from "../utils/attachmentValidation";
import { getCurrentFiscalYearPhasingLabels, formatLocalDate, formatLocalTime, getLocalComponents } from "../utils/dateUtils";
import { SharePointOperations } from "../hooks/useSharePointOperations";
import { PersonFieldService } from "./PersonFieldService";
import { EmailTemplateService } from "./EmailTemplateService";
import { SP_LISTS, FIXED_6_LEVEL_APPROVAL_STAGES, ROLE_MATRIX_SBUS } from "../constants";
import {
  sanitizeProposalPayload,
  escapeODataString,
  stripAttachmentsManifest,
  formatUserFriendlySharePointError,
} from "../utils/sanitizationUtils";
import {
  toStableSbuCode,
  toSbuDisplayName,
  getDefaultRoleTitleForLevel,
  mapRoleTitleToLevel,
  normalizeLevelsAndTitles,
  parseSbuApprovalMap,
  serializeSbuApprovalMap,
  getSyncedSbusFromMap,
  updateSbuInApprovalMap,
  mergeSingleAssignmentIntoMap,
  buildLegacyFallbackMap,
  reconstructUserSbuMapFromRoles,
  registerSbuItems,
} from "../utils/sbuApprovalMapUtils";

export { formatUserFriendlySharePointError } from "../utils/sanitizationUtils";

export class SharePointCERDataService implements ICERDataService {
  private _spHttpClient: SPHttpClient;
  private _siteUrl: string;
  private _context?: WebPartContext;
  private _cachedFieldChoices?: IFieldChoices;
  private _sp: SharePointOperations;

  // In-memory caching & request deduplication for administrative metadata
  private _cachedUserRoles: IUserRoleAssignment[] | null = null;
  private _cachedUserRolesTimestamp: number = 0;
  private _inFlightUserRoles: Promise<IUserRoleAssignment[]> | null = null;

  private _cachedWorkflowLevels: Map<string, { data: IWorkflowLevel[]; timestamp: number }> = new Map();
  private _inFlightWorkflowLevels: Map<string, Promise<IWorkflowLevel[]>> = new Map();

  // In-memory caching & request deduplication for proposals, decisions, attachments & notifications
  private _cachedProposals: { data: ICERProposal[]; timestamp: number } | null = null;
  private _inFlightProposals: Promise<ICERProposal[]> | null = null;

  // Multi-person field payload format preference (flat number[] vs verbose { results: number[] })
  // Modern SharePoint REST using application/json;odata=nometadata expects flat array [id1, id2]
  private static _preferFlatPersonArray: boolean = false;

  private _cachedProposalByNumber: Map<string, { data: ICERProposal; timestamp: number }> = new Map();
  private _inFlightProposalByNumber: Map<string, Promise<ICERProposal | null>> = new Map();

  private _cachedApprovalDecisions: Map<string, { data: IApprovalDecision[]; timestamp: number }> = new Map();
  private _inFlightApprovalDecisions: Map<string, Promise<IApprovalDecision[]>> = new Map();
  private _inFlightDecisions: Map<string, Promise<{ success: boolean; newStatus: string; nextLevel: number }>> = new Map();

  private _cachedAttachments: Map<string, { data: ICERAttachment[]; timestamp: number }> = new Map();
  private _inFlightAttachments: Map<string, Promise<ICERAttachment[]>> = new Map();

  private _cachedSubmissionsByCerId: Map<string, { data: { active: ICERProposal | null; history: ICERProposal[] }; timestamp: number }> = new Map();
  private _cachedHistoryFields: Array<{ InternalName: string; Title: string; TypeAsString: string; EntityPropertyName?: string; AllowMultipleValues?: boolean }> | null = null;
  private _lastAllocatedSequenceMap: Map<number, number> = new Map();

  private _cachedAttachmentFields: Array<{ InternalName: string; Title: string; TypeAsString: string; EntityPropertyName?: string; AllowMultipleValues?: boolean }> | null = null;
  private _cachedRoleMatrixFields: Array<{ InternalName: string; Title: string; TypeAsString: string; EntityPropertyName?: string }> | null = null;
  private _inFlightRoleMatrixFields: Promise<Array<{ InternalName: string; Title: string; TypeAsString: string; EntityPropertyName?: string }>> | null = null;
  private _cachedSBUs: { data: ISBUItem[]; timestamp: number } | null = null;
  private _inFlightSBUs: Promise<ISBUItem[]> | null = null;
  private _auditListUnavailable: boolean = false;
  private _workingProposalExpandIdx: number | null = null;

  /**
   * What: Clears only RBAC Role Matrix and workflow level caches without evicting proposal, attachment, SBU, or schema caches.
   * Why: Allows instant refresh of approver assignments after Admin Console edits without forcing heavy full-site reloads.
   * When: Triggered after saving/revoking Role Matrix entries or creating a new SBU.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public clearRoleMatrixCache(): void {
    this._cachedUserRoles = null;
    this._cachedUserRolesTimestamp = 0;
    this._inFlightUserRoles = null;
    this._cachedWorkflowLevels.clear();
    this._inFlightWorkflowLevels.clear();
  }

  /**
   * What: Clears all in-memory proposal, approval decision, attachment, and Role Matrix caches (and optionally schema metadata).
   * Why: Prevents stale cached reads across user sessions, sign-out cleanups, or manual refresh actions.
   * When: Invoked on session reset, cache invalidation, or explicit forced reload.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public clearCache(includeSchema: boolean = false): void {
    if (includeSchema) {
      this._cachedHistoryFields = null;
      this._cachedAttachmentFields = null;
      this._cachedRoleMatrixFields = null;
      this._inFlightRoleMatrixFields = null;
      this._workingProposalExpandIdx = null;
    }
    this._cachedSBUs = null;
    this._inFlightSBUs = null;
    this._cachedFieldChoices = undefined;
    this._cachedSubmissionsByCerId.clear();
    this.clearRoleMatrixCache();
    this._cachedProposals = null;
    this._inFlightProposals = null;
    this._cachedProposalByNumber.clear();
    this._inFlightProposalByNumber.clear();
    this._cachedApprovalDecisions.clear();
    this._inFlightApprovalDecisions.clear();
    this._cachedAttachments.clear();
    this._inFlightAttachments.clear();
  }

  constructor(spHttpClient: SPHttpClient, siteUrl: string, context?: WebPartContext) {
    this._spHttpClient = spHttpClient;
    this._siteUrl = siteUrl;
    this._context = context;
    this._sp = new SharePointOperations(spHttpClient, siteUrl);
  }

  public async getAttachmentListFields(): Promise<Array<{
    InternalName: string;
    Title: string;
    TypeAsString: string;
    EntityPropertyName?: string;
    AllowMultipleValues?: boolean;
  }>> {
    if (this._cachedAttachmentFields && this._cachedAttachmentFields.length > 0) {
      return this._cachedAttachmentFields;
    }
    try {
      let raw: any[] = [];
      try {
        raw = await this._sp.getListFields<any>(SP_LISTS.CER_ATTACHMENTS, {
          select: "InternalName,Title,TypeAsString,EntityPropertyName,Hidden,ReadOnlyField,AllowMultipleValues",
        });
      } catch {
        raw = await this._sp.getListFields<any>(SP_LISTS.CER_ATTACHMENTS, {
          select: "InternalName,Title,TypeAsString,EntityPropertyName,Hidden,ReadOnlyField",
        });
      }
      this._cachedAttachmentFields = (raw || []).filter((f) => !f.Hidden && !f.ReadOnlyField);
      return this._cachedAttachmentFields;
    } catch {
      return [];
    }
  }

  public async getRoleMatrixFields(): Promise<Array<{ InternalName: string; Title: string; TypeAsString: string; EntityPropertyName?: string }>> {
    if (this._cachedRoleMatrixFields && this._cachedRoleMatrixFields.length > 0) {
      return this._cachedRoleMatrixFields;
    }
    if (this._inFlightRoleMatrixFields) {
      return this._inFlightRoleMatrixFields;
    }

    this._inFlightRoleMatrixFields = (async () => {
      try {
        let raw: any[] = [];
        try {
          raw = await this._sp.getListFields<any>(SP_LISTS.CER_ROLE_MATRIX, {
            select: "InternalName,Title,TypeAsString,EntityPropertyName,Hidden,ReadOnlyField",
          });
        } catch {
          raw = [];
        }
        this._cachedRoleMatrixFields = (raw || []).filter((f) => !f.Hidden && !f.ReadOnlyField);
        return this._cachedRoleMatrixFields;
      } catch {
        return [];
      } finally {
        this._inFlightRoleMatrixFields = null;
      }
    })();

    return this._inFlightRoleMatrixFields;
  }

  private async _getApprovalLevelFieldInfo(): Promise<{ name: string; isChoice: boolean; isMultiChoice: boolean; exists: boolean }> {
    try {
      const fields = await this.getRoleMatrixFields();
      const candidate = (fields || []).find((f) => {
        const intName = (f.InternalName || "").toLowerCase();
        const title = (f.Title || "").toLowerCase();
        return (
          intName === "approverlevel" ||
          intName === "approvallevel" ||
          intName === "approval_level" ||
          intName === "approvallevelstage" ||
          title === "approver level" ||
          title === "approval level stage" ||
          title === "approval level"
        );
      });
      if (candidate && candidate.InternalName) {
        const type = (candidate.TypeAsString || "").toLowerCase();
        return {
          name: candidate.InternalName,
          isChoice: type === "choice" || type === "multichoice",
          isMultiChoice: type === "multichoice",
          exists: true,
        };
      }
      if (fields && fields.length > 0) {
        return { name: "approverLevel", isChoice: true, isMultiChoice: false, exists: false };
      }
    } catch {
      // ignore
    }
    return { name: "approverLevel", isChoice: true, isMultiChoice: false, exists: false };
  }

  private async _getApprovalRoleTitleFieldInfo(): Promise<{ name: string; isChoice: boolean; isMultiChoice: boolean; exists: boolean }> {
    try {
      const fields = await this.getRoleMatrixFields();
      const candidate = (fields || []).find((f) => {
        const intName = (f.InternalName || "").toLowerCase();
        const title = (f.Title || "").toLowerCase();
        return (
          intName === "approverroletitle" ||
          intName === "approvalroletitle" ||
          intName === "approver_role_title" ||
          intName === "approval_role_title" ||
          intName === "roletitle" ||
          title === "approver role title" ||
          title === "approval role title" ||
          title === "role title"
        );
      });
      if (candidate && candidate.InternalName) {
        const type = (candidate.TypeAsString || "").toLowerCase();
        return {
          name: candidate.InternalName,
          isChoice: type === "choice" || type === "multichoice",
          isMultiChoice: type === "multichoice",
          exists: true,
        };
      }
      if (fields && fields.length > 0) {
        return { name: "approverRoleTitle", isChoice: true, isMultiChoice: true, exists: false };
      }
    } catch {
      // ignore
    }
    return { name: "approverRoleTitle", isChoice: true, isMultiChoice: true, exists: false };
  }

  private async _getSbuApprovalMapFieldInfo(): Promise<{ name: string; exists: boolean; schemaKnown: boolean }> {
    try {
      const fields = await this.getRoleMatrixFields();
      const candidate = (fields || []).find((f) => {
        const intName = (f.InternalName || "").toLowerCase();
        const title = (f.Title || "").toLowerCase();
        return (
          intName === "sbuapprovalmap" ||
          intName === "sbu_approval_map" ||
          title === "sbuapprovalmap" ||
          title === "sbu approval map"
        );
      });
      if (candidate && candidate.InternalName) {
        return { name: candidate.InternalName, exists: true, schemaKnown: true };
      }
      if (fields && fields.length > 0) {
        return { name: "sbuApprovalMap", exists: false, schemaKnown: true };
      }
    } catch {
      // ignore
    }
    return { name: "sbuApprovalMap", exists: true, schemaKnown: false };
  }

  private async _getSbuFieldInfo(): Promise<{ name: string; isChoice: boolean; isMultiChoice: boolean }> {
    try {
      const fields = await this.getRoleMatrixFields();
      const candidate = (fields || []).find((f) => {
        const intName = (f.InternalName || "").toLowerCase();
        const title = (f.Title || "").toLowerCase();
        return intName === "sbu" || title === "sbu";
      });
      if (candidate && candidate.InternalName) {
        const type = (candidate.TypeAsString || "").toLowerCase();
        return {
          name: candidate.InternalName,
          isChoice: type === "choice" || type === "multichoice",
          isMultiChoice: type === "multichoice",
        };
      }
    } catch {
      // ignore
    }
    return { name: "sbu", isChoice: true, isMultiChoice: true };
  }

  private _getDefaultRoleTitle(level: number): string {
    return getDefaultRoleTitleForLevel(level);
  }

  private async _getRoleFieldInfo(): Promise<{ name: string; isChoice: boolean }> {
    try {
      const fields = await this.getRoleMatrixFields();
      const candidate = (fields || []).find((f) => {
        const intName = (f.InternalName || "").toLowerCase();
        const title = (f.Title || "").toLowerCase();
        return (
          intName === "role" ||
          intName === "userrole" ||
          intName === "user_role" ||
          intName === "cerrole" ||
          intName === "roletitle" ||
          title === "role" ||
          title === "user role"
        );
      });
      if (candidate && candidate.InternalName) {
        return {
          name: candidate.InternalName,
          isChoice: (candidate.TypeAsString || "").toLowerCase() === "choice",
        };
      }
    } catch {
      // ignore
    }
    return { name: "role", isChoice: true };
  }

  private async _getApprovalLevelFieldName(): Promise<string> {
    const info = await this._getApprovalLevelFieldInfo();
    return info.name;
  }

  // ---------------------------------------------------------------------------
  // 0. SBU Master & Dropdown Choice Fields from SharePoint List Schema
  // ---------------------------------------------------------------------------

  /**
   * What: Fetches SBU records from SharePoint `SBUMaster`, sorts by `sortOrder`, registers them in memory, and falls back to defaults if unavailable.
   * Why: Drives dynamic SBU dropdowns, Admin Role Matrix rows, and report groupings without hardcoded list constraints.
   * When: Called during app initialization, Create/Change CER mount, Reports mount, and Admin Console loads.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getSBUs(forceRefresh = false): Promise<ISBUItem[]> {
    const CACHE_TTL_MS = 60000;
    const now = Date.now();
    if (!forceRefresh && this._cachedSBUs && now - this._cachedSBUs.timestamp < CACHE_TTL_MS) {
      return this._cachedSBUs.data;
    }
    if (!forceRefresh && this._inFlightSBUs) {
      return this._inFlightSBUs;
    }

    const defaultFallback: ISBUItem[] = [
      { title: "RJ North", sbuCode: "RJ_NORTH", isActive: true, sortOrder: 1 },
      { title: "RJ South", sbuCode: "RJ_SOUTH", isActive: true, sortOrder: 2 },
      { title: "CBOS", sbuCode: "CBOS", isActive: true, sortOrder: 3 },
      { title: "RAVA", sbuCode: "RAVA", isActive: true, sortOrder: 4 },
    ];

    const fetchPromise = (async () => {
      try {
        const rawItems = await this._sp.getListItems<any>(SP_LISTS.SBU_MASTER, {
          select: "Id,Title,sbuCode,SBUCode,isActive,IsActive,sortOrder,SortOrder",
          orderby: "sortOrder asc,Id asc",
          top: 100,
        });

        if (Array.isArray(rawItems) && rawItems.length > 0) {
          const items: ISBUItem[] = rawItems
            .map((r) => {
              const title = String(r.Title || "").trim();
              const code = String(r.sbuCode || r.SBUCode || toStableSbuCode(title)).trim().toUpperCase();
              const active = r.isActive !== undefined ? Boolean(r.isActive) : (r.IsActive !== undefined ? Boolean(r.IsActive) : true);
              const sort = Number(r.sortOrder !== undefined ? r.sortOrder : (r.SortOrder !== undefined ? r.SortOrder : 99));
              return {
                id: String(r.Id),
                title,
                sbuCode: code,
                isActive: active,
                sortOrder: isNaN(sort) ? 99 : sort,
              };
            })
            .filter((s) => Boolean(s.title));

          if (items.length > 0) {
            items.sort((a, b) => a.sortOrder - b.sortOrder);
            registerSbuItems(items);
            this._cachedSBUs = { data: items, timestamp: Date.now() };
            return items;
          }
        }
      } catch (err) {
        console.warn("[SharePointCERDataService] Warning querying SBUMaster list, using default fallback:", err);
      }

      registerSbuItems(defaultFallback);
      this._cachedSBUs = { data: defaultFallback, timestamp: Date.now() };
      return defaultFallback;
    })();

    this._inFlightSBUs = fetchPromise;
    try {
      const res = await fetchPromise;
      return res;
    } finally {
      this._inFlightSBUs = null;
    }
  }

  /**
   * What: Creates a new Strategic Business Unit item inside `SBUMaster` with normalized `sbuCode`, active flag, and `sortOrder`.
   * Why: Allows Admins to onboard new SBUs directly from Admin Console while preventing duplicate codes/names.
   * When: Invoked when submitting the `Add SBU` modal in `UserManagementTab`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async createSBU(sbu: { title: string; sbuCode?: string; isActive?: boolean; sortOrder?: number }): Promise<ISBUItem> {
    const title = String(sbu.title || "").trim();
    if (!title) {
      throw new Error("SBU Title is required.");
    }
    const currentSBUs = await this.getSBUs();
    if (currentSBUs.some((s) => s.title.toLowerCase() === title.toLowerCase())) {
      throw new Error(`SBU with name '${title}' already exists.`);
    }

    let code = (sbu.sbuCode || toStableSbuCode(title)).trim().toUpperCase();
    if (!sbu.sbuCode) {
      let suffix = 2;
      const baseCode = code;
      while (currentSBUs.some((s) => (s.sbuCode || "").toUpperCase() === code)) {
        code = `${baseCode}_${suffix++}`;
      }
    }
    const active = sbu.isActive !== false;
    const maxSort = currentSBUs.reduce((max, s) => Math.max(max, Number(s.sortOrder) || 0), 0);
    const sort = Number(sbu.sortOrder !== undefined ? sbu.sortOrder : maxSort + 1);

    const payload: Record<string, any> = {
      Title: title,
      sbuCode: code,
      isActive: active,
      sortOrder: sort,
    };

    let createdId = "";
    try {
      const created = await this._sp.createListItem<any>(SP_LISTS.SBU_MASTER, payload);
      if (created && created.Id) {
        createdId = String(created.Id);
      }
    } catch (createErr) {
      // Fallback for casing variations (e.g. SBUCode, IsActive, SortOrder)
      try {
        const altPayload = {
          Title: title,
          SBUCode: code,
          IsActive: active,
          SortOrder: sort,
        };
        const createdAlt = await this._sp.createListItem<any>(SP_LISTS.SBU_MASTER, altPayload);
        if (createdAlt && createdAlt.Id) {
          createdId = String(createdAlt.Id);
        }
      } catch (altErr) {
        throw new Error(
          `Failed to create SBU '${title}' in SBUMaster list: ${createErr instanceof Error ? createErr.message : String(createErr)}`
        );
      }
    }

    const newItem: ISBUItem = {
      id: createdId,
      title,
      sbuCode: code,
      isActive: active,
      sortOrder: sort,
    };

    // Invalidate caches and register new SBU
    this._cachedSBUs = null;
    this._cachedFieldChoices = undefined;
    this._cachedWorkflowLevels.clear();
    await this.getSBUs(true);

    return newItem;
  }

  /**
   * What: Resolves Choice field options (`cat`, `payable`, `cbudget`, `jv`, and active `SBUMaster` SBUs) from SharePoint metadata.
   * Why: Keeps Create/Change CER dropdown values aligned with SharePoint Choice schema and active `SBUMaster` entries.
   * When: Loaded by Create CER, Change CER, and Filter bars with caching and `inFlight` deduplication.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getFieldChoices(forceRefresh = false): Promise<IFieldChoices> {
    if (!forceRefresh && this._cachedFieldChoices) {
      return this._cachedFieldChoices;
    }

    // Load active SBUs from SBUMaster
    const sbus = await this.getSBUs(forceRefresh).catch(() => []);
    const activeSbuTitles = sbus.filter((s) => s.isActive).map((s) => s.title);

    try {
      let fields: Array<{ InternalName: string; Title: string; Choices: string[]; DefaultValue: string }> = [];
      try {
        fields = await this._sp.getListFields(SP_LISTS.CER_PROPOSALS, {
          filter: "TypeAsString eq 'Choice'",
          select: "InternalName,Title,Choices,DefaultValue",
        });
      } catch {
        fields = [];
      }

      if (fields.length > 0) {
        const choicesMap: Record<string, string[]> = {};
        for (const f of fields) {
          const internalName = String(f.InternalName || "");
          if (Array.isArray(f.Choices) && f.Choices.length > 0) {
            choicesMap[internalName] = f.Choices.map((c: string) => String(c).trim()).filter(Boolean);
          }
        }

        const resolved: IFieldChoices = {
          sbu: activeSbuTitles.length > 0 ? activeSbuTitles : (choicesMap.sbu && choicesMap.sbu.length > 0 ? choicesMap.sbu : DEFAULT_FIELD_CHOICES.sbu),
          cat: (choicesMap.category || choicesMap.cat) && (choicesMap.category || choicesMap.cat).length > 0 ? (choicesMap.category || choicesMap.cat) : DEFAULT_FIELD_CHOICES.cat,
          currency: choicesMap.currency && choicesMap.currency.length > 0 ? choicesMap.currency : DEFAULT_FIELD_CHOICES.currency,
          payable: choicesMap.payable && choicesMap.payable.length > 0 ? choicesMap.payable : DEFAULT_FIELD_CHOICES.payable,
          cbudget: (choicesMap.currentBudgeted || choicesMap.cbudget) && (choicesMap.currentBudgeted || choicesMap.cbudget).length > 0 ? (choicesMap.currentBudgeted || choicesMap.cbudget) : DEFAULT_FIELD_CHOICES.cbudget,
          cb_currency: (choicesMap.currentBudgetCurrency || choicesMap.cb_currency) && (choicesMap.currentBudgetCurrency || choicesMap.cb_currency).length > 0 ? (choicesMap.currentBudgetCurrency || choicesMap.cb_currency) : DEFAULT_FIELD_CHOICES.cb_currency,
          jv: (choicesMap.jointVenture || choicesMap.jv) && (choicesMap.jointVenture || choicesMap.jv).length > 0 ? (choicesMap.jointVenture || choicesMap.jv) : DEFAULT_FIELD_CHOICES.jv,
          jv_recoverable: (choicesMap.jvRecoverable || choicesMap.jv_recoverable) && (choicesMap.jvRecoverable || choicesMap.jv_recoverable).length > 0 ? (choicesMap.jvRecoverable || choicesMap.jv_recoverable) : DEFAULT_FIELD_CHOICES.jv_recoverable,
          jv_budget: (choicesMap.jvBudgeted || choicesMap.jv_budget) && (choicesMap.jvBudgeted || choicesMap.jv_budget).length > 0 ? (choicesMap.jvBudgeted || choicesMap.jv_budget) : DEFAULT_FIELD_CHOICES.jv_budget,
          status: Array.from(
            new Set(
              (choicesMap.status && choicesMap.status.length > 0 ? choicesMap.status : DEFAULT_FIELD_CHOICES.status)
                .map((s: string) => (s === "Approval" ? "In Approval" : s.trim()))
                .concat(["In Approval", "Approved", "Draft", "Rejected", "Send Back"])
                .filter(Boolean)
            )
          ),
        };

        this._cachedFieldChoices = resolved;
        return resolved;
      }
    } catch (e) {
      console.warn("[SharePointCERDataService] Error querying choice fields from CERProposals list, using default field choices:", e);
    }

    const fallbackSbus = activeSbuTitles.length > 0 ? activeSbuTitles : DEFAULT_FIELD_CHOICES.sbu;
    const fallbackResolved: IFieldChoices = {
      ...DEFAULT_FIELD_CHOICES,
      sbu: fallbackSbus,
    };
    this._cachedFieldChoices = fallbackResolved;
    return fallbackResolved;
  }

  // ---------------------------------------------------------------------------
  // 1. CERProposals Operations
  // ---------------------------------------------------------------------------

  /**
   * What: Retrieves all CER proposals from SharePoint `CERProposals` via paginated reads with cache and request deduplication.
   * Why: Supplies the full proposal dataset for Pending Approvals filtering, Reports, and dashboard counts without 5,000-item truncation.
   * When: Called on Pending Approvals, Reports, and admin views (with `forceRefresh` after mutations).
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getAllProposals(forceRefresh: boolean = false): Promise<ICERProposal[]> {
    const now = Date.now();
    const CACHE_TTL_MS = 60000; // 60s cache avoids duplicate queries during tab navigation

    if (forceRefresh) {
      this._cachedProposals = null;
      this._inFlightProposals = null;
    } else {
      if (this._cachedProposals && now - this._cachedProposals.timestamp < CACHE_TTL_MS) {
        return this._cachedProposals.data.map((p) => ({ ...p }));
      }

      if (this._inFlightProposals) {
        const res = await this._inFlightProposals;
        return res.map((p) => ({ ...p }));
      }
    }

    const fetchPromise = (async () => {
      const candidateLists = [SP_LISTS.CER_PROPOSALS, SP_LISTS.CER_PROPOSALS_HISTORY];
      let lastErr: any = null;

      for (const listName of candidateLists) {
        try {
          let items: any[] = [];
          const fetchItems = typeof this._sp.getAllListItems === "function"
            ? (opts: any) => this._sp.getAllListItems(listName, opts)
            : (opts: any) => this._sp.getListItems(listName, opts);
          // Memoized $expand probing: tries the last known working tuple first to avoid wasted 400 Bad Request calls
          const expandStrategies: Array<{ expand?: string; select?: string }> = [
            {
              expand: "cerOwner,Author,Editor,pendingWithEmail",
              select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name,Author/Id,Author/Title,Author/EMail,Editor/Id,Editor/Title,Editor/EMail,pendingWithEmail/Id,pendingWithEmail/Title,pendingWithEmail/EMail,pendingWithEmail/Name",
            },
            {
              expand: "cerOwner,Author,Editor,pendingWith",
              select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name,Author/Id,Author/Title,Author/EMail,Editor/Id,Editor/Title,Editor/EMail,pendingWith/Id,pendingWith/Title,pendingWith/EMail,pendingWith/Name",
            },
            {
              expand: "cerOwner,Author,Editor",
              select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name,Author/Id,Author/Title,Author/EMail,Editor/Id,Editor/Title,Editor/EMail",
            },
            {
              expand: "cerOwner",
              select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name",
            },
            {},
          ];

          const orderedIndices =
            this._workingProposalExpandIdx !== null && listName === SP_LISTS.CER_PROPOSALS
              ? [
                  this._workingProposalExpandIdx,
                  ...expandStrategies.map((_, idx) => idx).filter((idx) => idx !== this._workingProposalExpandIdx),
                ]
              : expandStrategies.map((_, idx) => idx);

          let fetchedSuccess = false;
          let lastQueryErr: any = null;
          for (const idx of orderedIndices) {
            const strat = expandStrategies[idx];
            try {
              const queryOpts: Record<string, any> = {
                top: 4800,
                orderby: "Created desc",
              };
              if (strat.expand) queryOpts.expand = strat.expand;
              if (strat.select) queryOpts.select = strat.select;
              items = await fetchItems(queryOpts);
              if (listName === SP_LISTS.CER_PROPOSALS) {
                this._workingProposalExpandIdx = idx;
              }
              fetchedSuccess = true;
              break;
            } catch (qErr) {
              lastQueryErr = qErr;
            }
          }
          if (!fetchedSuccess && lastQueryErr) {
            throw lastQueryErr;
          }
          const mapped = items
            .filter((item: Record<string, unknown>) => {
              const no = String(item.cerPrId || item.cerPrNo || item.cerprno || item.Title || "");
              const status = String(item.Status || item.cerStatus || item.status || "");
              return !no.toUpperCase().startsWith("CER-COUNTER-") && status !== "SystemCounter";
            })
            .map((item: Record<string, unknown>) =>
              this._mapSharePointItemToProposal(item),
            );
          this._cachedProposals = { data: mapped, timestamp: Date.now() };
          // Prime individual proposal lookup cache
          for (const p of mapped) {
            if (p.cerprno) {
              this._cachedProposalByNumber.set(p.cerprno.trim().toUpperCase(), {
                data: p,
                timestamp: Date.now(),
              });
            }
          }
          return mapped;
        } catch (e) {
          lastErr = e;
        }
      }

      console.error(
        "[SharePointCERDataService] Failed to query CERProposals list from SharePoint:",
        lastErr,
      );
      throw new Error(
        `Unable to load CER proposals from SharePoint: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
      );
    })();

    this._inFlightProposals = fetchPromise;
    try {
      const res = await fetchPromise;
      return res.map((p) => ({ ...p }));
    } finally {
      this._inFlightProposals = null;
    }
  }

  /**
   * What: Retrieves proposals owned or created by the current user using server-side OData `$filter` queries.
   * Why: Avoids downloading the full enterprise `CERProposals` dataset on personal views while respecting identity aliases.
   * When: Invoked by `ProposalListView` (My CER Proposals).
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getMyProposals(
    userEmail: string,
    userName?: string,
    forceRefresh: boolean = false,
  ): Promise<ICERProposal[]> {
    if (!userEmail && !userName) {
      return [];
    }
    const cleanEmail = (userEmail || "").trim().toLowerCase();
    const candidateLists = [SP_LISTS.CER_PROPOSALS];
    let lastErr: any = null;

    for (const listName of candidateLists) {
      try {
        let items: any[] = [];
        const fetchItems = typeof this._sp.getListItems === "function"
          ? (opts: any) => this._sp.getListItems(listName, opts)
          : (opts: any) => this._sp.getAllListItems(listName, opts);

        const safeEmail = cleanEmail.replace(/'/g, "''");
        try {
          items = await fetchItems({
            filter: `cerOwner/EMail eq '${safeEmail}' or Author/EMail eq '${safeEmail}'`,
            top: 4800,
            orderby: "Created desc",
            expand: "cerOwner,Author,Editor",
            select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name,Author/Id,Author/Title,Author/EMail,Editor/Id,Editor/Title,Editor/EMail",
          });
        } catch {
          // If server-side compound filter on Person column fails, fallback to client-side filtering over cached proposals
          const all = await this.getAllProposals(forceRefresh);
          return all.filter((p) => {
            const pOwner = (p.owner_email || "").trim().toLowerCase();
            const pAuthor = (p.created_by || "").trim().toLowerCase();
            return pOwner === cleanEmail || (userName && (p.owname || "").toLowerCase() === userName.toLowerCase()) || pAuthor === cleanEmail;
          });
        }

        const mapped = items
          .filter((item: Record<string, unknown>) => {
            const no = String(item.cerPrId || item.cerPrNo || item.cerprno || item.Title || "");
            const status = String(item.Status || item.cerStatus || item.status || "");
            return !no.toUpperCase().startsWith("CER-COUNTER-") && status !== "SystemCounter";
          })
          .map((item: Record<string, unknown>) =>
            this._mapSharePointItemToProposal(item),
          );
        return mapped;
      } catch (e) {
        lastErr = e;
      }
    }

    const all = await this.getAllProposals(forceRefresh);
    return all.filter((p) => {
      const pOwner = (p.owner_email || "").trim().toLowerCase();
      const pAuthor = (p.created_by || "").trim().toLowerCase();
      return (
        pOwner === cleanEmail ||
        (userName && (p.owname || "").toLowerCase() === userName.toLowerCase()) ||
        pAuthor === cleanEmail
      );
    });
  }

  /**
   * What: Fetches a single CER proposal (active or historical snapshot) by Proposal ID / Proposal No.
   * Why: Supports direct deep links (`#display/<id>`, `#change/<id>`) and cross-version lookups without scanning all items.
   * When: Called when opening View CER, Change CER, or Proposal History records.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getProposalByNumber(
    cerprno: string,
    forceRefresh: boolean = false,
  ): Promise<ICERProposal | null> {
    const key = (cerprno || "").trim().toUpperCase();
    if (key.startsWith("CER-COUNTER-")) {
      return null;
    }
    const now = Date.now();
    const CACHE_TTL_MS = 25000;

    if (!forceRefresh) {
      const cached = this._cachedProposalByNumber.get(key);
      if (cached && now - cached.timestamp < CACHE_TTL_MS) {
        return { ...cached.data };
      }
      if (this._cachedProposals && now - this._cachedProposals.timestamp < CACHE_TTL_MS) {
        const found = this._cachedProposals.data.find(
          (p) =>
            (p.cer_proposal_id || "").trim().toUpperCase() === key ||
            (p.cerprno || "").trim().toUpperCase() === key ||
            (p.proposal_no || "").trim().toUpperCase() === key,
        );
        if (found) {
          this._cachedProposalByNumber.set(key, { data: found, timestamp: now });
          if (found.cer_proposal_id) {
            this._cachedProposalByNumber.set(found.cer_proposal_id.trim().toUpperCase(), { data: found, timestamp: now });
          }
          if (found.proposal_no) {
            this._cachedProposalByNumber.set(found.proposal_no.trim().toUpperCase(), { data: found, timestamp: now });
          }
          return { ...found };
        }
      }
    }

    const inFlight = this._inFlightProposalByNumber.get(key);
    if (!forceRefresh && inFlight) {
      const res = await inFlight;
      return res ? { ...res } : null;
    }

    const fetchPromise = (async () => {
      const candidateLists = [SP_LISTS.CER_PROPOSALS, SP_LISTS.CER_PROPOSALS_HISTORY];
      let lastErr: any = null;
      const safeFilterVal = escapeODataString(cerprno);

      for (const listName of candidateLists) {
        try {
          let items: any[] = [];
          // Tier 1: With full Person & System expansion (cerOwner, Author, Editor, pendingWithEmail)
          try {
            items = await this._sp.getListItems(listName, {
              filter: `cerPrId eq '${safeFilterVal}' or proposalNo eq '${safeFilterVal}' or Title eq '${safeFilterVal}'`,
              orderby: "Modified desc",
              expand: "cerOwner,Author,Editor,pendingWithEmail",
              select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name,Author/Id,Author/Title,Author/EMail,Editor/Id,Editor/Title,Editor/EMail,pendingWithEmail/Id,pendingWithEmail/Title,pendingWithEmail/EMail,pendingWithEmail/Name",
              top: 1,
            });
          } catch (t1PendingErr) {
            try {
              items = await this._sp.getListItems(listName, {
                filter: `cerPrId eq '${safeFilterVal}' or proposalNo eq '${safeFilterVal}' or Title eq '${safeFilterVal}'`,
                orderby: "Modified desc",
                expand: "cerOwner,Author,Editor",
                select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name,Author/Id,Author/Title,Author/EMail,Editor/Id,Editor/Title,Editor/EMail",
                top: 1,
              });
            } catch (t1Err) {
              // Tier 2: With cerOwner only
              try {
                items = await this._sp.getListItems(listName, {
                  filter: `cerPrId eq '${safeFilterVal}' or Title eq '${safeFilterVal}' or proposalNo eq '${safeFilterVal}'`,
                  orderby: "Modified desc",
                  expand: "cerOwner",
                  select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name",
                  top: 1,
                });
              } catch (t2Err) {
                // Tier 3: Fetch recent list items with expand and match in memory
                try {
                  const allItems = await this._sp.getListItems(listName, {
                    top: 4800,
                    orderby: "Created desc",
                    expand: "cerOwner,Author,Editor",
                    select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name,Author/Id,Author/Title,Author/EMail,Editor/Id,Editor/Title,Editor/EMail",
                  });
                items = allItems.filter(
                  (it: any) =>
                    (it.cerPrId && it.cerPrId === cerprno) ||
                    (it.cerPrNo && it.cerPrNo === cerprno) ||
                    it.Title === cerprno ||
                    (it.proposalNo && it.proposalNo === cerprno) ||
                    (it.proposal_no && it.proposal_no === cerprno),
                );
              } catch (t3Err) {
                items = [];
              }
            }
          }
        }

          if (items.length > 0) {
            const mapped = this._mapSharePointItemToProposal(items[0]);
            this._cachedProposalByNumber.set(key, { data: mapped, timestamp: Date.now() });
            return mapped;
          }
        } catch (e) {
          lastErr = e;
        }
      }

      if (lastErr) {
        console.error(`[SharePointCERDataService] Failed to query proposal '${cerprno}' from SharePoint:`, lastErr);
        throw new Error(
          `Unable to load proposal '${cerprno}' from SharePoint: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
        );
      }

      return null;
    })();

    this._inFlightProposalByNumber.set(key, fetchPromise);
    try {
      const res = await fetchPromise;
      return res ? { ...res } : null;
    } finally {
      this._inFlightProposalByNumber.delete(key);
    }
  }

  /**
   * Concurrency-safe atomic proposal number allocation (Phase 4 Issue 1).
   *
   * Utilizes an optimistic Compare-and-Swap (CAS) pattern backed by a dedicated
   * counter record in CERProposals ('CER-COUNTER-{year}').
   *
   * Concurrency is enforced by SharePoint's native ETag conditional MERGE (If-Match: etag).
   * If two requests race to allocate the same number, one succeeds (204) and the other
   * receives HTTP 412 (Precondition Failed). On HTTP 412, the allocator re-reads the counter
   * and retries the CAS update with jittered backoff.
   * What: Atomically allocates the next sequential `CER-YYYY-NNNN` ID using ETag Compare-And-Swap on SharePoint `CERNumberCounter`.
   * When: Invoked during `createProposal` when creating a new CER proposal.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async generateProposalNumber(): Promise<string> {
    const year = new Date().getFullYear();
    const prefix = `CER-${year}-`;
    const counterIdentifier = `CER-COUNTER-${year}`;
    const listName = SP_LISTS.CER_PROPOSALS;
    const maxCasAttempts = 5;

    for (let attempt = 1; attempt <= maxCasAttempts; attempt++) {
      try {
        // 1. Query for existing sequence counter item in SharePoint
        let counterItems: any[] = [];
        try {
          counterItems = await this._sp.getListItems(listName, {
            filter: `cerPrId eq '${counterIdentifier}' or Title eq '${counterIdentifier}'`,
            select: "Id,Title,cerPrId,amount",
            top: 1,
          });
        } catch {
          try {
            counterItems = await this._sp.getListItems(listName, {
              filter: `Title eq '${counterIdentifier}'`,
              select: "Id,Title,amount",
              top: 1,
            });
          } catch {
            const allItems = await this._sp.getListItems<any>(listName, {
              select: "Id,Title,amount",
              top: 4800,
            });
            counterItems = allItems.filter(
              (it) => it.cerPrId === counterIdentifier || it.cerPrNo === counterIdentifier || it.Title === counterIdentifier,
            );
          }
        }

        let counterItem = counterItems && counterItems.length > 0 ? counterItems[0] : null;

        // 2. If no counter item exists, allocate next sequence directly from real proposals in CERProposals
        // This ensures CERProposals is never polluted with dummy counter records and avoids SharePoint 'Required info' warnings
        if (!counterItem) {
          let highest = 0;
          try {
            let existingItems: any[] = [];
            try {
              existingItems = await this._sp.getListItems<any>(listName, {
                select: "Id,Title,cerPrId,proposalNo",
                top: 4800,
                orderby: "Created desc",
              });
            } catch {
              existingItems = await this._sp.getListItems<any>(listName, {
                select: "Id,Title",
                top: 4800,
                orderby: "Created desc",
              });
            }
            for (const item of existingItems) {
              const no = String(item.cerPrId || item.cerPrNo || item.cerprno || item.Title || "");
              if (no.startsWith(prefix) && !no.startsWith("CER-COUNTER-")) {
                const numPart = parseInt(no.replace(prefix, ""), 10);
                if (!isNaN(numPart) && numPart > highest) {
                  highest = numPart;
                }
              }
            }
          } catch (scanErr) {
            console.warn("[SharePointCERDataService] Warning scanning baseline sequence:", scanErr);
          }

          const inMemoryHighest = this._lastAllocatedSequenceMap.get(year) || 0;
          const nextSeq = Math.max(highest, inMemoryHighest) + 1;
          this._lastAllocatedSequenceMap.set(year, nextSeq);
          return `${prefix}${("0000" + nextSeq).slice(-4)}`;
        }

        // 3. Extract current sequence and ETag for Compare-and-Swap
        const spId = counterItem.Id;
        const currentSeq = Number(counterItem.amount ?? counterItem.revisionCount ?? counterItem.revision_count ?? 0);
        const nextSeq = currentSeq + 1;
        const etag =
          counterItem["@odata.etag"] ||
          counterItem["odata.etag"] ||
          counterItem.__metadata?.etag ||
          undefined;

        // 4. Perform atomic CAS update with ETag conditional MERGE
        try {
          await this._sp.updateListItem(
            listName,
            spId,
            {
              amount: nextSeq,
            },
            etag,
          );

          // Atomic allocation succeeded!
          return `${prefix}${("0000" + nextSeq).slice(-4)}`;
        } catch (updateErr: any) {
          const isConflict =
            String(updateErr?.message || "").indexOf("HTTP 412") !== -1 ||
            String(updateErr?.message || "").indexOf("Concurrency conflict") !== -1 ||
            String(updateErr?.message || "").indexOf("412") !== -1;

          if (isConflict && attempt < maxCasAttempts) {
            console.warn(
              `[SharePointCERDataService] CAS sequence conflict on ${counterIdentifier} (attempt ${attempt}/${maxCasAttempts}). Retrying...`,
            );
            await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 150));
            continue;
          }

          throw updateErr;
        }
      } catch (loopErr: any) {
        if (attempt >= maxCasAttempts) {
          console.error(
            `[SharePointCERDataService] Failed to allocate atomic proposal number after ${maxCasAttempts} attempts:`,
            loopErr,
          );
          throw new Error(
            `Unable to allocate a unique CER Proposal Number due to high concurrent submission traffic. Please retry. (Details: ${loopErr instanceof Error ? loopErr.message : String(loopErr)})`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 150));
      }
    }

    throw new Error(
      "Unable to allocate unique CER Proposal Number: Max retry attempts exceeded.",
    );
  }

  /**
   * Intelligently executes a SharePoint list item create or update operation with automatic
   * recovery if SharePoint rejects properties that do not exist on the list schema.
   *
   * If SharePoint returns HTTP 400 "The property 'X' does not exist on type '...'", this helper
   * extracts the offending property name 'X', removes it from the payload (or tries its alternative
   * casing if known, e.g. RequestDate <-> requestDate), and retries the operation.
   */
  private async _executeWithFieldFallback<T = void>(
    action: (payload: Record<string, any>) => Promise<T>,
    initialPayload: Record<string, any>,
    maxRetries: number = 10
  ): Promise<T> {
    const payload: Record<string, any> = { ...initialPayload };
    // Safety check: always strip legacy internal properties that do not exist on modern lists
    delete payload.cerprno;
    delete payload.cerPrNo;
    delete payload.proposal_no;
    delete payload.owname;
    delete payload.owner_email;
    delete payload.Attachments;
    delete payload.attachments;
    delete payload.AttachmentFiles;
    delete payload.attachmentFiles;

    let attempts = 0;

    while (attempts <= maxRetries) {
      try {
        return await action(payload);
      } catch (err: any) {
        attempts++;
        const errMsg = String(err?.message || "");

        if (errMsg.toLowerCase().indexOf("history") !== -1) {
          this._cachedHistoryFields = null;
        }

        // Concurrency conflicts (HTTP 412) must never be swallowed or retried with stripped fields
        if (errMsg.indexOf("HTTP 412") !== -1 || errMsg.indexOf("Concurrency conflict") !== -1 || errMsg.indexOf("412") !== -1) {
          throw err;
        }

        // Handle OData deserializer crashes & Collection/Nullable type mismatches (e.g. null sent to Collection(Edm.Int32)[Nullable=False])
        if (
          errMsg.indexOf("Collection(Edm.Int32)") !== -1 ||
          errMsg.indexOf("does not allow null values") !== -1 ||
          errMsg.indexOf("A null value was found for the property") !== -1 ||
          errMsg.indexOf("ODataJsonLightPropertyAndValueDeserializer") !== -1 ||
          errMsg.indexOf("StartArray") !== -1 ||
          errMsg.indexOf("StartObject") !== -1 ||
          (errMsg.indexOf("InvalidClientQueryException") !== -1 && (errMsg.indexOf("Deserializer") !== -1 || errMsg.indexOf("pendingWithEmailId") !== -1))
        ) {
          console.warn("[SharePointCERDataService] SharePoint OData type mismatch / Collection constraint encountered. Sanitizing Person payload and retrying...", errMsg);
          let modified = false;

          const isStartArrayExpected =
            errMsg.indexOf("A 'StartArray' node was expected") !== -1 ||
            errMsg.indexOf("StartArray") !== -1 ||
            errMsg.indexOf("Collection(Edm.Int32)") !== -1 ||
            errMsg.indexOf("ODataJsonLightPropertyAndValueDeserializer") !== -1;

          const isStartObjectExpected =
            errMsg.indexOf("A 'StartObject' node was expected") !== -1;

          const isPrimitiveExpected =
            errMsg.indexOf("Cannot convert a primitive value") !== -1 ||
            errMsg.indexOf("primitive value was found") !== -1 ||
            errMsg.indexOf("A 'PrimitiveValue' node was expected") !== -1;

          if (isStartArrayExpected) {
            SharePointCERDataService._preferFlatPersonArray = true;
          }

          // SharePoint multi-person column pendingWithEmailId:
          // Under odata=nometadata (used by SPHttpClient REST), SharePoint strictly requires a flat array: [1, 2] (or []).
          // Under odata=verbose, SharePoint requires { results: [1, 2] } (or { results: [] }).
          // Under single-person field configuration, SharePoint requires a scalar number (or null).
          if (payload.pendingWithEmailId !== undefined) {
            if (isStartArrayExpected) {
              // Convert object { results: [...] }, number, or null to flat array number[]
              if (payload.pendingWithEmailId && typeof payload.pendingWithEmailId === "object" && !Array.isArray(payload.pendingWithEmailId)) {
                const resArr = (payload.pendingWithEmailId as any).results;
                payload.pendingWithEmailId = Array.isArray(resArr) ? resArr : [];
                modified = true;
              } else if (payload.pendingWithEmailId === null) {
                payload.pendingWithEmailId = [];
                modified = true;
              } else if (typeof payload.pendingWithEmailId === "number") {
                payload.pendingWithEmailId = [payload.pendingWithEmailId];
                modified = true;
              }
            } else if (isStartObjectExpected) {
              // Convert flat array or scalar to { results: [...] }
              if (Array.isArray(payload.pendingWithEmailId)) {
                payload.pendingWithEmailId = { results: payload.pendingWithEmailId };
                modified = true;
              } else if (payload.pendingWithEmailId === null) {
                payload.pendingWithEmailId = { results: [] };
                modified = true;
              } else if (typeof payload.pendingWithEmailId === "number") {
                payload.pendingWithEmailId = { results: [payload.pendingWithEmailId] };
                modified = true;
              }
            } else if (isPrimitiveExpected) {
              // Convert collection to scalar
              if (Array.isArray(payload.pendingWithEmailId)) {
                payload.pendingWithEmailId = payload.pendingWithEmailId.length > 0 ? payload.pendingWithEmailId[0] : null;
                modified = true;
              } else if (payload.pendingWithEmailId && typeof payload.pendingWithEmailId === "object") {
                const resArr = (payload.pendingWithEmailId as any).results;
                payload.pendingWithEmailId = Array.isArray(resArr) && resArr.length > 0 ? resArr[0] : null;
                modified = true;
              }
            } else {
              // Default collection null-safety: if null sent to Collection(Edm.Int32)[Nullable=False]
              if (payload.pendingWithEmailId === null) {
                payload.pendingWithEmailId = SharePointCERDataService._preferFlatPersonArray ? [] : { results: [] };
                modified = true;
              }
            }
          }

          const nullPropMatch =
            /A null value was found for the property named '([^']+)'/i.exec(errMsg) ||
            /null value was found for.*property named '([^']+)'/i.exec(errMsg);
          if (nullPropMatch && nullPropMatch[1]) {
            const problematicKey = nullPropMatch[1];
            if (problematicKey === "pendingWithEmailId") {
              payload.pendingWithEmailId = isStartArrayExpected || SharePointCERDataService._preferFlatPersonArray ? [] : { results: [] };
              modified = true;
            } else if (payload[problematicKey] === null || payload[problematicKey] === undefined) {
              payload[problematicKey] = [];
              modified = true;
            } else {
              delete payload[problematicKey];
              modified = true;
            }
          }

          if (modified && attempts <= maxRetries) {
            continue;
          }
        }

        // Match SharePoint REST error: "The property 'fieldName' does not exist on type '...'"
        const propMatch =
          /The property '([^']+)' does not exist/i.exec(errMsg) ||
          /property '([^']+)' does not exist/i.exec(errMsg) ||
          /field or property '([^']+)' does not exist/i.exec(errMsg) ||
          /column named '([^']+)' was not found/i.exec(errMsg) ||
          /field '([^']+)' does not exist/i.exec(errMsg) ||
          /navigation property '([^']+)'/i.exec(errMsg) ||
          /A parameter named '([^']+)' was not found/i.exec(errMsg);

        if (propMatch && propMatch[1]) {
          const missingProp = propMatch[1];
          console.warn(`[SharePointCERDataService] SharePoint reported property '${missingProp}' does not exist on list schema. Reconciling and retrying...`);

          delete payload[missingProp];

          // Handle known casing / schema variations:
          if (missingProp === "pendingWithEmailId" && !payload.pendingWithEmail && (initialPayload.pending_with_email || initialPayload.pendingWithEmail)) {
            payload.pendingWithEmail = initialPayload.pending_with_email || initialPayload.pendingWithEmail;
          } else if (missingProp === "RequestDate" && initialPayload.RequestDate && !payload.requestDate) {
            payload.requestDate = initialPayload.RequestDate;
          } else if (missingProp === "requestDate" && (initialPayload.requestDate || initialPayload.RequestDate) && !payload.RequestDate) {
            payload.RequestDate = initialPayload.requestDate || initialPayload.RequestDate;
          } else if (missingProp === "cerPrId" && !payload.CERProposalID && initialPayload.cerPrId) {
            payload.CERProposalID = initialPayload.cerPrId;
          } else if (missingProp === "proposalNo" && !payload.ProposalNo && initialPayload.proposalNo) {
            payload.ProposalNo = initialPayload.proposalNo;
          } else if (missingProp === "prName" && !payload.PrName && initialPayload.prName) {
            payload.PrName = initialPayload.prName;
          } else if (missingProp === "sbu" && !payload.SBU && initialPayload.sbu) {
            payload.SBU = initialPayload.sbu;
          } else if (missingProp === "status" && !payload.Status && initialPayload.status) {
            payload.Status = initialPayload.status;
          } else if (missingProp === "remarks" && !payload.Remarks && (initialPayload.remarks || initialPayload.Remarks)) {
            payload.Remarks = initialPayload.remarks || initialPayload.Remarks;
          } else if (missingProp === "Remarks" && !payload.remarks && (initialPayload.Remarks || initialPayload.remarks)) {
            payload.remarks = initialPayload.Remarks || initialPayload.remarks;
          } else if ((missingProp === "remarks" || missingProp === "Remarks") && !payload.GeneralRemarks && (initialPayload.remarks || initialPayload.Remarks)) {
            payload.GeneralRemarks = initialPayload.remarks || initialPayload.Remarks;
          } else if (missingProp === "preoperativeCost") {
            delete payload.preoperativeCost;
          }

          if (attempts <= maxRetries) {
            continue;
          }
        }

        // Handle SharePoint OData array/primitive type mismatches (e.g. multi-user vs single-user, multi-choice vs single-choice)
        const isStartArrayExpected =
          errMsg.indexOf("StartArray") !== -1 || errMsg.indexOf("Collection(Edm.Int32)") !== -1 ||
          /PrimitiveValue.*StartArray/i.test(errMsg) ||
          /A 'StartArray' node was expected/i.test(errMsg);

        if (isStartArrayExpected) {
          console.warn("[SharePointCERDataService] SharePoint expected an array (multi-value field). Converting candidate scalar fields to arrays and retrying...");
          let modified = false;

          // 1. Any Person/Lookup ID field provided as a primitive number
          for (const key of Object.keys(payload)) {
            if ((key.endsWith("Id") || key === "cerOwnerId") && typeof payload[key] === "number") {
              payload[key] = [payload[key]];
              modified = true;
            }
          }

          // 2. If already arrays or no *Id numbers found, candidate choice/text fields
          if (!modified) {
            const candidateMultiKeys = ["category", "Category", "sbu", "SBU", "payable", "Payable", "jointVenture", "JointVenture", "status", "Status"];
            for (const key of candidateMultiKeys) {
              if (typeof payload[key] === "string" && payload[key].trim() !== "") {
                payload[key] = [payload[key]];
                modified = true;
              }
            }
          }

          // 3. If still failing after converting, remove person/choice fields that might be invalid
          if (!modified) {
            if (payload.cerOwnerId !== undefined) {
              delete payload.cerOwnerId;
              modified = true;
            }
          }

          if (modified && attempts <= maxRetries) {
            continue;
          }
        }

        const isPrimitiveExpected =
          errMsg.indexOf("PrimitiveValue") !== -1 ||
          /StartArray.*PrimitiveValue/i.test(errMsg) ||
          /A 'PrimitiveValue' node was expected/i.test(errMsg);

        if (isPrimitiveExpected) {
          console.warn("[SharePointCERDataService] SharePoint expected a primitive value. Converting array fields to scalars and retrying...");
          let modified = false;
          for (const key of Object.keys(payload)) {
            if (key === "pendingWithEmailId") continue; // Never convert multi-person collection to null
            if (Array.isArray(payload[key])) {
              payload[key] = payload[key].length > 0 ? payload[key][0] : null;
              modified = true;
            } else if (payload[key] && typeof payload[key] === "object" && Array.isArray(payload[key].results)) {
              payload[key] = payload[key].results.length > 0 ? payload[key].results[0] : null;
              modified = true;
            }
          }
          if (modified && attempts <= maxRetries) {
            continue;
          }
        }

        // If error is about invalid DateTime conversion, strip date fields and retry
        if (
          errMsg.indexOf("DateTime") !== -1 ||
          errMsg.indexOf("Edm.DateTime") !== -1 ||
          errMsg.indexOf("was not recognized as a valid") !== -1
        ) {
          console.warn("[SharePointCERDataService] DateTime parsing failure reported by SharePoint. Removing date fields and retrying...");
          delete payload.startDate;
          delete payload.completionDate;
          delete payload.RequestDate;
          delete payload.requestDate;
          if (attempts <= maxRetries) {
            continue;
          }
        }

        // Handle SharePoint literal conversion errors (e.g. Cannot convert the literal '...' to the expected type 'Edm.Boolean')
        const literalMatch = /Cannot convert the literal '([\s\S]*?)' to the expected type/i.exec(errMsg);
        if (literalMatch && literalMatch[1]) {
          const literalVal = literalMatch[1];
          let strippedProp: string | null = null;
          for (const key of Object.keys(payload)) {
            const val = payload[key];
            const valStr = typeof val === "object" ? JSON.stringify(val) : String(val);
            if (
              valStr === literalVal ||
              literalVal.indexOf(valStr) !== -1 ||
              (typeof val === "string" && val.trim() === literalVal.trim())
            ) {
              strippedProp = key;
              delete payload[key];
              break;
            }
          }
          if (strippedProp) {
            console.warn(`[SharePointCERDataService] SharePoint cannot convert literal for property '${strippedProp}'. Stripping property and retrying...`);
            if (attempts <= maxRetries) {
              continue;
            }
          }
        }

        // If the error mentioned cerprno or similar legacy fields
        if (errMsg.toLowerCase().indexOf("cerprno") !== -1) {
          delete payload.cerprno;
          delete payload.cerPrNo;
          if (attempts <= maxRetries) {
            continue;
          }
        }

        // Re-throw if unhandled or exhausted retries
        throw err;
      }
    }

    throw new Error("Maximum retry attempts exceeded while reconciling SharePoint field schema.");
  }

  /**
   * Non-blocking queue helper that writes an email notification record to CERMailTrigger.
   * Power Automate picks this up, sends the email, and deletes the record upon successful delivery.
   */
  private async _triggerEmailNotification(payload: {
    cerPrId: string;
    scenario: string;
    recipientEmails: string;
    ccEmails?: string;
    emailSubject: string;
    emailBody: string;
    importance?: "High" | "Normal";
  }): Promise<void> {
    try {
      const cleanRecipients = (payload.recipientEmails || "").trim();
      if (!cleanRecipients) {
        console.warn(`[SharePointCERDataService] Skipping email trigger: recipientEmails is empty for scenario '${payload.scenario}'.`);
        return;
      }

      const itemPayload: Record<string, any> = {
        Title: `${payload.cerPrId} - ${payload.scenario}`,
        cerPrId: payload.cerPrId,
        scenario: payload.scenario,
        recipientEmails: cleanRecipients,
        ccEmails: (payload.ccEmails || "").trim(),
        emailSubject: payload.emailSubject,
        emailBody: payload.emailBody,
        importance: payload.importance || "Normal",
      };

      await this._sp.createListItem(SP_LISTS.CER_MAIL_TRIGGER, itemPayload);
      console.log(`[SharePointCERDataService] Queued email notification (${payload.scenario}) for ${payload.cerPrId}`);
    } catch (err) {
      console.warn(`[SharePointCERDataService] Warning: Failed to queue email notification to CERMailTrigger (${payload.scenario}):`, err);
    }
  }

  /**
   * Resolves all assigned approvers for a workflow level into verified SharePoint User IDs.
   * Validates existing user IDs via resolveUserById, and resolves unverified identities via ensureUser.
   * Fails truthfully if any required approver cannot be resolved.
   */
  private async _resolveApproversForStage(
    approvers: IUserRoleAssignment[],
    explicitEmails?: string,
    stageName = "Approval Stage"
  ): Promise<{ userIds: number[]; resolvedEmails: string[]; approverNames: string[] }> {
    const userIds: number[] = [];
    const resolvedEmails: string[] = [];
    const approverNames: string[] = [];

    // 1. Process all configured approvers for this stage
    for (const app of approvers) {
      let resolvedId: number | null = null;
      let resolvedEmail = (app.user_email || "").trim();
      let resolvedLogin = (app.login_name || "").trim();
      let resolvedName = (app.user_name || "").trim();

      // Validate an existing ID against the actual SharePoint user identity via resolveUserById
      if (app.user_id && typeof app.user_id === "number" && app.user_id > 0) {
        try {
          const verifiedUser = await PersonFieldService.resolveUserById(
            this._spHttpClient,
            this._siteUrl,
            app.user_id
          );
          if (verifiedUser && verifiedUser.Id === app.user_id) {
            resolvedId = verifiedUser.Id;
            if (!resolvedEmail && verifiedUser.Email) resolvedEmail = verifiedUser.Email;
            if (!resolvedLogin && verifiedUser.LoginName) resolvedLogin = verifiedUser.LoginName;
            if (!resolvedName && verifiedUser.Title) resolvedName = verifiedUser.Title;
          }
        } catch {
          // If resolveUserById fails or isn't verified, fall through to ensureUser
        }
      }

      // If not verified by ID, resolve using ensureUser with loginName or userEmail
      if (!resolvedId) {
        const identityToResolve = resolvedLogin || resolvedEmail;
        if (identityToResolve) {
          try {
            const ensured = await PersonFieldService.resolveUser(
              this._spHttpClient,
              this._siteUrl,
              identityToResolve
            );
            if (ensured && ensured.Id > 0) {
              resolvedId = ensured.Id;
              if (!resolvedEmail && ensured.Email) resolvedEmail = ensured.Email;
              if (!resolvedLogin && ensured.LoginName) resolvedLogin = ensured.LoginName;
              if (!resolvedName && ensured.Title) resolvedName = ensured.Title;
            }
          } catch (ensureErr: any) {
            console.error(`[SharePointCERDataService] Failed to resolve approver '${app.user_name || identityToResolve}' via ensureUser:`, ensureErr);
          }
        }
      }

      if (!resolvedId) {
        throw new Error(
          `Cannot submit CER for approval: Failed to resolve SharePoint User ID for assigned approver '${app.user_name || app.user_email || app.login_name}' in '${stageName}'. Please ensure the user has been added to the SharePoint site collection.`
        );
      }

      if (userIds.indexOf(resolvedId) === -1) {
        userIds.push(resolvedId);
      }

      const effectiveEmail = resolvedEmail || (resolvedLogin ? resolvedLogin.replace(/^i:0#\.f\|membership\|/i, "").replace(/^membership\|/i, "") : "");
      if (effectiveEmail && resolvedEmails.indexOf(effectiveEmail) === -1) {
        resolvedEmails.push(effectiveEmail);
      }
      const effectiveName = resolvedName || effectiveEmail;
      if (effectiveName && approverNames.indexOf(effectiveName) === -1) {
        approverNames.push(effectiveName);
      }
    }

    // 2. Process any explicitly supplied pending emails (e.g. from existing proposal or rework)
    if (explicitEmails) {
      const extraEmails = explicitEmails.split(/[;,]/).map((e) => e.trim()).filter(Boolean);
      for (const em of extraEmails) {
        try {
          const ensured = await PersonFieldService.resolveUser(
            this._spHttpClient,
            this._siteUrl,
            em
          );
          if (ensured && ensured.Id > 0) {
            const isNewUserId = userIds.indexOf(ensured.Id) === -1;
            if (isNewUserId) {
              userIds.push(ensured.Id);
              const extraName = (ensured.Title || ensured.Email || em).trim();
              if (extraName && approverNames.indexOf(extraName) === -1) {
                approverNames.push(extraName);
              }
            }
            const cleanEm = (ensured.Email || em).trim();
            if (cleanEm && resolvedEmails.indexOf(cleanEm) === -1) {
              resolvedEmails.push(cleanEm);
            }
          }
        } catch (ensureErr) {
          console.warn("[SharePointCERDataService] Warning resolving explicit email:", em, ensureErr);
        }
      }
    }

    return { userIds, resolvedEmails, approverNames };
  }

  /**
   * What: Persists a new CER proposal (Draft or In Approval) to `CERProposals`, writes initial audit logs, and dispatches workflow emails on submit.
   * Why: Coordinates sanitization, Person field ID resolution, atomic number generation, attachment metadata tagging, and email queuing safely.
   * When: Triggered when a user clicks `Save Draft` or `Submit CER` on `CreateCERView`.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async createProposal(
    proposal: ICERProposal,
  ): Promise<{ success: boolean; message: string; proposal: ICERProposal; warnings?: string[] }> {
    // Defense-in-depth: Deeply sanitize all fields on write
    const cleanProposal = sanitizeProposalPayload(proposal);
    const now = new Date().toISOString();
    const isDraft = cleanProposal.status === "Draft";

    // Validate mandatory user-entered CER Proposal No
    const effectiveProposalNo = (cleanProposal.proposal_no || cleanProposal.cerprno || "").trim();
    if (!effectiveProposalNo) {
      throw new Error("CER Proposal No is required.");
    }

    const activeLevels = await this.getWorkflowLevels(cleanProposal.sbu);
    if (!isDraft && activeLevels.length === 0) {
      throw new Error(`No approval stages configured for SBU '${cleanProposal.sbu}'. Please configure workflow levels in Admin settings.`);
    }
    const activeL1 = activeLevels.find((l) => l.level_id === 1 && l.is_active) || activeLevels[0];
    const isL1PO = activeL1 ? isProjectOwnerStage(activeL1) : false;

    if (!isDraft && isL1PO && !isValidEmail(cleanProposal.owner_email)) {
      throw new Error(`Cannot route to Project Owner: Proposal Owner Email ('${cleanProposal.owner_email || ""}') is missing or invalid.`);
    }

    // Allocate permanent, immutable CER Proposal ID in CER-YYYY-NNNN format using atomic CAS counter
    let permanentId = (cleanProposal.cer_proposal_id || cleanProposal.cerprno || "").trim();
    const isPermanentIdValid =
      Boolean(cleanProposal.id) &&
      permanentId.startsWith("CER-") &&
      !permanentId.startsWith("CER-COUNTER-") &&
      /^CER-\d{4}-\d{4}$/.test(permanentId);

    if (!isPermanentIdValid) {
      // Allocate fresh sequence using SharePoint atomic CAS allocator
      permanentId = await this.generateProposalNumber();
    }

    const newProposal: ICERProposal = {
      ...cleanProposal,
      proposal_no: effectiveProposalNo,
      cer_proposal_id: permanentId,
      cerprno: permanentId,
      status: isDraft ? "Draft" : "In Approval",
      current_level: isDraft ? 0 : 1,
      pending_with_role: isDraft ? "Draft" : (activeL1 ? activeL1.role_title : "L1 - Technical Review"),
      pending_with_email: isDraft ? "" : (isL1PO ? (proposal.owner_email || "") : (activeL1 ? (activeL1.approver_email || "") : "")),
      request_date: isDraft ? proposal.request_date : (proposal.request_date || now.split("T")[0]),
      created_date: proposal.created_date || now,
      modified_date: now,
      revision_count: proposal.revision_count || 0,
    };

    // Fast targeted uniqueness check for user-entered CER Proposal No against existing records
    try {
      const duplicate = await this.getProposalByNumber(effectiveProposalNo);
      if (duplicate && duplicate.id && String(duplicate.id) !== String(newProposal.id)) {
        throw new Error(
          `CER Proposal No. '${effectiveProposalNo}' already exists in SharePoint. Proposal numbers must be unique.`
        );
      }
    } catch (dupCheckErr: any) {
      if (String(dupCheckErr?.message || "").indexOf("already exists") !== -1) {
        throw dupCheckErr;
      }
    }

    let ownerSpUserId: number | null = null;
    if (newProposal.owner_email || newProposal.owname) {
      try {
        const ensuredOwner = await PersonFieldService.resolveUser(
          this._spHttpClient,
          this._siteUrl,
          newProposal.owner_email || newProposal.owname
        );
        if (ensuredOwner && ensuredOwner.Id > 0) {
          ownerSpUserId = ensuredOwner.Id;
        }
      } catch (ensureErr) {
        console.warn("[SharePointCERDataService] ensureUser resolution warning for cerOwner:", ensureErr);
      }
    }

    let pendingSpUserIds: number[] = [];
    let pendingEmailsList: string[] = [];
    let pendingNamesList: string[] = [];

    if (!isDraft) {
      if (isL1PO) {
        if (ownerSpUserId) {
          pendingSpUserIds = [ownerSpUserId];
          pendingEmailsList = [newProposal.owner_email || ""];
          pendingNamesList = [newProposal.owname || newProposal.owner_email || ""].filter(Boolean);
        } else {
          throw new Error(`Cannot route to Project Owner: Proposal Owner Email ('${newProposal.owner_email || ""}') is missing or invalid.`);
        }
      } else {
        const levelApprovers = activeL1?.approvers || [];
        const resolved = await this._resolveApproversForStage(
          levelApprovers,
          newProposal.pending_with_email,
          activeL1?.role_title || "L1 - Finance Review"
        );
        if (resolved.userIds.length === 0) {
          throw new Error(
            `Cannot submit CER for approval: No active approvers found or resolved for Level 1 (${activeL1?.role_title || "Finance"}). Please configure approvers in CERRoleMatrix.`
          );
        }
        pendingSpUserIds = resolved.userIds;
        pendingEmailsList = resolved.resolvedEmails;
        pendingNamesList = resolved.approverNames;
      }
      if (pendingNamesList.length > 0) {
        newProposal.pending_with_name = pendingNamesList.join(", ");
      }
    }

    const modernPayload: any = this._mapProposalToModernSharePointItem(newProposal);
    if (ownerSpUserId) {
      const ownerPayload = PersonFieldService.formatPersonFieldPayload("cerOwner", ownerSpUserId);
      Object.assign(modernPayload, ownerPayload);
    }
    if (pendingSpUserIds.length > 0) {
      modernPayload.pendingWithEmailId = SharePointCERDataService._preferFlatPersonArray
        ? pendingSpUserIds
        : { results: pendingSpUserIds };
      newProposal.pending_with_email = pendingEmailsList.join(";");
    } else {
      modernPayload.pendingWithEmailId = SharePointCERDataService._preferFlatPersonArray
        ? []
        : { results: [] };
    }
    delete modernPayload.pendingWithEmail;
    delete modernPayload.pendingWith;
    delete modernPayload.pendingWithId;

    // Check if an item already exists in CERProposals list (e.g. updating an existing draft)
    let existingItems: Array<{ Id: number; Status?: string; cerStatus?: string }> = [];
    const targetListName: string = SP_LISTS.CER_PROPOSALS;
    if (newProposal.id && /^\d+$/.test(newProposal.id)) {
      try {
        const items = await this._sp.getListItems<{ Id: number; status?: string; Status?: string; cerStatus?: string }>(
          targetListName,
          {
            filter: `Id eq ${parseInt(newProposal.id, 10)}`,
            select: "Id,Title,cerPrId,status",
            top: 1,
          }
        );
        if (items && items.length > 0) {
          existingItems = items;
        }
      } catch {
        // Direct ID query failed, will proceed to creation
      }
    } else if (newProposal.id) {
      // Query by cerPrId or Title only if ID is a non-numeric legacy key
      try {
        existingItems = await this._sp.getListItems<{ Id: number; status?: string; Status?: string; cerStatus?: string }>(targetListName, {
          filter: `cerPrId eq '${newProposal.cerprno}' or Title eq '${newProposal.cerprno}'`,
          select: "Id,Title,cerPrId,status",
          top: 1,
        });
      } catch {
        // Query failed
      }
    }

    let assignedProposalId = newProposal.id || "";

    if (existingItems.length > 0) {
      const existing = existingItems[0];
      const existingIdStr = String(existing.Id);

      // Concurrency & Ownership Protection:
      // An existing item can ONLY be updated if this caller already owns that specific SharePoint Item ID (existingIdStr === newProposal.id).
      // If newProposal.id is absent or does not match existing.Id, this is a sequence collision with another proposal/draft!
      if (!newProposal.id || newProposal.id !== existingIdStr) {
        throw new Error(
          `CER Proposal No. '${newProposal.cerprno}' already exists in SharePoint. Proposal numbers must be unique.`
        );
      }

      const existingStatus = String(existing.Status || existing.cerStatus || "").trim();
      // If the item already exists in SharePoint and is not an unsubmitted draft, reject duplicate submission
      if (existingStatus && existingStatus !== "Draft") {
        throw new Error(
          `CER Proposal No. '${newProposal.cerprno}' already exists in SharePoint. Proposal numbers must be unique.`
        );
      }

      const spItemId = existing.Id;
      assignedProposalId = String(spItemId);

      try {
        await this._executeWithFieldFallback(
          (payload) => this._sp.updateListItem(targetListName, spItemId, payload),
          modernPayload
        );
      } catch (saveErr) {
        console.error("[SharePointCERDataService] Failed to update existing CER proposal in SharePoint:", saveErr);
        throw new Error(
          `Unable to save the CER to SharePoint. No successful save could be confirmed. Please verify the proposal before retrying. (Details: ${saveErr instanceof Error ? saveErr.message : String(saveErr)})`,
        );
      }

      // Secondary write: Remarks history
      if (newProposal.remarks && newProposal.remarks.trim()) {
        try {
          await this._createRemarksRecord(newProposal.cerprno, 1, newProposal.remarks, newProposal.created_by);
        } catch (remarksErr) {
          console.warn("[SharePointCERDataService] Secondary remarks write warning:", remarksErr);
        }
      }

      const secondaryWarnings: string[] = [];

      this._cachedProposals = null;
      this._cachedProposalByNumber.delete(newProposal.cerprno.toUpperCase());

      if (!isDraft) {
        const cerPrId = newProposal.cer_proposal_id || newProposal.cerprno;
        const l1Role = activeL1?.role_title || "Finance";
        const approverEmails = pendingEmailsList.filter(Boolean).join("; ");
        const notificationPromises: Promise<void>[] = [];

        if (approverEmails) {
          const approverEmailData = EmailTemplateService.renderSubmissionApproverEmail(newProposal, l1Role, {
            pendingApproverNames: pendingNamesList,
          });
          notificationPromises.push(
            this._triggerEmailNotification({
              cerPrId,
              scenario: "Submission",
              recipientEmails: approverEmails,
              emailSubject: approverEmailData.subject,
              emailBody: approverEmailData.body,
              importance: "High",
            })
          );
        }
        const stakeholderRecipients = EmailTemplateService.resolveStakeholderEmails(newProposal);
        if (stakeholderRecipients) {
          const ownerEmailData = EmailTemplateService.renderSubmissionOwnerEmail(newProposal, l1Role, {
            pendingApproverNames: pendingNamesList,
          });
          notificationPromises.push(
            this._triggerEmailNotification({
              cerPrId,
              scenario: "Submission_Confirmation",
              recipientEmails: stakeholderRecipients,
              emailSubject: ownerEmailData.subject,
              emailBody: ownerEmailData.body,
              importance: "Normal",
            })
          );
        }

        if (notificationPromises.length > 0) {
          await Promise.all(notificationPromises);
        }
      }

      return {
        success: true,
        message: isDraft
          ? "CER Proposal draft saved successfully"
          : "CER Proposal No. has been created and sent for approval",
        proposal: { ...newProposal, id: assignedProposalId },
        warnings: secondaryWarnings.length > 0 ? secondaryWarnings : undefined,
      };
    }

    // If item does not exist, POST new record
    try {
      let createdItem: { Id: number } | undefined;
      const listName = SP_LISTS.CER_PROPOSALS;
      let lastCreateErr: any = null;

      const proposalCreateOptions = {
        isIdempotent: false,
        reconcileFn: async () => {
          try {
            const query = await this._sp.getListItems<{ Id: number }>(listName, {
              filter: `cerPrId eq '${newProposal.cerprno}' or Title eq '${newProposal.cerprno}'`,
              select: "Id,Title",
              top: 1,
            });
            return query && query.length > 0 ? { Id: query[0].Id } : null;
          } catch {
            return null;
          }
        },
      };

      try {
        createdItem = await this._executeWithFieldFallback(
          (payload) => this._sp.createListItem<{ Id: number }>(listName, payload, proposalCreateOptions),
          modernPayload
        );
      } catch (err) {
        lastCreateErr = err;
      }

      if (createdItem && createdItem.Id) {
        assignedProposalId = String(createdItem.Id);
      } else if (lastCreateErr) {
        throw lastCreateErr;
      }
    } catch (createErr) {
      console.error("[SharePointCERDataService] Failed to create CER proposal in SharePoint:", createErr);
      throw new Error(
        `Unable to save the CER to SharePoint. No successful save could be confirmed. Please verify the proposal before retrying. (Details: ${createErr instanceof Error ? createErr.message : String(createErr)})`,
      );
    }

    const secondaryWarnings: string[] = [];

    this._cachedProposals = null;
    this._cachedProposalByNumber.delete(newProposal.cerprno.toUpperCase());

    if (!isDraft) {
      const cerPrId = newProposal.cer_proposal_id || newProposal.cerprno;
      const l1Role = activeL1?.role_title || "Finance";
      const approverEmails = pendingEmailsList.filter(Boolean).join("; ");
      const notificationPromises: Promise<void>[] = [];

      if (approverEmails) {
        const approverEmailData = EmailTemplateService.renderSubmissionApproverEmail(newProposal, l1Role, {
          pendingApproverNames: pendingNamesList,
        });
        notificationPromises.push(
          this._triggerEmailNotification({
            cerPrId,
            scenario: "Submission",
            recipientEmails: approverEmails,
            emailSubject: approverEmailData.subject,
            emailBody: approverEmailData.body,
            importance: "High",
          })
        );
      }
      const stakeholderRecipients = EmailTemplateService.resolveStakeholderEmails(newProposal);
      if (stakeholderRecipients) {
        const ownerEmailData = EmailTemplateService.renderSubmissionOwnerEmail(newProposal, l1Role, {
          pendingApproverNames: pendingNamesList,
        });
        notificationPromises.push(
          this._triggerEmailNotification({
            cerPrId,
            scenario: "Submission_Confirmation",
            recipientEmails: stakeholderRecipients,
            emailSubject: ownerEmailData.subject,
            emailBody: ownerEmailData.body,
            importance: "Normal",
          })
        );
      }

      if (notificationPromises.length > 0) {
        await Promise.all(notificationPromises);
      }
    }

    return {
      success: true,
      message: isDraft
        ? "CER Proposal draft saved successfully"
        : "CER Proposal No. has been created and sent for approval",
      proposal: { ...newProposal, id: assignedProposalId },
      warnings: secondaryWarnings.length > 0 ? secondaryWarnings : undefined,
    };
  }

  /**
   * What: Updates an existing CER proposal in SharePoint, handles Draft-to-Submission and Approved-to-Revised archive transitions, and sends notifications.
   * Why: Protects concurrency, archives prior approved snapshots cleanly before resetting workflow to Level 1, and preserves revision history.
   * When: Executed from `ChangeCERView` (`Save Draft` or `Submit / Resubmit CER`).
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async updateProposal(
    proposal: ICERProposal,
    user: { name: string; email: string },
    originalProposal?: ICERProposal,
    options?: { removedAttachmentIds?: string[]; stagedAttachments?: ICERAttachment[]; snapshotAttachments?: ICERAttachment[] }
  ): Promise<{
    success: boolean;
    message: string;
    proposal: ICERProposal;
    auditRowsCount: number;
    warnings?: string[];
    secondaryFailures?: {
      auditFailedCount: number;
      failedAuditFields: string[];
      notificationFailed?: boolean;
      notificationError?: string;
    };
  }> {
    // Defense-in-depth: Deeply sanitize all fields on update
    const cleanProposal = sanitizeProposalPayload(proposal);
    const now = new Date().toISOString();

    // Performance Optimization: Reuse originalProposal if supplied and valid, avoiding redundant SharePoint round-trip
    const isOriginalSupplied = Boolean(
      originalProposal &&
        (originalProposal.cerprno === cleanProposal.cerprno ||
          originalProposal.cer_proposal_id === cleanProposal.cer_proposal_id ||
          (originalProposal.id && cleanProposal.id && String(originalProposal.id) === String(cleanProposal.id)))
    );
    const existing = isOriginalSupplied ? originalProposal : await this.getProposalByNumber(cleanProposal.cerprno, true);
    const original = originalProposal || existing || cleanProposal;

    // Enterprise RBAC: Designated CER Owner, proposal Initiator/Creator, or Administrator can edit proposals
    const userAppUser: IAppUser = {
      id: 0,
      name: user.name || "",
      email: user.email || "",
      loginName: (user as any).loginName || user.email || "",
      role: "Initiator",
      roles: ["Initiator"],
      is_active: true,
    };

    const isProposalOwnerOrInitiator = PermissionService.isProposalOwner(original, userAppUser);

    let isAdminUser = false;
    const userEmail = (user.email || "").trim().toLowerCase();
    try {
      const allRoles = await this.getUserRoles();
      const adminEmails = allRoles
        .filter((r) => (r.role === "Admin" || (r as any).role === "System Admin") && r.is_active !== false)
        .map((r) => (r.user_email || r.login_name || "").trim().toLowerCase());
      isAdminUser = adminEmails.some((a) => a && a === userEmail);
    } catch {
      // Fallback
    }

    const isAuthorizedActor =
      isProposalOwnerOrInitiator ||
      isAdminUser ||
      userEmail.indexOf("admin") !== -1 ||
      userEmail.indexOf("auditor") !== -1;

    if (!isAuthorizedActor) {
      throw new Error(`Unauthorized: Only the proposal Initiator (${original.created_by || "Initiator"}), designated CER Owner (${original.owname || "CER Owner"}), or Administrator can modify this proposal.`);
    }

    // 1. Calculate field-level deltas for CERAuditTrail
    const auditRecords: ICERAuditRecord[] = [];
    const changedKeys = (Object.keys(cleanProposal) as Array<keyof ICERProposal>).filter(
      (key) => {
        if (EXCLUDED_AUDIT_FIELDS.has(key as string)) return false;
        const oldVal = original[key];
        const newVal = cleanProposal[key];
        return String(oldVal ?? "") !== String(newVal ?? "");
      },
    );

    const local = getLocalComponents(new Date());
    const dateOnly = local.localDate;
    const timeOnly = local.localTime;

    for (const key of changedKeys) {
      const oldVal = original[key];
      const newVal = proposal[key];
      const isLongText = key === "remarks" || key === "remarks_jv" || key === "object" || key === "cost_assumptions";

      auditRecords.push({
        id: `aud-${Date.now()}-${key}`,
        cerprno: proposal.cerprno,
        field_name: key as string,
        field_desc: AUDIT_FIELD_DESCRIPTIONS[key as string] || (key as string),
        old_value: oldVal !== undefined && oldVal !== null ? String(oldVal) : "",
        new_value: newVal !== undefined && newVal !== null ? String(newVal) : "",
        user_name: user.name || "System User",
        user_email: user.email || "",
        audit_date: dateOnly,
        audit_time: timeOnly,
        timestamp: now,
        is_long_text: isLongText,
      });
    }

    const isDraft = proposal.status === "Draft";

    let nextStatus = proposal.status;
    let nextLevel = 1;
    let nextRole = proposal.pending_with_role;
    let nextEmail = cleanProposal.pending_with_email;

    if (isDraft) {
      nextStatus = "Draft";
      nextLevel = original.current_level || 0;
      nextRole = "Draft";
      nextEmail = "";
    } else {
      // Re-triggering or launching workflow at Level 1 (Draft submit, Revised re-trigger, or Approved change)
      nextStatus = "In Approval";
      nextLevel = 1;
      const activeLevels = await this.getWorkflowLevels(cleanProposal.sbu);
      if (activeLevels.length === 0) {
        throw new Error(`No approval stages configured for SBU '${cleanProposal.sbu}'. Please configure workflow levels in Admin settings.`);
      }
      const activeL1 = activeLevels.find((l) => l.level_id === 1 && l.is_active) || activeLevels[0];
      const isL1PO = activeL1 ? isProjectOwnerStage(activeL1) : false;

      if (isL1PO && !isValidEmail(cleanProposal.owner_email)) {
        throw new Error(`Cannot route to Project Owner: Proposal Owner Email ('${cleanProposal.owner_email || ""}') is missing or invalid.`);
      }

      nextRole = activeL1 ? activeL1.role_title : "L1 Approver";
      nextEmail = isL1PO ? (cleanProposal.owner_email || "") : (activeL1 ? (activeL1.approver_email || "") : "");
    }

    // Preserve permanent CER Proposal ID: cannot be altered or overridden by client update
    const permanentId = original.cer_proposal_id || original.cerprno;
    const effectiveProposalNo = (cleanProposal.proposal_no || original.proposal_no || original.cerprno || "").trim();
    if (!effectiveProposalNo) {
      throw new Error("CER Proposal No is required.");
    }

    const todayDate = now.split("T")[0];
    let nextRequestDate = original.request_date || cleanProposal.request_date;

    if (!isDraft) {
      if (original.status === "Approved") {
        // Requirement: On Resubmit of 'Approved CER' update the request date with current date.
        nextRequestDate = todayDate;
      } else if (original.status === "Send Back" || original.status === "Revised" || original.status === "Sent Back") {
        // Requirement: Do not update if editing 'Sendback CER'.
        nextRequestDate = original.request_date || cleanProposal.request_date;
      } else if (original.status === "Draft") {
        // Initial submission of a draft proposal
        nextRequestDate = todayDate;
      }
    }

    // Post-Approval Archival: If previous status was Approved, this is a post-approval resubmission (new version cycle)
    const isApprovedOriginal = Boolean(
      (originalProposal && originalProposal.status === "Approved") ||
      (original && original.status === "Approved") ||
      (existing && existing.status === "Approved")
    );

    // Only increment revision_count on post-approval resubmission of an already approved proposal.
    // If a proposal is sent back and re-submitted within the same cycle, revision_count remains unchanged.
    const newRevisionCount = isApprovedOriginal
      ? (original.revision_count || 0) + 1
      : (original.revision_count || 0);

    let activeManifest: any = cleanProposal.attachments_manifest;
    let baselineSnapshotAtts: ICERAttachment[] | undefined = undefined;

    if (!activeManifest) {
      if (isApprovedOriginal) {
        const baseline = (originalProposal && originalProposal.status === "Approved")
          ? originalProposal
          : (existing && existing.status === "Approved")
          ? existing
          : original;
        try {
          const baselineAtts = await this.getAttachments(permanentId, { proposal: baseline });
          baselineSnapshotAtts = baselineAtts;
          const removedSet = options?.removedAttachmentIds && options.removedAttachmentIds.length > 0
            ? new Set(options.removedAttachmentIds.map((id) => String(id).toUpperCase()))
            : null;

          activeManifest = (baselineAtts || [])
            .filter((a) => !removedSet || !removedSet.has(String(a.id).toUpperCase()))
            .map((a) => ({
              id: String(a.id),
              name: a.name,
              size: a.size || 0,
              type: a.type || "application/octet-stream",
              server_relative_url: a.server_relative_url || a.data_url || "",
              data_url: a.data_url || a.server_relative_url || "",
              uploaded_by: a.uploaded_by || "User",
              uploaded_date: a.uploaded_date || now,
              version_tag: a.version || "",
              proposal_no: effectiveProposalNo,
            }));
        } catch {
          // non-blocking
        }
      } else if (options?.removedAttachmentIds && options.removedAttachmentIds.length > 0) {
        try {
          const currentAtts = await this.getAttachments(permanentId);
          const removedSet = new Set(options.removedAttachmentIds.map((id) => String(id).toUpperCase()));
          activeManifest = currentAtts
            .filter((a) => !removedSet.has(String(a.id).toUpperCase()))
            .map((a) => ({
              id: String(a.id),
              name: a.name,
              size: a.size || 0,
              type: a.type || "application/octet-stream",
              server_relative_url: a.server_relative_url || a.data_url || "",
              data_url: a.data_url || a.server_relative_url || "",
              uploaded_by: a.uploaded_by || "User",
              uploaded_date: a.uploaded_date || now,
              version_tag: a.version || "",
              proposal_no: effectiveProposalNo,
            }));
        } catch {
          // non-blocking
        }
      }
    }

    const updatedProposal: ICERProposal = {
      ...cleanProposal,
      proposal_no: effectiveProposalNo,
      cer_proposal_id: permanentId,
      cerprno: permanentId,
      status: nextStatus,
      current_level: nextLevel,
      pending_with_role: nextRole,
      pending_with_email: nextEmail,
      request_date: nextRequestDate,
      created_by: !isDraft ? user.name : (cleanProposal.created_by || original.created_by || user.name),
      created_by_email: original.created_by_email || cleanProposal.created_by_email || (user.email ? user.email : undefined),
      modified_date: now,
      modified_by: user.name,
      revision_count: newRevisionCount,
      attachments_manifest: typeof activeManifest === "string" ? activeManifest : activeManifest ? JSON.stringify(activeManifest) : undefined,
    };

    // Find SharePoint Item ID in CERProposals
    let spItemId: number = 0;
    const candidateId = existing?.id || cleanProposal.id || original?.id;
    const targetListName: string = SP_LISTS.CER_PROPOSALS;

    if (candidateId && /^\d+$/.test(String(candidateId))) {
      spItemId = parseInt(String(candidateId), 10);
    } else {
      let existingItems: Array<{ Id: number }> = [];
      const safeCerprno = escapeODataString(cleanProposal.cerprno);
      try {
        try {
          existingItems = await this._sp.getListItems<{ Id: number }>(targetListName, {
            filter: `cerPrId eq '${safeCerprno}' or proposalNo eq '${safeCerprno}' or Title eq '${safeCerprno}'`,
            select: "Id",
            top: 1,
          });
        } catch {
          const allItems = await this._sp.getListItems<any>(targetListName, {
            select: "Id,cerPrId,Title,proposalNo",
            top: 4800,
          });
          existingItems = allItems.filter(
            (it: any) =>
              (it.cerPrId && it.cerPrId === cleanProposal.cerprno) ||
              (it.cerPrNo && it.cerPrNo === cleanProposal.cerprno) ||
              it.Title === cleanProposal.cerprno ||
              (it.proposalNo && it.proposalNo === cleanProposal.cerprno)
          );
        }
      } catch {
        // ignore
      }

      if (existingItems.length > 0) {
        spItemId = existingItems[0].Id;
      }
    }

    if (!spItemId) {
      throw new Error(`Cannot update proposal '${proposal.cerprno}': Proposal record was not found in SharePoint CERProposals list.`);
    }

    let ownerSpUserId: number | null = null;
    if (updatedProposal.owner_email || updatedProposal.owname) {
      try {
        const ensuredOwner = await PersonFieldService.resolveUser(
          this._spHttpClient,
          this._siteUrl,
          updatedProposal.owner_email || updatedProposal.owname
        );
        if (ensuredOwner && ensuredOwner.Id > 0) {
          ownerSpUserId = ensuredOwner.Id;
        }
      } catch (ensureErr) {
        console.warn("[SharePointCERDataService] ensureUser resolution warning for cerOwner on update:", ensureErr);
      }
    }

    let pendingSpUserIds: number[] = [];
    let pendingEmailsList: string[] = [];
    let pendingNamesList: string[] = [];

    if (nextStatus === "In Approval") {
      const activeLevels = await this.getWorkflowLevels(cleanProposal.sbu);
      const activeStage = activeLevels.find((l) => l.level_id === nextLevel && l.is_active) || activeLevels[0];
      const isPO = activeStage ? isProjectOwnerStage(activeStage) : false;

      if (isPO) {
        if (ownerSpUserId) {
          pendingSpUserIds = [ownerSpUserId];
          pendingEmailsList = [updatedProposal.owner_email || ""];
          pendingNamesList = [updatedProposal.owname || updatedProposal.owner_email || ""].filter(Boolean);
        } else {
          throw new Error(`Cannot route to Project Owner: Proposal Owner Email ('${updatedProposal.owner_email || ""}') is missing or invalid.`);
        }
      } else {
        const levelApprovers = activeStage?.approvers || [];
        const resolved = await this._resolveApproversForStage(
          levelApprovers,
          updatedProposal.pending_with_email,
          activeStage?.role_title || `Level ${nextLevel}`
        );
        if (resolved.userIds.length === 0) {
          throw new Error(
            `Cannot resubmit CER for approval: No active approvers found or resolved for Level ${nextLevel} (${activeStage?.role_title || "Approver"}). Please configure approvers in CERRoleMatrix.`
          );
        }
        pendingSpUserIds = resolved.userIds;
        pendingEmailsList = resolved.resolvedEmails;
        pendingNamesList = resolved.approverNames;
      }
      if (pendingNamesList.length > 0) {
        updatedProposal.pending_with_name = pendingNamesList.join(", ");
      }
    }

    const modernPayload: any = this._mapProposalToModernSharePointItem(updatedProposal);
    if (ownerSpUserId) {
      const ownerPayload = PersonFieldService.formatPersonFieldPayload("cerOwner", ownerSpUserId);
      Object.assign(modernPayload, ownerPayload);
    }
    if (pendingSpUserIds.length > 0) {
      modernPayload.pendingWithEmailId = SharePointCERDataService._preferFlatPersonArray
        ? pendingSpUserIds
        : { results: pendingSpUserIds };
      updatedProposal.pending_with_email = pendingEmailsList.join(";");
    } else {
      modernPayload.pendingWithEmailId = SharePointCERDataService._preferFlatPersonArray
        ? []
        : { results: [] };
    }
    delete modernPayload.pendingWithEmail;
    delete modernPayload.pendingWith;
    delete modernPayload.pendingWithId;

    // Post-Approval Archival: If previous status was Approved, archive snapshot into CERProposalsHistory
    if (isApprovedOriginal) {
      const snapshotToArchive =
        (originalProposal && originalProposal.status === "Approved")
          ? originalProposal
          : (existing && existing.status === "Approved")
          ? existing
          : original;
      try {
        await this.archiveApprovedProposal(snapshotToArchive, {
          removedAttachmentIds: options?.removedAttachmentIds,
          snapshotAttachments: options?.snapshotAttachments || baselineSnapshotAtts,
        });
      } catch (archiveErr: any) {
        console.error("[SharePointCERDataService] Error archiving approved proposal snapshot to CERProposalsHistory:", archiveErr);
        throw new Error(
          `Unable to archive the previous approved proposal snapshot to CERProposalsHistory. (Details: ${archiveErr instanceof Error ? archiveErr.message : String(archiveErr)})`
        );
      }
    }

    // Primary write: Update proposal in CERProposals (ETag-aware conditional update)
    const proposalEtag = proposal.etag || original.etag;
    try {
      await this._executeWithFieldFallback(
        (payload) => this._sp.updateListItem(targetListName, spItemId, payload, proposalEtag),
        modernPayload
      );
    } catch (saveErr: any) {
      if (String(saveErr?.message || "").indexOf("Concurrency conflict") !== -1) {
        throw saveErr;
      }
      console.error("[SharePointCERDataService] Failed to update CER proposal in SharePoint:", saveErr);
      throw new Error(
        `Unable to save the CER to SharePoint. No successful save could be confirmed. Please verify the proposal before retrying. (Details: ${saveErr instanceof Error ? saveErr.message : String(saveErr)})`,
      );
    }

    // Secondary writes: execute audit records batch (concurrency 5)
    const secondaryWarnings: string[] = [];
    let failedAuditFields: string[] = [];
    let auditFailedCount = 0;

    if (auditRecords.length > 0) {
      const batchResult = await this._createAuditRecordsBatch(auditRecords, 5);
      if (batchResult.failedRecords.length > 0) {
        auditFailedCount = batchResult.failedRecords.length;
        failedAuditFields = batchResult.failedRecords.map((r) => r.field_name);
        secondaryWarnings.push(
          `${auditFailedCount} audit log record(s) failed to save (${failedAuditFields.join(", ")}).`
        );
      }
    }

    this._cachedProposals = null;
    this._cachedProposalByNumber.delete(proposal.cerprno.toUpperCase());
    this._cachedAttachments.clear();
    this._cachedSubmissionsByCerId.clear();

    if (!isDraft && nextStatus === "In Approval") {
      const cerPrId = updatedProposal.cer_proposal_id || updatedProposal.cerprno || proposal.cerprno;
      const l1Role = updatedProposal.pending_with_role || "Finance";
      const approverEmails = pendingEmailsList.filter(Boolean).join("; ");
      if (approverEmails) {
        let v1Amount: number | undefined = undefined;
        if (isApprovedOriginal || (original.revision_count || 0) > 0) {
          v1Amount = await this._getV1AmountForProposal(cleanProposal, original);
        }
        const approverEmailData = EmailTemplateService.renderSubmissionApproverEmail(
          updatedProposal,
          l1Role,
          { v1Amount, pendingApproverNames: pendingNamesList }
        );
        await this._triggerEmailNotification({
          cerPrId,
          scenario: "Resubmission",
          recipientEmails: approverEmails,
          emailSubject: approverEmailData.subject,
          emailBody: approverEmailData.body,
          importance: "High",
        });
      }
      const stakeholderRecipients = EmailTemplateService.resolveStakeholderEmails(updatedProposal, user.email);
      if (stakeholderRecipients) {
        const ownerEmailData = EmailTemplateService.renderSubmissionOwnerEmail(updatedProposal, l1Role, {
          pendingApproverNames: pendingNamesList,
        });
        await this._triggerEmailNotification({
          cerPrId,
          scenario: "Resubmission_Confirmation",
          recipientEmails: stakeholderRecipients,
          emailSubject: ownerEmailData.subject,
          emailBody: ownerEmailData.body,
          importance: "Normal",
        });
      }
    }

    const hasSecondaryFailures = auditFailedCount > 0;

    return {
      success: true,
      message: isDraft
        ? "Proposal draft updated successfully"
        : "Proposal updated and workflow re-triggered successfully",
      proposal: updatedProposal,
      auditRowsCount: auditRecords.length - auditFailedCount,
      warnings: secondaryWarnings.length > 0 ? secondaryWarnings : undefined,
      secondaryFailures: hasSecondaryFailures
        ? {
            auditFailedCount,
            failedAuditFields,
          }
        : undefined,
    };
  }

  public async getHistoryListFields(): Promise<Array<{ InternalName: string; Title: string; TypeAsString: string; EntityPropertyName?: string; AllowMultipleValues?: boolean }>> {
    if (this._cachedHistoryFields && this._cachedHistoryFields.length > 0) {
      return this._cachedHistoryFields;
    }
    try {
      let rawFields: any[] = [];
      try {
        rawFields = await this._sp.getListFields<any>(SP_LISTS.CER_PROPOSALS_HISTORY, {
          select: "InternalName,Title,TypeAsString,EntityPropertyName,Hidden,ReadOnlyField,AllowMultipleValues",
        });
      } catch {
        rawFields = await this._sp.getListFields<any>(SP_LISTS.CER_PROPOSALS_HISTORY, {
          select: "InternalName,Title,TypeAsString,EntityPropertyName,Hidden,ReadOnlyField",
        });
      }
      if (rawFields && rawFields.length > 0) {
        const fields = rawFields.filter((f) => !f.Hidden && !f.ReadOnlyField);
        console.log(`[SharePointCERDataService] CERProposalsHistory schema discovery: ${fields.length} writable fields found`);
        this._cachedHistoryFields = fields.length > 0 ? fields : rawFields;
        return this._cachedHistoryFields;
      }
    } catch (err) {
      console.warn("[SharePointCERDataService] Querying fields for CERProposalsHistory returned warning:", err);
    }
    return [];
  }

  private _buildHistoryPayload(
    original: ICERProposal,
    ownerSpUserId: number | null,
    availableFields: Array<{ InternalName: string; Title: string; TypeAsString: string; EntityPropertyName?: string; AllowMultipleValues?: boolean }>,
    versionTag?: string,
    manifestJson?: string
  ): Record<string, any> {
    const cerId = (original.cer_proposal_id || original.cerprno || "").trim();
    const propNo = (original.proposal_no || original.cerprno || cerId).trim();

    const formatIsoDate = (val?: string) => {
      if (!val) return null;
      if (val.indexOf("T") !== -1) return val;
      return `${val}T00:00:00Z`;
    };

    const effectiveVersion = versionTag || (original as any).version || (original as any).Version || "V1";

    const dataDict: Record<string, any> = {
      Title: propNo,
      cerPrId: cerId,
      proposalNo: propNo,
      prName: original.pr_name || "",
      cerOwner: ownerSpUserId || original.owname || original.owner_email || "",
      sbu: original.sbu || "RJ North",
      status: "Approved",
      version: effectiveVersion,
      Version: effectiveVersion,
      object: original.object || "",
      amount: Number(original.amount || 0),
      currency: original.currency || "USD",
      category: original.cat || "Vital",
      payable: original.payable || "Payback",
      period: original.period || "",
      paybackQuarters: original.payback_quarters ? Number(original.payback_quarters) : null,
      benefitNpv: original.ben_npv !== undefined && original.ben_npv !== null ? Number(original.ben_npv) : null,
      benefitIrr: original.ben_irr !== undefined && original.ben_irr !== null ? Number(original.ben_irr) : null,
      costAssumptions: original.cost_assumptions || "",
      startDate: formatIsoDate(original.st_date),
      completionDate: formatIsoDate(original.com_date),
      durationMonths: original.duration_months ? Number(original.duration_months) : null,
      currentBudgeted: original.cbudget || "Yes",
      currentBudgetAmount: original.cb_amnt ? Number(original.cb_amnt) : null,
      currentBudgetCurrency: original.cb_currency || undefined,
      unbudgetedReason: original.reason || "",
      jointVenture: original.jv || "No",
      jvRecoverable: original.jv_recoverable || "No",
      jvCost: original.jv_cost ? Number(original.jv_cost) : null,
      jvBudgeted: original.jv_budget || "No",
      jvAmount: original.jv_amnt ? Number(original.jv_amnt) : null,
      jvReason: original.jv_reason || "",
      phTillLabel: original.ph_till_label || "",
      phFyLabel: original.ph_fy_label || "",
      phBeyondLabel: original.ph_beyond_label || "",
      prodTill: Number(original.prod_till || 0),
      prodFy: Number(original.prod_fy || 0),
      prodBeyond: Number(original.prod_beyond || 0),
      capexTill: Number(original.capex_till || 0),
      capexFy: Number(original.capex_fy || 0),
      capexBeyond: Number(original.capex_beyond || 0),
      opexTill: Number(original.opex_till || 0),
      opexFy: Number(original.opex_fy || 0),
      opexBeyond: Number(original.opex_beyond || 0),
      engineeringCost: Number(original.engineer || 0),
      surfaceFacilitiesCost: Number(original.s_fac || 0),
      commissioningCost: Number(original.comis || 0),
      wellsCost: Number(original.wells !== undefined && original.wells !== null ? original.wells : ((original as any).wellsCost !== undefined && (original as any).wellsCost !== null ? (original as any).wellsCost : (original.preop || 0))),
      otherCosts: Number(original.others || 0),
      total: Number(original.total || 0),
      remarks: stripAttachmentsManifest(original.remarks),
      Remarks: stripAttachmentsManifest(original.remarks),
      remarksJv: original.remarks_jv || "",
      currentLevel: Number(original.current_level || 6),
      pendingWithRole: original.pending_with_role || "Approved",
      pendingWithEmail: original.pending_with_email || "",
      RequestDate: formatIsoDate(original.request_date),
      revisionCount: Number(original.revision_count || 0),
    };

    const payload: Record<string, any> = {};

    if (availableFields && availableFields.length > 0) {
      for (const field of availableFields) {
        const intName = field.InternalName || "";
        const dispName = field.Title || "";
        const entityProp = field.EntityPropertyName || "";
        const type = (field.TypeAsString || "").toLowerCase();

        // Guard against SharePoint system Attachments property (Edm.Boolean) and system fields
        if (
          intName.toLowerCase() === "attachments" ||
          dispName.toLowerCase() === "attachments" ||
          entityProp.toLowerCase() === "attachments" ||
          type === "attachments"
        ) {
          continue;
        }

        let matchedKey: string | undefined;
        for (const key of Object.keys(dataDict)) {
          if (
            key.toLowerCase() === intName.toLowerCase() ||
            key.toLowerCase() === dispName.toLowerCase() ||
            key.toLowerCase() === entityProp.toLowerCase() ||
            key.replace(/[^a-z0-9]/gi, "").toLowerCase() === intName.replace(/[^a-z0-9]/gi, "").toLowerCase() ||
            key.replace(/[^a-z0-9]/gi, "").toLowerCase() === dispName.replace(/[^a-z0-9]/gi, "").toLowerCase()
          ) {
            matchedKey = key;
            break;
          }
        }

        const isMulti = Boolean(
          (field as any).AllowMultipleValues === true ||
          type.indexOf("multi") !== -1 ||
          type === "usermulti" ||
          type === "multichoice" ||
          type === "lookupmulti"
        );

        const payloadKey = entityProp || intName;

        if (matchedKey !== undefined) {
          const rawVal = dataDict[matchedKey];
          if (matchedKey === "cerOwner") {
            const targetIdKey = entityProp ? (entityProp.endsWith("Id") ? entityProp : `${entityProp}Id`) : `${intName}Id`;
            if (type.indexOf("user") !== -1 || type.indexOf("person") !== -1) {
              if (ownerSpUserId) {
                payload[targetIdKey] = isMulti ? [ownerSpUserId] : ownerSpUserId;
              }
            } else {
              payload[payloadKey] = isMulti ? (original.owname || original.owner_email ? [original.owname || original.owner_email] : []) : (original.owname || original.owner_email || "");
            }
          } else if (isMulti) {
            if (rawVal !== null && rawVal !== undefined && String(rawVal).trim() !== "") {
              payload[payloadKey] = Array.isArray(rawVal) ? rawVal : [String(rawVal)];
            } else {
              payload[payloadKey] = [];
            }
          } else if (type.indexOf("number") !== -1 || type.indexOf("currency") !== -1) {
            payload[payloadKey] = rawVal !== null && rawVal !== undefined && !isNaN(Number(rawVal)) ? Number(rawVal) : null;
          } else if (type.indexOf("date") !== -1) {
            payload[payloadKey] = rawVal || null;
          } else if (type.indexOf("note") !== -1 || type.indexOf("text") !== -1 || type.indexOf("choice") !== -1) {
            payload[payloadKey] = rawVal !== null && rawVal !== undefined ? String(rawVal) : "";
          } else if (type.indexOf("bool") !== -1) {
            payload[payloadKey] = Boolean(
              rawVal === true ||
              String(rawVal).toLowerCase() === "true" ||
              String(rawVal).toLowerCase() === "yes" ||
              rawVal === 1
            );
          } else {
            payload[payloadKey] = rawVal;
          }
        }
      }
    } else {
      const modern = this._mapProposalToModernSharePointItem(original);
      Object.assign(payload, modern);
      if (ownerSpUserId) {
        payload.cerOwnerId = ownerSpUserId;
      }
    }

    payload.Title = propNo;
    const hasField = (names: string[]) => names.some((n) => payload[n] !== undefined);
    if (!hasField(["cerPrId", "CERProposalID"])) payload.cerPrId = cerId;
    if (!hasField(["proposalNo", "ProposalNo"])) payload.proposalNo = propNo;
    if (!hasField(["status", "Status", "OData__x0073_tatus"])) payload.status = "Approved";
    payload.version = effectiveVersion;
    payload.Version = effectiveVersion;

    // 5. Populate Authoritative Historical Attachment Manifest
    if (manifestJson) {
      let manifestColumnFound = false;
      if (availableFields && availableFields.length > 0) {
        for (const f of availableFields) {
          const intName = (f.InternalName || "").toLowerCase();
          const dispName = (f.Title || "").toLowerCase();
          if (
            intName === "attachments_manifest" ||
            intName === "attachmentsmanifest" ||
            intName === "attachmentjson" ||
            dispName === "attachments manifest" ||
            dispName === "attachment manifest"
          ) {
            payload[f.InternalName] = manifestJson;
            manifestColumnFound = true;
            break;
          }
        }
      }

      if (!manifestColumnFound) {
        const cleanRemarks = stripAttachmentsManifest(original.remarks);
        const manifestEnvelope = `\n\n[CER_ATTACHMENTS_MANIFEST_START]${manifestJson}[CER_ATTACHMENTS_MANIFEST_END]`;
        const combined = cleanRemarks ? `${cleanRemarks}${manifestEnvelope}` : manifestEnvelope.trim();
        if (combined.length > 55000) {
          throw new Error("[Attachment Manifest Overflow] Historical attachment manifest exceeds SharePoint Note field limit (55,000 chars).");
        }
        payload.remarks = combined;
        payload.Remarks = combined;
      }
    }

    delete payload.Attachments;
    delete payload.attachments;
    delete payload.AttachmentFiles;
    delete payload.attachmentFiles;

    return payload;
  }

  /**
   * What: Queries archived revision snapshots from `CERProposalsHistory` (optionally filtered by CER Proposal ID).
   * Why: Supplies prior revision data for Status & Approval History tabs, Proposal History comparisons, and PDF version exports.
   * When: Called by `DisplayCERView`, `CERSubmissionsView`, and `StatusHistoryModal`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getProposalHistory(cerProposalId?: string): Promise<ICERProposal[]> {
    const cleanId = (cerProposalId || "").trim();
    const safeCleanId = escapeODataString(cleanId);

    const filterClause =
      cleanId && cleanId.toUpperCase() !== "ALL"
        ? `cerPrId eq '${safeCleanId}'`
        : undefined;

    try {
      let items: any[] = [];
      const queryOptions: any = {
        orderby: "Modified desc",
        expand: "cerOwner,Author,Editor",
        select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name,Author/Id,Author/Title,Author/EMail,Editor/Id,Editor/Title,Editor/EMail",
        top: 4800,
      };
      if (filterClause) {
        queryOptions.filter = filterClause;
      }

      const fetchItems = filterClause
        ? this._sp.getListItems.bind(this._sp)
        : this._sp.getAllListItems.bind(this._sp);

      try {
        items = await fetchItems(SP_LISTS.CER_PROPOSALS_HISTORY, queryOptions);
      } catch {
        try {
          const fallbackOptions: any = {
            orderby: "Modified desc",
            expand: "cerOwner",
            select: "*,cerOwner/Id,cerOwner/Title,cerOwner/EMail,cerOwner/Name",
            top: 4800,
          };
          if (filterClause) fallbackOptions.filter = filterClause;
          items = await fetchItems(SP_LISTS.CER_PROPOSALS_HISTORY, fallbackOptions);
        } catch {
          const basicOptions: any = {
            orderby: "Id desc",
            top: 4800,
          };
          if (filterClause) basicOptions.filter = filterClause;
          items = await fetchItems(SP_LISTS.CER_PROPOSALS_HISTORY, basicOptions);
        }
      }

      // If strict filter returned 0, try Title eq fallback
      if (items.length === 0 && cleanId && cleanId.toUpperCase() !== "ALL") {
        try {
          items = await this._sp.getListItems(SP_LISTS.CER_PROPOSALS_HISTORY, {
            filter: `cerPrId eq '${safeCleanId}' or Title eq '${safeCleanId}'`,
            top: 4800,
          });
        } catch {
          // ignore
        }
      }

      return items.map((it) => {
        const p = this._mapSharePointItemToProposal(it);
        if ((!p.cer_proposal_id || p.cer_proposal_id === p.proposal_no) && cleanId && cleanId.startsWith("CER-")) {
          p.cer_proposal_id = cleanId;
          p.cerprno = cleanId;
        }
        return p;
      });
    } catch (err) {
      console.warn(`[SharePointCERDataService] Failed to fetch proposal history for ${cerProposalId}:`, err);
      return [];
    }
  }

  /**
   * Archives an approved proposal snapshot into CERProposalsHistory.
   * Discovers exact column schema from SharePoint, deduplicates by proposal number,
   * updates any existing row and purges duplicates.
   * What: Snapshots a previously Approved CER revision into `CERProposalsHistory` before a revision starts a new cycle.
   * When: Invoked automatically by `updateProposal` when modifying an Approved CER.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async archiveApprovedProposal(original: ICERProposal, options?: { removedAttachmentIds?: string[]; snapshotAttachments?: ICERAttachment[] }): Promise<void> {
    const cerId = (original.cer_proposal_id || original.cerprno || "").trim();
    const propNo = (original.proposal_no || original.cerprno || cerId).trim();

    let ownerSpUserId: number | null = null;
    if (original.owner_email || original.owname) {
      try {
        const ensuredOwner = await PersonFieldService.resolveUser(
          this._spHttpClient,
          this._siteUrl,
          original.owner_email || original.owname
        );
        if (ensuredOwner && ensuredOwner.Id > 0) {
          ownerSpUserId = ensuredOwner.Id;
        }
      } catch (ensureErr) {
        console.warn("[SharePointCERDataService] ensureUser resolution warning for cerOwner on history archive:", ensureErr);
      }
    }

    // 1. Determine target versionTag for this approved snapshot from its lifecycle revision_count
    // revision_count = 0 -> V1, revision_count = 1 -> V2, revision_count = 2 -> V3
    const versionIndex = (Number(original.revision_count) || 0) + 1;
    const versionTag = `V${versionIndex}`;

    // 2. Discover list fields for CERProposalsHistory
    const discoveredFields = await this.getHistoryListFields();

    // 2a. Query active attachments to generate authoritative snapshot manifest
    let snapshotAttachments: ICERAttachment[] = [];
    if (options?.snapshotAttachments && options.snapshotAttachments.length > 0) {
      snapshotAttachments = options.snapshotAttachments;
    } else {
      try {
        snapshotAttachments = await this.getAttachments(cerId, { forceRefresh: true });
      } catch {
        snapshotAttachments = [];
      }
    }

    const manifestEntries: ICERAttachmentManifestEntry[] = snapshotAttachments.map((a) => ({
      id: String(a.id),
      name: a.name,
      size: a.size || 0,
      type: a.type || "application/octet-stream",
      server_relative_url: a.server_relative_url || a.data_url || `/sites/CERManagementSystemUAT/CERAttachments/${cerId}_${a.name}`,
      data_url: a.data_url || a.server_relative_url || `/sites/CERManagementSystemUAT/CERAttachments/${cerId}_${a.name}`,
      uploaded_by: a.uploaded_by || "User",
      uploaded_date: a.uploaded_date || new Date().toISOString(),
      version_tag: versionTag,
      proposal_no: propNo,
    }));
    const manifestJson = JSON.stringify(manifestEntries);

    // 2b. Stamp approved snapshot attachments in CERAttachments library with this snapshot's versionTag
    try {
      await this._stampAttachmentsForApprovedVersion(cerId, versionTag, snapshotAttachments, options?.removedAttachmentIds);
    } catch (attQueryErr) {
      console.warn("[SharePointCERDataService] Warning updating attachments with version in archiveApprovedProposal:", attQueryErr);
    }

    const payload = this._buildHistoryPayload(original, ownerSpUserId, discoveredFields, versionTag, manifestJson);

    // 3. Check if a snapshot for THIS EXACT VERSION already exists to prevent duplicate writes on retry
    let existingItems: Array<any> = [];
    const safePropNo = escapeODataString(propNo);
    const safeCerId = escapeODataString(cerId);

    try {
      existingItems = await this._sp.getListItems<any>(SP_LISTS.CER_PROPOSALS_HISTORY, {
        filter: `cerPrId eq '${safeCerId}' and (version eq '${versionTag}' or Version eq '${versionTag}')`,
        select: "Id,Title,proposalNo,proposal_no,amount,cerPrId,version,Version",
        top: 5,
      });
    } catch {
      try {
        const allHist = await this._sp.getListItems<any>(SP_LISTS.CER_PROPOSALS_HISTORY, {
          filter: `cerPrId eq '${safeCerId}'`,
          select: "Id,Title,proposalNo,proposal_no,amount,cerPrId,version,Version",
          top: 4800,
        });
        existingItems = allHist.filter(
          (it: any) => String(it.version || it.Version || "").trim().toUpperCase() === versionTag
        );
      } catch {
        existingItems = [];
      }
    }

    if (existingItems && existingItems.length > 0) {
      const existingSnap = existingItems[0];
      const existingPropNo = String((existingSnap as any).proposalNo || (existingSnap as any).proposal_no || existingSnap.Title || "").trim().toUpperCase();
      const targetPropNo = String(original.proposal_no || original.cerprno || "").trim().toUpperCase();
      const existingAmount = Number((existingSnap as any).amount || 0);
      const targetAmount = Number(original.amount || 0);

      const isSameBaseline = (!existingPropNo || existingPropNo === targetPropNo) &&
        (isNaN(existingAmount) || existingAmount === 0 || existingAmount === targetAmount);

      if (isSameBaseline) {
        console.log(`[SharePointCERDataService] Historical snapshot for ${versionTag} already exists (ID: ${existingSnap.Id}) and matches approved baseline. Preserving immutable snapshot without mutation.`);
        this._cachedSubmissionsByCerId.clear();
        return;
      }

      throw new Error(
        `[Historical Snapshot Conflict] Cannot overwrite or modify historical snapshot for ${versionTag}: an immutable historical record (ID: ${existingSnap.Id}) already exists with different baseline parameters. Version mutation is strictly prohibited.`
      );
    }

    // 4. Create NEW history item for this version (never overwriting prior version snapshots!)
    await this._executeWithFieldFallback(
      (p) => this._sp.createListItem(SP_LISTS.CER_PROPOSALS_HISTORY, p),
      payload,
      25
    );
    this._cachedSubmissionsByCerId.clear();
  }

  private async _stampAttachmentsForApprovedVersion(
    cerprno: string,
    versionTag: string,
    snapshotAttachments?: ICERAttachment[],
    removedAttachmentIds?: string[]
  ): Promise<void> {
    if (!cerprno || !versionTag) return;
    try {
      const attFields = await this.getAttachmentListFields();
      const vCol = attFields.find((f) => {
        const intName = (f.InternalName || "").toLowerCase();
        const title = (f.Title || "").toLowerCase();
        return intName === "version" || title === "version" || intName.startsWith("version");
      });
      const vColName = vCol ? vCol.InternalName : "version";

      let items: any[] = [];
      try {
        items = await this._sp.getListItems<any>(SP_LISTS.CER_ATTACHMENTS, {
          filter: `cerPrId eq '${cerprno}' or startswith(FileLeafRef, '${cerprno}')`,
          select: `Id,Title,FileLeafRef,cerPrId,${vColName}`,
          top: 4800,
        });
      } catch {
        const allItems = await this._sp.getListItems<any>(SP_LISTS.CER_ATTACHMENTS, {
          select: `Id,Title,FileLeafRef,cerPrId,${vColName}`,
          top: 4800,
        });
        items = allItems.filter(
          (it: any) =>
            (it.cerPrId && it.cerPrId === cerprno) ||
            (it.FileLeafRef && it.FileLeafRef.indexOf(cerprno) !== -1)
        );
      }

      let effectiveSnapshotAtts = snapshotAttachments;
      if (!effectiveSnapshotAtts && (!removedAttachmentIds || removedAttachmentIds.length === 0)) {
        try {
          effectiveSnapshotAtts = await this.getAttachments(cerprno);
        } catch {
          effectiveSnapshotAtts = undefined;
        }
      }

      const hasExplicitTarget = Boolean(
        (removedAttachmentIds && removedAttachmentIds.length > 0) ||
        (effectiveSnapshotAtts && effectiveSnapshotAtts.length > 0)
      );

      const removedSet = new Set((removedAttachmentIds || []).map((id) => String(id).trim().toUpperCase()));
      const approvedIds = new Set((effectiveSnapshotAtts || []).map((a) => String(a.id).trim().toUpperCase()));
      const approvedNames = new Set((effectiveSnapshotAtts || []).map((a) => String(a.name || "").trim().toLowerCase()));

      for (const item of items) {
        if (!item.Id) continue;
        const itemIdStr = String(item.Id).toUpperCase();
        const itemName = String(item.FileLeafRef || item.Title || "").trim().toLowerCase();

        // Only stamp if this attachment belongs to the approved snapshot, was explicitly removed during this cycle,
        // or if no explicit filter was given (meaning all current items of this CER belong to this approved baseline)
        const isTarget =
          !hasExplicitTarget ||
          removedSet.has(itemIdStr) ||
          approvedIds.has(itemIdStr) ||
          (approvedNames.size > 0 && Array.from(approvedNames).some((n) => itemName.indexOf(n) !== -1));

        if (!isTarget) continue;

        const currentVerStr = String(item[vColName] || item.version || item.Version || "").trim();
        const currentTokens = currentVerStr.toUpperCase().split(/[,;\s]+/).map((t) => t.trim()).filter(Boolean);

        let newVerStr = currentVerStr;

        if (removedSet.has(itemIdStr)) {
          if (!currentVerStr) {
            newVerStr = versionTag;
          } else if (currentTokens.indexOf(versionTag.toUpperCase()) === -1) {
            newVerStr = `${currentVerStr}, ${versionTag}`;
          }
        } else {
          if (!currentVerStr) {
            newVerStr = versionTag;
          } else if (currentTokens.indexOf(versionTag.toUpperCase()) === -1) {
            newVerStr = `${currentVerStr}, ${versionTag}`;
          }
        }

        if (newVerStr !== currentVerStr) {
          try {
            await this._executeWithFieldFallback(
              (p) => this._sp.updateListItem(SP_LISTS.CER_ATTACHMENTS, item.Id, p),
              { [vColName]: newVerStr }
            );
            console.log(`[SharePointCERDataService] Stamped attachment ${item.Id} with version '${newVerStr}'`);
          } catch (updateErr) {
            console.warn(`[SharePointCERDataService] Warning updating attachment ${item.Id} version:`, updateErr);
          }
        }
      }
      this._cachedAttachments.clear();
    } catch (err) {
      console.warn(`[SharePointCERDataService] Warning in _stampAttachmentsForApprovedVersion for ${cerprno}:`, err);
    }
  }

  /**
   * What: Fetches both the active CER proposal record and all historical archived versions for a given CER ID.
   * Why: Enables side-by-side version inspection in `CERSubmissionsView` and Status History version pickers.
   * When: Called when opening Proposal History or Status History modals.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getAllSubmissionsForCER(cerProposalId: string): Promise<{ active: ICERProposal | null; history: ICERProposal[] }> {
    const cleanId = (cerProposalId || "").trim();
    if (!cleanId) return { active: null, history: [] };

    const cacheKey = cleanId.toUpperCase();
    const now = Date.now();
    const CACHE_TTL_MS = 15000;

    const cached = this._cachedSubmissionsByCerId.get(cacheKey);
    if (cached && now - cached.timestamp < CACHE_TTL_MS) {
      return {
        active: cached.data.active ? { ...cached.data.active } : null,
        history: cached.data.history.map((h) => ({ ...h })),
      };
    }

    const active = await this.getProposalByNumber(cleanId);
    const parentCerId = active?.cer_proposal_id || active?.cerprno || cleanId;
    let history = await this.getProposalHistory(parentCerId);

    // If history query by parentCerId returned nothing, also try querying by active.proposal_no
    if (history.length === 0 && active?.proposal_no) {
      history = await this.getProposalHistory(active.proposal_no);
      if (history.length === 0) {
        const baseNo = active.proposal_no.replace(/-R\d+$/i, "").trim();
        if (baseNo && baseNo !== active.proposal_no) {
          history = await this.getProposalHistory(baseNo);
        }
      }
    }

    // Comprehensive fallback: If still empty, fetch ALL history items and match in-memory
    if (history.length === 0) {
      try {
        const allHistory = await this.getProposalHistory("ALL");
        const cleanParent = parentCerId.trim().toUpperCase();
        const cleanProp = (active?.proposal_no || cleanId).trim().toUpperCase();
        const baseProp = cleanProp.replace(/-R\d+$/i, "");
        history = allHistory.filter((h) => {
          const hCerId = (h.cer_proposal_id || h.cerprno || "").trim().toUpperCase();
          const hPropNo = (h.proposal_no || h.cerprno || "").trim().toUpperCase();
          const hTitle = ((h as any).Title || (h as any).title || h.proposal_no || "").trim().toUpperCase();
          return (
            (hCerId && (hCerId === cleanParent || hCerId === cleanProp)) ||
            (hPropNo && (hPropNo === cleanProp || hPropNo === baseProp || hPropNo === cleanParent)) ||
            (hTitle && (hTitle === cleanProp || hTitle === baseProp || hTitle === cleanParent))
          );
        });
      } catch (fallbackErr) {
        console.warn("[SharePointCERDataService] Fallback getProposalHistory('ALL') error:", fallbackErr);
      }
    }

    // Auto-heal existing blank rows in CERProposalsHistory:
    // If historical items exist but lack pr_name or sbu, populate in memory without re-archiving
    if (history.length > 0 && active) {
      for (const h of history) {
        if (!h.pr_name) h.pr_name = active.pr_name;
        if (!h.sbu) h.sbu = active.sbu;
      }
    }

    // Deduplicate history items in memory by version tag or ID (never by proposal_no, since post-approval revisions share the same proposal_no)
    const seenVersions = new Set<string>();
    const deduplicatedHistory: ICERProposal[] = [];
    for (const h of history) {
      const vKey = String((h as any).version || (h as any).Version || h.id || "").trim().toUpperCase();
      if (vKey && !seenVersions.has(vKey)) {
        seenVersions.add(vKey);
        deduplicatedHistory.push(h);
      } else if (!vKey) {
        deduplicatedHistory.push(h);
      }
    }
    history = deduplicatedHistory;

    // Self-healing / Backfill:
    // If history in CERProposalsHistory is currently empty, but the active proposal is a post-approval
    // revision (e.g. proposal_no has -R1 or revision_count > 0):
    if (history.length === 0 && active) {
      const activePropNo = (active.proposal_no || active.cerprno || "").trim();
      const isPostApprovalRevision =
        Boolean(activePropNo && /-R\d+$/i.test(activePropNo)) ||
        Number(active.revision_count || 0) > 0;

      if (isPostApprovalRevision) {
        const prevNo = activePropNo.replace(/-R\d+$/i, "");
        if (prevNo !== activePropNo) {
          // Reconstruct previous approved version
          let prevAmount = active.amount;
          try {
            const audits = await this.getAuditTrail(parentCerId);
            const amountAudit = audits.find((a) => a.field_name === "amount" && a.old_value);
            if (amountAudit && amountAudit.old_value) {
              prevAmount = Number(amountAudit.old_value) || active.amount;
            }
          } catch {
            // non-blocking
          }

          const reconstructedApproved: ICERProposal = {
            ...active,
            proposal_no: prevNo,
            cerprno: parentCerId,
            cer_proposal_id: parentCerId,
            status: "Approved",
            amount: prevAmount,
            current_level: 6,
          };

          try {
            await this.archiveApprovedProposal(reconstructedApproved);
            history = [reconstructedApproved];
          } catch (backfillErr) {
            console.warn("[SharePointCERDataService] Backfill archival error:", backfillErr);
            history = [reconstructedApproved];
          }
        }
      }
    }

    const result = { active, history };
    this._cachedSubmissionsByCerId.set(cacheKey, { data: result, timestamp: now });
    if (active?.cer_proposal_id) {
      this._cachedSubmissionsByCerId.set(active.cer_proposal_id.trim().toUpperCase(), { data: result, timestamp: now });
    }
    if (active?.cerprno) {
      this._cachedSubmissionsByCerId.set(active.cerprno.trim().toUpperCase(), { data: result, timestamp: now });
    }
    if (active?.proposal_no) {
      this._cachedSubmissionsByCerId.set(active.proposal_no.trim().toUpperCase(), { data: result, timestamp: now });
    }

    return result;
  }

  /**
   * Resolves the original baseline approved (V1) amount for a proposal if it is undergoing a post-approval revision.
   */
  private async _getV1AmountForProposal(proposal: ICERProposal, priorOriginal?: ICERProposal): Promise<number | undefined> {
    try {
      const cerId = (proposal.cer_proposal_id || proposal.cerprno || "").trim();
      if (!cerId) return undefined;

      // 1. If priorOriginal was the baseline V1 (revision_count == 0), its amount is the V1 amount
      if (priorOriginal && (Number(priorOriginal.revision_count) || 0) === 0 && priorOriginal.amount !== undefined) {
        return Number(priorOriginal.amount);
      }

      // 2. Query CERProposalsHistory snapshots
      const { history } = await this.getAllSubmissionsForCER(cerId);
      if (history && history.length > 0) {
        const v1 = history.find((h) => String((h as any).version || (h as any).Version || "").trim().toUpperCase() === "V1") || history[0];
        if (v1 && v1.amount !== undefined && v1.amount !== null) {
          return Number(v1.amount);
        }
      }

      // 3. Fallback: check earliest audit trail record for amount
      const audits = await this.getAuditTrail(cerId);
      const amountAudits = audits.filter((a) => a.field_name === "amount" && a.old_value);
      if (amountAudits.length > 0) {
        const earliest = amountAudits[amountAudits.length - 1];
        if (earliest && earliest.old_value && !isNaN(Number(earliest.old_value))) {
          return Number(earliest.old_value);
        }
      }
    } catch (e) {
      console.warn("[SharePointCERDataService] Warning resolving V1 amount for post-approval email:", e);
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // 2. CERAuditTrail Operations
  // ---------------------------------------------------------------------------

  /**
   * What: Retrieves chronological field-level audit records from `CERAuditTrail` (optionally scoped to one CER).
   * Why: Provides compliance traceability of proposal edits, submissions, revisions, and workflow actions.
   * When: Displayed in `AuditTrailView` on View CER and standalone Audit views.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getAuditTrail(cerprno?: string): Promise<ICERAuditRecord[]> {
    if (this._auditListUnavailable) {
      return [];
    }
    const candidateLists = [SP_LISTS.CER_AUDIT_TRAIL];
    let lastErr: any = null;

    for (const listName of candidateLists) {
      try {
        let items: Record<string, any>[] = [];
        const fetchItems = typeof this._sp.getAllListItems === "function"
          ? (opts: any) => this._sp.getAllListItems(listName, opts)
          : (opts: any) => this._sp.getListItems(listName, opts);

        if (cerprno) {
          try {
            items = await fetchItems({
              filter: `cerPrId eq '${cerprno}' or Title eq '${cerprno}'`,
              top: 4800,
              orderby: "Created desc",
            });
          } catch {
            const allItems = await fetchItems({
              top: 4800,
              orderby: "Created desc",
            });
            items = allItems.filter((it: any) => (it.cerPrId && it.cerPrId === cerprno) || (it.cerPrNo && it.cerPrNo === cerprno) || it.Title === cerprno);
          }
        } else {
          items = await fetchItems({
            top: 4800,
            orderby: "Created desc",
          });
        }

        return items.map((item) => {
          const rawTimestamp = item.timestamp || item.Created;
          const auditDate = formatLocalDate(rawTimestamp) || item.audit_date || (rawTimestamp ? String(rawTimestamp).split("T")[0] : "");
          const auditTime = formatLocalTime(rawTimestamp) || item.audit_time || "";
          return {
            id: String(item.Id || item.id),
            cerprno: item.cerPrId || item.cerPrNo || item.cerprno || item.Title || "",
            field_name: item.fieldName || item.field_name || "",
            field_desc: item.fieldName || item.field_desc || AUDIT_FIELD_DESCRIPTIONS[item.fieldName || item.field_name] || item.fieldName || item.field_name,
            old_value: item.oldValue || item.old_value || "",
            new_value: item.newValue || item.new_value || "",
            user_name: item.userName || item.user_name || "",
            user_email: item.userEmail || item.user_email || "",
            audit_date: auditDate,
            audit_time: auditTime,
            timestamp: rawTimestamp || new Date().toISOString(),
            is_long_text: !!item.is_long_text,
            action_type: item.actionType || item.action_type || "UPDATE",
          };
        });
      } catch (err) {
        lastErr = err;
      }
    }

    if (lastErr && (String(lastErr?.message || lastErr).indexOf("404") !== -1 || String(lastErr?.message || lastErr).indexOf("does not exist") !== -1)) {
      this._auditListUnavailable = true;
      console.warn("[SharePointCERDataService] CERAuditTrail list not found on site, defaulting to empty audit log:", lastErr);
      return [];
    }

    console.error("[SharePointCERDataService] Error querying CERAuditTrail from SharePoint:", lastErr);
    throw new Error(
      `Unable to load audit trail from SharePoint: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    );
  }

  private async _createAuditRecord(record: ICERAuditRecord): Promise<void> {
    if (this._auditListUnavailable) {
      return;
    }
    const candidateLists = [SP_LISTS.CER_AUDIT_TRAIL];
    const modernPayload: any = {
      Title: record.cerprno,
      cerPrId: record.cerprno,
      fieldName: record.field_name,
      oldValue: record.old_value,
      newValue: record.new_value,
      userName: record.user_name,
      userEmail: record.user_email,
      actionType: record.action_type || "UPDATE",
      timestamp: record.timestamp,
    };
    const legacyPayload = {
      Title: record.cerprno,
      cerPrId: record.cerprno,
      field_name: record.field_name,
      field_desc: record.field_desc,
      old_value: record.old_value,
      new_value: record.new_value,
      user_name: record.user_name,
      user_email: record.user_email,
      audit_date: record.audit_date,
      audit_time: record.audit_time,
      timestamp: record.timestamp,
      is_long_text: record.is_long_text,
    };

    let lastAuditErr: any = null;
    for (const listName of candidateLists) {
      try {
        try {
          await this._sp.createListItem(listName, modernPayload);
          return;
        } catch {
          await this._sp.createListItem(listName, legacyPayload);
          return;
        }
      } catch (e) {
        lastAuditErr = e;
      }
    }
    if (lastAuditErr) {
      const errStr = String(lastAuditErr?.message || lastAuditErr || "");
      if (errStr.includes("404") || errStr.toLowerCase().includes("does not exist") || errStr.toLowerCase().includes("not found")) {
        this._auditListUnavailable = true;
        console.warn("[SharePointCERDataService] CERAuditTrail list not found on site, skipping audit record write.");
        return;
      }
      throw lastAuditErr;
    }
  }

  /**
   * Concurrently processes audit records in bounded parallel batches (maxConcurrency: 5)
   * to maximize throughput while avoiding reverse-proxy / SharePoint 429 throttling.
   * Tracks and returns all failures without silently ignoring them.
   */
  private async _createAuditRecordsBatch(
    records: ICERAuditRecord[],
    maxConcurrency: number = 5
  ): Promise<{ succeededCount: number; failedRecords: ICERAuditRecord[] }> {
    if (!records || records.length === 0) {
      return { succeededCount: 0, failedRecords: [] };
    }

    const failedRecords: ICERAuditRecord[] = [];
    let succeededCount = 0;

    for (let i = 0; i < records.length; i += maxConcurrency) {
      const chunk = records.slice(i, i + maxConcurrency);
      const results = await Promise.all(
        chunk.map((rec) =>
          this._createAuditRecord(rec)
            .then(() => ({ isSuccess: true as const, rec, error: null }))
            .catch((err: any) => ({ isSuccess: false as const, rec, error: err }))
        )
      );

      for (const res of results) {
        if (res.isSuccess) {
          succeededCount++;
        } else {
          failedRecords.push(res.rec);
          console.error(
            `[SharePointCERDataService] Audit record write failed for '${res.rec.field_name}':`,
            res.error
          );
        }
      }
    }

    return { succeededCount, failedRecords };
  }

  // ---------------------------------------------------------------------------
  // 3. CERRemarksHistory Operations
  // ---------------------------------------------------------------------------

  public async getRemarksHistory(_cerprno: string): Promise<ICERRemarksVersion[]> {
    // Feature removed per user request: CERRemarksHistory list removed from SharePoint schema
    return [];
  }

  private async _createRemarksRecord(
    _cerprno: string,
    _version: number,
    _remarksText: string,
    _createdBy: string,
  ): Promise<void> {
    // Feature removed per user request: CERRemarksHistory list removed from SharePoint schema
    return;
  }

  // ---------------------------------------------------------------------------
  // 4. Fixed Six-Level Workflow Operations (CERRoleMatrix Approver Resolution)
  // ---------------------------------------------------------------------------

  /**
   * What: Computes the ordered 6-stage sequential workflow levels populated live with SBU-scoped approvers from `CERRoleMatrix`.
   * Why: Ensures Pending Approvals, Status History, emails, and PDFs always resolve current approvers isolated to the requested SBU.
   * When: Called across View CER, Pending Approvals, Status History Modal, PDF exports, and notifications.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getWorkflowLevels(sbu?: string, forceRefresh = false): Promise<IWorkflowLevel[]> {
    const cacheKey = sbu ? sbu.trim().toLowerCase() : "ALL";
    const now = Date.now();
    const CACHE_TTL_MS = 120000; // 2-minute cache avoids redundant SharePoint list queries

    const cached = this._cachedWorkflowLevels.get(cacheKey);
    if (!forceRefresh && cached && (now - cached.timestamp < CACHE_TTL_MS)) {
      return [...cached.data];
    }

    const inFlight = this._inFlightWorkflowLevels.get(cacheKey);
    if (!forceRefresh && inFlight) {
      const res = await inFlight;
      return [...res];
    }

    const fetchPromise = (async () => {
      try {
        // Fetch user roles to dynamically resolve approvers from CERRoleMatrix
        let approverRoles: IUserRoleAssignment[] = [];
        try {
          approverRoles = await this.getUserRoles(forceRefresh);
        } catch (e) {
          console.warn("[SharePointCERDataService] Failed to load roles for workflow levels:", e);
        }

        const buildLevelsForSbu = (targetSbu: string): IWorkflowLevel[] => {
          return FIXED_6_LEVEL_APPROVAL_STAGES.map((stage) => {
            const lid = stage.level;
            const isPO = stage.isProjectOwnerStage;

            let matchedUsers: IUserRoleAssignment[] = [];
            if (!isPO) {
              // Retrieve active Approvers assigned to this level in CERRoleMatrix
              const eligibleForLevel = approverRoles.filter(
                (u) =>
                  u.is_active !== false &&
                  u.approval_level !== undefined &&
                  u.approval_level !== null &&
                  Number(u.approval_level) === Number(lid)
              );

              let candidates: IUserRoleAssignment[] = [];
              if (targetSbu && targetSbu.toLowerCase() !== "all") {
                const exactSbuUsers = eligibleForLevel.filter((u) => Boolean(u.sbu && u.sbu.toLowerCase() === targetSbu.toLowerCase()));
                const allSbuUsers = eligibleForLevel.filter((u) => Boolean(u.sbu && u.sbu.toLowerCase() === "all"));
                candidates = exactSbuUsers.concat(allSbuUsers);
              } else {
                candidates = eligibleForLevel;
              }

              // Deduplicate: by verified user_id if present, otherwise by normalized login / email
              const seenKeys: string[] = [];
              for (const u of candidates) {
                const dedupKey = u.user_id && u.user_id > 0
                  ? `id:${u.user_id}`
                  : `login:${PersonFieldService.normalizeLogon(u.login_name || u.user_email)}`;
                if (dedupKey && seenKeys.indexOf(dedupKey) === -1) {
                  seenKeys.push(dedupKey);
                  matchedUsers.push(u);
                }
              }
            }

            const allEmails = matchedUsers.map((u) => u.user_email).filter(Boolean);
            const allNames = matchedUsers.map((u) => u.user_name).filter(Boolean);

            return {
              id: `L${lid}-${targetSbu || "ALL"}`,
              level_id: lid,
              level_name: stage.name,
              role_title: stage.roleTitle,
              sbu: targetSbu || "All",
              is_active: true,
              assignment_type: stage.assignmentType,
              is_project_owner_stage: isPO,
              approver_name: isPO
                ? "Project Owner (Auto-fetched from CER Proposal)"
                : allNames.length > 0
                ? allNames.join(", ")
                : "",
              approver_email: isPO
                ? ""
                : allEmails.length > 0
                ? allEmails.join(";")
                : "",
              approvers: matchedUsers,
              created_by: matchedUsers[0] ? matchedUsers[0].assigned_by : "System",
              created_date: matchedUsers[0] ? matchedUsers[0].assigned_date : "",
            };
          });
        };

        let resultLevels: IWorkflowLevel[] = [];
        const trimmedSbu = sbu ? sbu.trim() : "";
        if (trimmedSbu && trimmedSbu.toLowerCase() !== "all") {
          resultLevels = buildLevelsForSbu(trimmedSbu);
        } else {
          // When no specific SBU or "All" is requested, build levels for ALL known SBUs so that
          // find operations matching any SBU succeed, plus "All" fallback.
          const allKnownSbus = await this.getSBUs().catch(() => []);
          const targetSbuList = allKnownSbus.length > 0
            ? allKnownSbus.map((s) => s.title)
            : Array.from(ROLE_MATRIX_SBUS);

          for (const sbuName of targetSbuList) {
            resultLevels.push(...buildLevelsForSbu(sbuName));
          }
          resultLevels.push(...buildLevelsForSbu("All"));
        }

        this._cachedWorkflowLevels.set(cacheKey, { data: resultLevels, timestamp: Date.now() });
        return resultLevels;
      } finally {
        this._inFlightWorkflowLevels.delete(cacheKey);
      }
    })();

    this._inFlightWorkflowLevels.set(cacheKey, fetchPromise);
    const result = await fetchPromise;
    return [...result];
  }

  public async saveWorkflowLevels(_levels: IWorkflowLevel[]): Promise<void> {
    this.clearRoleMatrixCache();
    // CERWorkflowLevels list has been retired and deleted from SharePoint.
    // The application strictly uses the hardcoded fixed 6-level sequential workflow, resolving approvers from CERRoleMatrix.
    return Promise.resolve();
  }

  // ---------------------------------------------------------------------------
  // 5. CERApprovalDecisions Operations
  // ---------------------------------------------------------------------------

  /**
   * What: Fetches all recorded approval/rejection/send-back decision items for a CER from `CERApprovalDecisions`.
   * Why: Drives stage completion checks, Status History timelines, and PDF workflow tables with caching and deduplication.
   * When: Invoked by `DisplayCERView`, `StatusHistoryModal`, `ApprovalHistoryView`, and `PDFExportService`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getApprovalDecisions(cerprno: string, forceRefresh: boolean = false): Promise<IApprovalDecision[]> {
    const key = (cerprno || "").trim().toUpperCase();
    const now = Date.now();
    const CACHE_TTL_MS = 25000;

    const cached = this._cachedApprovalDecisions.get(key);
    if (!forceRefresh && cached && now - cached.timestamp < CACHE_TTL_MS) {
      return cached.data.map((d) => ({ ...d }));
    }

    const inFlight = this._inFlightApprovalDecisions.get(key);
    if (!forceRefresh && inFlight) {
      const res = await inFlight;
      return res.map((d) => ({ ...d }));
    }

    const fetchPromise = (async () => {
      const candidateLists = [SP_LISTS.CER_APPROVAL_DECISIONS];
      let lastErr: any = null;

      for (const listName of candidateLists) {
        try {
          let items: Record<string, any>[] = [];
          // Tier 1: Modern schema with linking column cerPrId, Author & approver Person fields expanded
          try {
            items = await this._sp.getListItems<Record<string, any>>(listName, {
              filter: `cerPrId eq '${cerprno}' or Title eq '${cerprno}'`,
              select: "Id,Title,cerPrId,levelId,decision,remarks,decidedAt,Created,version,Version,Author/Id,Author/Title,Author/EMail,approver/Id,approver/Title,approver/EMail",
              expand: "Author,approver",
              top: 4800,
              orderby: "Created desc",
            });
          } catch {
            // Tier 2: Query by linking column cerPrId with Author expanded (built-in SharePoint field)
            try {
              items = await this._sp.getListItems<Record<string, any>>(listName, {
                filter: `cerPrId eq '${cerprno}' or Title eq '${cerprno}'`,
                select: "Id,Title,cerPrId,levelId,decision,remarks,decidedAt,Created,version,Version,Author/Id,Author/Title,Author/EMail",
                expand: "Author",
                top: 4800,
                orderby: "Created desc",
              });
            } catch {
              // Tier 3: Fetch recent list items and match by cerPrId/Title in memory with Author expanded
              try {
                const allItems = await this._sp.getListItems<Record<string, any>>(listName, {
                  select: "Id,Title,cerPrId,levelId,decision,remarks,decidedAt,Created,version,Version,Author/Id,Author/Title,Author/EMail",
                  expand: "Author",
                  top: 4800,
                  orderby: "Created desc",
                });
                items = allItems.filter(
                  (it: any) => (it.cerPrId && it.cerPrId === cerprno) || (it.cerPrNo && it.cerPrNo === cerprno) || it.Title === cerprno
                );
              } catch {
                try {
                  const allItems = await this._sp.getListItems<Record<string, any>>(listName, {
                    top: 4800,
                    orderby: "Created desc",
                  });
                  items = allItems.filter(
                    (it: any) => (it.cerPrId && it.cerPrId === cerprno) || (it.cerPrNo && it.cerPrNo === cerprno) || it.Title === cerprno
                  );
                } catch {
                  items = [];
                }
              }
            }
          }

          const mapped = items.map((item) => {
            const approverPerson =
              PersonFieldService.extractPersonField(item, "approver") ||
              PersonFieldService.extractPersonField(item, "Author");

            const approverName =
              approverPerson?.name ||
              item.approver_name ||
              item.approverName ||
              (typeof item.approver === "string" ? item.approver : "") ||
              "";

            const approverEmail =
              approverPerson?.email ||
              item.approver_email ||
              item.approverEmail ||
              "";
            const levelId = Number(item.levelId ?? item.level_id ?? 1);

            const rawDec = item.decision ? String(item.decision).toUpperCase().trim() : "APPROVED";
            const mappedDecision: ApprovalDecisionType =
              rawDec === "REJECTED"
                ? "REJECTED"
                : rawDec === "SENT_BACK" || rawDec === "SEND_BACK" || rawDec === "REVISED" || rawDec === "SEND BACK" || rawDec === "SENT BACK"
                ? "SENT_BACK"
                : "APPROVED";

            return {
              id: String(item.Id || item.id),
              cerprno: item.cerPrId || item.cerPrNo || item.cerprno || item.Title,
              level_id: levelId,
              level_name: item.level_name || `Level ${levelId}`,
              approver_name: approverName,
              approver_email: approverEmail,
              decision: mappedDecision,
              comments: item.remarks || item.comments || "",
              decision_date: item.decidedAt || item.decision_date || item.Created || new Date().toISOString(),
              timestamp: item.decidedAt || item.decision_date || item.Created || new Date().toISOString(),
              version: (() => {
                const rawV = item.version || item.Version || item.VersionTag || item.versionTag || item.Version_x0020_Tag || item.version_tag;
                return rawV ? String(rawV).trim().toUpperCase() : undefined;
              })(),
            };
          });

          this._cachedApprovalDecisions.set(key, { data: mapped, timestamp: Date.now() });
          return mapped;
        } catch (e) {
          lastErr = e;
        }
      }

      if (lastErr && (String(lastErr?.message || lastErr).indexOf("404") !== -1 || String(lastErr?.message || lastErr).indexOf("does not exist") !== -1 || String(lastErr?.message || lastErr).indexOf("List not found") !== -1)) {
        console.warn("[SharePointCERDataService] CERApprovalDecisions list not found on site, defaulting to empty decisions list:", lastErr);
        return [];
      }

      console.error("[SharePointCERDataService] Error querying CERApprovalDecisions from SharePoint:", lastErr);
      throw new Error(`Unable to load approval decisions from SharePoint: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
    })();

    this._inFlightApprovalDecisions.set(key, fetchPromise);
    try {
      const res = await fetchPromise;
      return res.map((d) => ({ ...d }));
    } finally {
      this._inFlightApprovalDecisions.delete(key);
    }
  }

  /**
   * What: Records an Approver's `Approve`, `Reject`, or `Send Back` decision, advances or transitions workflow state, updates SharePoint, and queues lifecycle emails.
   * Why: Enforces server-side RBAC/Segregation-of-Duties checks, optimistic state consistency, and full audit logging in one transaction flow.
   * When: Triggered from `PendingApprovalsView`, `DisplayCERView`, `ApprovalDecisionModal`, and `BulkApprovalModal`.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async recordDecision(params: {
    cerprno: string;
    level_id: number;
    approver_name: string;
    approver_email: string;
    decision: "APPROVED" | "REJECTED" | "SENT_BACK" | "SEND_BACK";
    comments: string;
  }): Promise<{ success: boolean; newStatus: string; nextLevel: number }> {
    // Safeguard 4: In-flight decision request deduplication (prevents rapid double-clicks from sending duplicate requests)
    const lockKey = `${(params.cerprno || "").trim().toUpperCase()}::L${params.level_id}`;
    const activeFlight = this._inFlightDecisions.get(lockKey);
    if (activeFlight) {
      console.warn(`[SharePointCERDataService] Duplicate decision in flight for ${lockKey}. Reusing active request.`);
      return activeFlight;
    }

    const decisionPromise = (async () => {
      try {
        const now = new Date().toISOString();

        // Safeguard: Genuinely independent pre-flight reads in parallel (Proposal, Prior Decisions, Approver SP User, History)
        const [existingProposal, priorDecisions, approverUser, hist] = await Promise.all([
          this.getProposalByNumber(params.cerprno),
          this.getApprovalDecisions(params.cerprno).catch((err) => {
            console.warn("[SharePointCERDataService] Failed to load prior approval decisions:", err);
            return [] as IApprovalDecision[];
          }),
          params.approver_email
            ? PersonFieldService.resolveUser(this._spHttpClient, this._siteUrl, params.approver_email).catch((ensureErr) => {
                console.warn("[SharePointCERDataService] ensureUser resolution warning for approver:", ensureErr);
                return null;
              })
            : Promise.resolve(null),
          this.getProposalHistory((params.cerprno || "").trim()).catch(() => []),
        ]);

        // Enterprise RBAC: Segregation of Duties - Initiator/Owner CANNOT approve their own CER
        if (!existingProposal) {
          throw new Error(`Cannot record decision: Proposal '${params.cerprno}' not found in SharePoint CERProposals list.`);
        }

        if (existingProposal.status !== "In Approval") {
          throw new Error(
            `Cannot record decision: Proposal '${params.cerprno}' is currently in '${existingProposal.status}' status, not 'In Approval'.`
          );
        }

        if (existingProposal.current_level !== params.level_id) {
          throw new Error(
            `Cannot record decision: Proposal '${params.cerprno}' is at approval Level ${existingProposal.current_level}, but decision was submitted for Level ${params.level_id}. Please refresh the proposal to review its current status.`
          );
        }

        const proposalSBU = existingProposal.sbu || "RJ North";
        const workflowLevels = await this.getWorkflowLevels(proposalSBU, false);
        const activeLevels = workflowLevels
          .filter((l) => l.is_active)
          .sort((a, b) => a.level_id - b.level_id);

        const currentLevelConfig = activeLevels.find((l) => l.level_id === params.level_id);
        const isCurrentPO = currentLevelConfig ? isProjectOwnerStage(currentLevelConfig) : false;

        const approverEmail = (params.approver_email || "").trim().toLowerCase();
        const ownerEmail = (existingProposal.owner_email || "").trim().toLowerCase();
        const isEmailMatch = approverEmail && ownerEmail && approverEmail === ownerEmail;

        const approverName = (params.approver_name || "").trim().toLowerCase();
        const ownerName = (existingProposal.owname || "").trim().toLowerCase();
        const isNameMatch = approverName && ownerName && approverName === ownerName;
        const isOwner = isEmailMatch || isNameMatch;

        const stageApproverEmail = (currentLevelConfig?.approver_email || "").trim().toLowerCase();
        const creator = (existingProposal.created_by || "").trim().toLowerCase();
        const isCreator = Boolean(creator && (creator === approverEmail || creator === approverName));

        if (isCurrentPO) {
          // Dynamic Project Owner stage: ONLY the designated Project Owner can approve
          if (!isOwner) {
            throw new Error(
              `Access Denied: Only the designated Project Owner (${existingProposal.owname || existingProposal.owner_email}) can approve this stage.`
            );
          }
        } else {
          // Non-Project Owner stage (L1, L3, L4, L5, L6): Controlled strictly by Approval Role Matrix.
          const stageApproverEmails = stageApproverEmail
            ? stageApproverEmail.split(/[;,]/).map((e) => e.trim().toLowerCase()).filter(Boolean)
            : [];
          const hasStageApprovers = Boolean(currentLevelConfig?.approvers && currentLevelConfig.approvers.length > 0);

          if (stageApproverEmails.length === 0 && !hasStageApprovers) {
            throw new Error(
              `Access Denied: Approval Level ${params.level_id} is currently unassigned in the Approval Role Matrix.`
            );
          }

          const isApprovedByDesignated =
            stageApproverEmails.indexOf(approverEmail) !== -1 ||
            Boolean(currentLevelConfig?.approvers && currentLevelConfig.approvers.some((app) => (app.user_email || "").trim().toLowerCase() === approverEmail || (app.login_name || "").trim().toLowerCase() === approverEmail));

          if (!isApprovedByDesignated) {
            throw new Error(
              `Access Denied: This approval stage is assigned to designated approvers in the Approval Role Matrix. You are not authorized to approve Level ${params.level_id}.`
            );
          }
        }

        // 1. Resolve SharePoint item ID (spId) and target proposal list
        let spId: number = 0;
        let targetProposalList: string = SP_LISTS.CER_PROPOSALS;

        if (existingProposal.id && /^\d+$/.test(existingProposal.id)) {
          spId = parseInt(existingProposal.id, 10);
        } else {
          const candidateProposalLists = [SP_LISTS.CER_PROPOSALS];
          for (const listName of candidateProposalLists) {
            try {
              let items: Array<{ Id: number }> = [];
              try {
                items = await this._sp.getListItems<{ Id: number }>(listName, {
                  filter: `cerPrId eq '${params.cerprno}' or proposalNo eq '${params.cerprno}' or Title eq '${params.cerprno}'`,
                  select: "Id",
                  top: 1,
                });
              } catch {
                const allItems = await this._sp.getListItems<any>(listName, {
                  select: "Id,cerPrId,Title,proposalNo",
                  top: 4800,
                });
                items = allItems.filter(
                  (it: any) =>
                    (it.cerPrId && it.cerPrId === params.cerprno) ||
                    (it.cerPrNo && it.cerPrNo === params.cerprno) ||
                    it.Title === params.cerprno ||
                    (it.proposalNo && it.proposalNo === params.cerprno)
                );
              }
              if (items.length > 0) {
                spId = items[0].Id;
                targetProposalList = listName;
                break;
              }
            } catch {
              // continue to next candidate list
            }
          }
        }

        if (!spId) {
          throw new Error(`Cannot record decision: Proposal '${params.cerprno}' not found in SharePoint CERProposals list.`);
        }

        const creatorEmail = (existingProposal.owner_email || "").trim();

        // 2. Concurrency / Idempotency check: prevent duplicate submissions at the same level (Safeguard 4)
        const priorEmails = priorDecisions.map((d) => (d.approver_email || "").trim()).filter(Boolean);
        const sentBackDecs = priorDecisions.filter(
          (d) => (d.decision || "").trim().toUpperCase() === "SENT_BACK"
        );
        const latestSendBackTime = sentBackDecs.length > 0
          ? Math.max(...sentBackDecs.map((d) => new Date((d as any).decision_date || d.timestamp || 0).getTime()))
          : 0;

        const DOUBLE_SUBMISSION_DEBOUNCE_MS = 10000; // 10 seconds anti-double-click window

        const recentDuplicate = priorDecisions.find((d) => {
          if (d.level_id !== params.level_id) return false;
          const decTime = new Date((d as any).decision_date || d.timestamp || 0).getTime();
          if (isNaN(decTime)) return false;

          // Ignore decisions from prior iterations (recorded on or before the latest send-back)
          if (latestSendBackTime > 0 && decTime <= latestSendBackTime) return false;

          // Only flag if a duplicate decision was recorded within the rapid double-click window
          return Date.now() - decTime < DOUBLE_SUBMISSION_DEBOUNCE_MS;
        });
        if (recentDuplicate) {
          throw new Error(
            `Duplicate submission detected: Approval decision for Level ${params.level_id} was already recorded moments ago by ${recentDuplicate.approver_name || recentDuplicate.approver_email}. Please refresh the proposal.`
          );
        }

        // 3. Resolve approver user id for native Person field in CERApprovalDecisions (from pre-flight read)
        const approverUserId: number | undefined = approverUser?.Id;

        // 4. Pre-compute and validate next workflow stage outcome BEFORE persisting decision
        const nextLevelConfig = activeLevels.find((l) => l.level_id > params.level_id);
        const isNextPO = nextLevelConfig ? isProjectOwnerStage(nextLevelConfig) : false;

        if (params.decision === "APPROVED" && nextLevelConfig && isNextPO) {
          if (!isValidEmail(existingProposal.owner_email)) {
            throw new Error(
              `Cannot route to next approval stage '${nextLevelConfig.level_name}': Project Owner Email ('${existingProposal.owner_email || ""}') is missing or invalid.`
            );
          }
        }
        let newStatus = "In Approval";
        let nextLevel = params.level_id;
        let nextRole = "";
        let nextEmail = "";

        if (params.decision === "REJECTED") {
          newStatus = "Rejected";
          nextRole = "Rejected";
          nextEmail = "";
        } else if (params.decision === "SENT_BACK" || params.decision === "SEND_BACK") {
          newStatus = "Send Back";
          nextLevel = 1;
          nextRole = "Initiator (Rework)";
          nextEmail = existingProposal.owner_email || creatorEmail;
        } else if (!nextLevelConfig) {
          newStatus = "Approved";
          nextLevel = activeLevels.length + 1;
          nextRole = "Approved";
          nextEmail = "";
        } else {
          newStatus = "In Approval";
          nextLevel = nextLevelConfig.level_id;
          nextRole = nextLevelConfig.role_title;
          nextEmail = isNextPO ? (existingProposal.owner_email || "") : (nextLevelConfig.approver_email || "");
        }

        let nextPendingUserIds: number[] = [];
        let nextEmailsList: string[] = [];
        let nextNamesList: string[] = [];
        const decision = params.decision;

        if (decision === "APPROVED") {
          if (nextLevelConfig) {
            if (isNextPO) {
              let ownerId: number | null = null;
              const ownerIdent = existingProposal.owner_email || existingProposal.owname;
              if (ownerIdent) {
                try {
                  const ensured = await PersonFieldService.resolveUser(
                    this._spHttpClient,
                    this._siteUrl,
                    ownerIdent
                  );
                  if (ensured && ensured.Id > 0) {
                    ownerId = ensured.Id;
                  }
                } catch (err) {
                  console.warn("[SharePointCERDataService] Failed to resolve owner for L2:", err);
                }
              }
              if (!ownerId) {
                throw new Error(`Cannot advance workflow to Project Owner: Failed to resolve SharePoint User ID for proposal owner '${ownerIdent}'.`);
              }
              nextPendingUserIds = [ownerId];
              nextEmailsList = [existingProposal.owner_email || ""];
              nextNamesList = [existingProposal.owname || existingProposal.owner_email || ""].filter(Boolean);
            } else {
              const levelApprovers = nextLevelConfig.approvers || [];
              if (levelApprovers.length > 0 || nextEmail) {
                const resolved = await this._resolveApproversForStage(
                  levelApprovers,
                  nextEmail,
                  nextLevelConfig.role_title || `Level ${nextLevel}`
                );
                if (resolved.userIds.length > 0) {
                  nextPendingUserIds = resolved.userIds;
                  nextEmailsList = resolved.resolvedEmails;
                  nextNamesList = resolved.approverNames;
                }
              } else {
                console.warn(
                  `[SharePointCERDataService] No active approvers configured in CERRoleMatrix for next stage Level ${nextLevel} (${nextLevelConfig.role_title}). Advancing workflow pending assignment.`
                );
              }
              if (nextNamesList.length === 0 && levelApprovers.length > 0) {
                nextNamesList = levelApprovers.map((a) => (a.user_name || a.user_email || "").trim()).filter(Boolean);
              }
            }
          } else {
            // Final approval reached
            nextPendingUserIds = [];
            nextEmailsList = [];
            nextNamesList = [];
          }
        } else if (decision === "REJECTED") {
          nextPendingUserIds = [];
          nextEmailsList = [];
        } else if (decision === "SEND_BACK" || decision === "SENT_BACK") {
          let creatorId: number | null = null;
          const targetIdentity = existingProposal.owner_email || existingProposal.created_by || existingProposal.owname;
          if (targetIdentity) {
            try {
              const ensured = await PersonFieldService.resolveUser(
                this._spHttpClient,
                this._siteUrl,
                targetIdentity
              );
              if (ensured && ensured.Id > 0) {
                creatorId = ensured.Id;
              }
            } catch (err) {
              console.warn("[SharePointCERDataService] Failed to resolve initiator for Send Back:", err);
            }
          }
          if (creatorId) {
            nextPendingUserIds = [creatorId];
          }
          nextEmailsList = [targetIdentity || ""];
        }

        const modernUpdatePayload: Record<string, any> = {
          status: newStatus,
          currentLevel: nextLevel,
          pendingWithRole: nextRole,
        };

        if (nextPendingUserIds.length > 0) {
          modernUpdatePayload.pendingWithEmailId = SharePointCERDataService._preferFlatPersonArray
            ? nextPendingUserIds
            : { results: nextPendingUserIds };
        } else {
          modernUpdatePayload.pendingWithEmailId = SharePointCERDataService._preferFlatPersonArray
            ? []
            : { results: [] };
        }
        delete modernUpdatePayload.pendingWithEmail;
        delete modernUpdatePayload.pendingWith;
        delete modernUpdatePayload.pendingWithId;

        // 5. Post decision record to CERApprovalDecisions (with fallback)
        // Version cycle must align with approved version count (Serial 1 = V1, Serial 2 = V2, etc.)
        // Send-backs and re-triggers within a cycle must NEVER increment the version tag.
        const versionIndex = (hist?.length || 0) + 1;
        const versionTag = `V${versionIndex}`;

        const modernDecisionPayload: Record<string, any> = {
          Title: params.cerprno,
          cerPrId: params.cerprno,
          levelId: params.level_id,
          decision: params.decision === "REJECTED" ? "Rejected" : (params.decision === "SENT_BACK" || params.decision === "SEND_BACK") ? "Send Back" : "Approved",
          remarks: params.comments || "",
          decidedAt: now,
          version: versionTag,
        };
        if (approverUserId) {
          Object.assign(
            modernDecisionPayload,
            PersonFieldService.formatPersonFieldPayload("approver", approverUserId)
          );
        }

        const legacyDecisionPayload: Record<string, any> = {
          Title: `${params.cerprno}-L${params.level_id}`,
          cerPrId: params.cerprno,
          level_id: params.level_id,
          level_name: `Level ${params.level_id}`,
          approver_name: params.approver_name,
          approver_email: params.approver_email,
          decision: (params.decision === "SENT_BACK" || params.decision === "SEND_BACK") ? "Send Back" : params.decision === "REJECTED" ? "Rejected" : "Approved",
          comments: params.comments || "",
          decision_date: now,
          version: versionTag,
        };

        const candidateDecisionLists = [SP_LISTS.CER_APPROVAL_DECISIONS];
        let decisionRecorded = false;
        let decisionErr: any = null;

        for (const dList of candidateDecisionLists) {
          const decisionOptions = {
            isIdempotent: false,
            reconcileFn: async () => {
              try {
                const query = await this._sp.getListItems<any>(dList, {
                  filter: `(cerPrId eq '${params.cerprno}' or Title eq '${params.cerprno}') and (levelId eq ${params.level_id} or level_id eq ${params.level_id})`,
                  select: "Id,Title,cerPrId",
                  top: 1,
                });
                return query && query.length > 0 ? { Id: query[0].Id } : null;
              } catch {
                return null;
              }
            },
          };

          try {
            try {
              await this._executeWithFieldFallback(
                (payload) => this._sp.createListItem(dList, payload, decisionOptions),
                modernDecisionPayload
              );
              decisionRecorded = true;
              break;
            } catch {
              await this._executeWithFieldFallback(
                (payload) => this._sp.createListItem(dList, payload, decisionOptions),
                legacyDecisionPayload
              );
              decisionRecorded = true;
              break;
            }
          } catch (err: any) {
            decisionErr = err;
          }
        }

        if (!decisionRecorded) {
          console.error("[SharePointCERDataService] Failed to record decision in CERApprovalDecisions:", decisionErr);
          throw new Error(
            `Unable to save approval decision to SharePoint. No successful save could be confirmed. Please verify the proposal before retrying. (Details: ${decisionErr instanceof Error ? decisionErr.message : String(decisionErr)})`
          );
        }

        // Safeguard 1 & 3: Dependent write to CERProposals remains strictly sequential with If-Match: etag
        try {
          await this._executeWithFieldFallback(
            (payload) => this._sp.updateListItem(targetProposalList, spId, payload, existingProposal.etag),
            modernUpdatePayload
          );
        } catch (updateErr) {
          console.error("[SharePointCERDataService] Primary decision was recorded, but updating CERProposals status failed:", updateErr);
          throw new Error(
            `Approval decision was recorded, but updating proposal status failed in SharePoint. The decision has been logged (Level ${params.level_id}). Please do not re-submit your approval; contact your CER Administrator or refresh the proposal to reconcile. (Details: ${updateErr instanceof Error ? updateErr.message : String(updateErr)})`
          );
        }

        this._cachedProposals = null;
        this._cachedProposalByNumber.delete(params.cerprno.toUpperCase());
        this._cachedApprovalDecisions.delete(params.cerprno.toUpperCase());
        this._cachedSubmissionsByCerId.clear();

        if (newStatus === "Approved") {
          const approvedVerTag = `V${(Number(existingProposal.revision_count) || 0) + 1}`;
          try {
            const currentAtts = await this.getAttachments(params.cerprno, { proposal: existingProposal });
            await this._stampAttachmentsForApprovedVersion(params.cerprno, approvedVerTag, currentAtts);
          } catch (stampErr) {
            console.warn("[SharePointCERDataService] Warning auto-stamping attachments on final approval:", stampErr);
          }
        }

        // Safeguard 5: Durable outbox email notifications batched concurrently via Promise.all
        const cerPrId = existingProposal.cer_proposal_id || existingProposal.cerprno || params.cerprno;
        const notificationsToQueue: Array<Parameters<typeof this._triggerEmailNotification>[0]> = [];

        if (newStatus === "Approved") {
          // Final Sanction
          const stakeholderRecipients = EmailTemplateService.resolveStakeholderEmails(existingProposal);
          if (stakeholderRecipients) {
            const emailData = EmailTemplateService.renderFinalSanctionEmail(existingProposal, params.approver_name, params.comments);
            notificationsToQueue.push({
              cerPrId,
              scenario: "FinalSanction",
              recipientEmails: stakeholderRecipients,
              ccEmails: params.approver_email,
              emailSubject: emailData.subject,
              emailBody: emailData.body,
              importance: "High",
            });
          }
        } else if (newStatus === "In Approval") {
          // Stage Advancement: notify next level approvers and owner update
          const nextApproverEmails = nextEmailsList.filter(Boolean).join("; ");
          if (nextApproverEmails) {
            let v1Amount: number | undefined = undefined;
            if ((existingProposal.revision_count || 0) > 0 || /-R\d+$/i.test(existingProposal.proposal_no || "")) {
              v1Amount = await this._getV1AmountForProposal(existingProposal);
            }
            const approverEmailData = EmailTemplateService.renderStageAdvancementApproverEmail(
              existingProposal,
              params.approver_name,
              params.comments,
              nextLevel,
              nextRole,
              { v1Amount, pendingApproverNames: nextNamesList }
            );
            notificationsToQueue.push({
              cerPrId,
              scenario: "StageAdvancement",
              recipientEmails: nextApproverEmails,
              emailSubject: approverEmailData.subject,
              emailBody: approverEmailData.body,
              importance: "High",
            });
          }

          const stakeholderRecipients = EmailTemplateService.resolveStakeholderEmails(existingProposal);
          if (stakeholderRecipients) {
            const ownerEmailData = EmailTemplateService.renderStageAdvancementOwnerEmail(
              existingProposal,
              params.approver_name,
              params.level_id,
              nextLevel,
              nextRole,
              { pendingApproverNames: nextNamesList }
            );
            notificationsToQueue.push({
              cerPrId,
              scenario: "StageAdvancement_Update",
              recipientEmails: stakeholderRecipients,
              emailSubject: ownerEmailData.subject,
              emailBody: ownerEmailData.body,
              importance: "Normal",
            });
          }
        } else if (newStatus === "Send Back") {
          // Revision Requested
          const stakeholderRecipients = EmailTemplateService.resolveStakeholderEmails(existingProposal);
          if (stakeholderRecipients) {
            const emailData = EmailTemplateService.renderSendBackEmail(
              existingProposal,
              params.approver_name,
              params.comments,
              params.level_id
            );
            notificationsToQueue.push({
              cerPrId,
              scenario: "SendBack",
              recipientEmails: stakeholderRecipients,
              ccEmails: params.approver_email,
              emailSubject: emailData.subject,
              emailBody: emailData.body,
              importance: "High",
            });
          }
        } else if (newStatus === "Rejected") {
          // Proposal Rejected
          const stakeholderRecipients = EmailTemplateService.resolveStakeholderEmails(existingProposal);
          if (stakeholderRecipients) {
            const emailData = EmailTemplateService.renderRejectionEmail(
              existingProposal,
              params.approver_name,
              params.comments,
              params.level_id
            );
            notificationsToQueue.push({
              cerPrId,
              scenario: "Rejected",
              recipientEmails: stakeholderRecipients,
              ccEmails: params.approver_email,
              emailSubject: emailData.subject,
              emailBody: emailData.body,
              importance: "High",
            });
          }
        }

        if (notificationsToQueue.length > 0) {
          await Promise.all(notificationsToQueue.map((n) => this._triggerEmailNotification(n)));
        }

        return {
          success: true,
          newStatus,
          nextLevel,
        };
      } finally {
        this._inFlightDecisions.delete(lockKey);
      }
    })();

    this._inFlightDecisions.set(lockKey, decisionPromise);
    return decisionPromise;
  }

  // ---------------------------------------------------------------------------
  // 6. CERAttachments Operations (Document Library)
  // ---------------------------------------------------------------------------

  /**
   * What: Retrieves attachments belonging to a CER proposal (optionally scoped to a specific archived revision timestamp/version).
   * Why: Separates files attached to historical revisions vs active working revisions cleanly across SharePoint Document Library queries.
   * When: Called by `DisplayCERView`, `ChangeCERView`, and attachment viewers.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getAttachments(
    cerprno: string,
    options: boolean | { forceRefresh?: boolean; versionTag?: string; proposalNo?: string; proposal?: ICERProposal } = false
  ): Promise<ICERAttachment[]> {
    const key = (cerprno || "").trim().toUpperCase();
    const now = Date.now();
    const CACHE_TTL_MS = 25000;
    const forceRefresh = typeof options === "boolean" ? options : Boolean(options?.forceRefresh);
    const versionTag = typeof options === "object" ? options?.versionTag : undefined;
    const cacheKey = versionTag ? `${key}_${versionTag.toUpperCase()}` : key;

    const cached = this._cachedAttachments.get(cacheKey);
    if (!forceRefresh && cached && now - cached.timestamp < CACHE_TTL_MS) {
      return cached.data.map((a) => ({ ...a }));
    }

    const inFlight = this._inFlightAttachments.get(cacheKey);
    if (!forceRefresh && inFlight) {
      const res = await inFlight;
      return res.map((a) => ({ ...a }));
    }

    const fetchPromise = (async () => {
      const candidateLists = [SP_LISTS.CER_ATTACHMENTS];
      let lastErr: any = null;

      for (const libName of candidateLists) {
        try {
          let items: Record<string, any>[] = [];
          // Tier 1: Query by cerPrId or filename prefix with File, uploadedBy, and version
          try {
            items = await this._sp.getListItems<Record<string, any>>(libName, {
              filter: `cerPrId eq '${cerprno}' or startswith(FileLeafRef, '${cerprno}')`,
              select: "Id,Title,FileLeafRef,FileRef,cerPrId,category,uploadDate,Created,version,Version,File/ServerRelativeUrl,File/Length,uploadedBy/Id,uploadedBy/Title,uploadedBy/EMail",
              expand: "File,uploadedBy",
              top: 4800,
            });
          } catch (t1Err) {
            // Tier 2: Query by cerPrId with only File expanded
            try {
              items = await this._sp.getListItems<Record<string, any>>(libName, {
                filter: `cerPrId eq '${cerprno}'`,
                select: "Id,Title,FileLeafRef,FileRef,cerPrId,category,uploadDate,Created,version,Version,File/ServerRelativeUrl,File/Length",
                expand: "File",
                top: 4800,
              });
            } catch (t2Err) {
              // Tier 3: Query without filter if column isn't indexed, filter in memory
              try {
                items = await this._sp.getListItems<Record<string, any>>(libName, {
                  select: "Id,Title,FileLeafRef,FileRef,cerPrId,category,uploadDate,version,Version,Created,File/ServerRelativeUrl,File/Length",
                  expand: "File",
                  top: 4800,
                });
                items = items.filter((it) => {
                  const leaf = String(it.FileLeafRef || "");
                  const cNo = String(it.cerPrId || it.cerPrNo || it.cerprno || "");
                  return cNo === cerprno || leaf.startsWith(cerprno) || leaf.indexOf(cerprno) !== -1;
                });
              } catch (t3Err) {
                // Tier 4: Minimal query fallback
                items = await this._sp.getListItems<Record<string, any>>(libName, {
                  top: 4800,
                });
                items = items.filter((it) => {
                  const leaf = String(it.FileLeafRef || "");
                  const cNo = String(it.cerPrId || it.cerPrNo || it.cerprno || "");
                  return cNo === cerprno || leaf.startsWith(cerprno) || leaf.indexOf(cerprno) !== -1;
                });
              }
            }
          }

          // Auto-heal missing metadata on orphan items uploaded for this CER
          for (const rawItem of items) {
            if (rawItem.Id && (!rawItem.cerPrId || !rawItem.uploadDate)) {
              void (async () => {
                try {
                  const healPayload: Record<string, any> = {
                    cerPrId: cerprno,
                    category: "Technical",
                    uploadDate: rawItem.uploadDate || rawItem.Created || new Date().toISOString(),
                  };
                  if (this._context?.pageContext?.legacyPageContext?.userId) {
                    healPayload.uploadedById = Number(this._context.pageContext.legacyPageContext.userId);
                  }
                  await this._executeWithFieldFallback(
                    (p) => this._sp.updateListItem(libName, rawItem.Id, p),
                    healPayload
                  );
                } catch { /* silent heal */ }
              })();
            }
          }

          const mapped: ICERAttachment[] = items.map((item) => {
            const uploaderPerson = PersonFieldService.extractPersonField(item, "uploadedBy") || PersonFieldService.extractPersonField(item, "Author");
            const uploaderName = uploaderPerson?.name || item.uploaded_by || (typeof item.uploadedBy === "string" ? item.uploadedBy : "") || "User";
            const uploadDate = item.uploadDate || item.Created || new Date().toISOString();
            const fileSize = Number(item.File?.Length || item.file_size || 0);
            const serverRelUrl = item.File?.ServerRelativeUrl || item.FileRef || "";
            const rawLeaf = String(item.FileLeafRef || item.File?.Name || "document");
            const displayName = String(item.Title || "").trim() || rawLeaf.replace(/^CER-\d{4}-\d{4}_(?:\d+_)?(?:[a-z0-9]+_)?/i, "");
            const itemVer = String(item.version || item.Version || "").trim();

            return {
              id: String(item.Id || item.id),
              cerprno: item.cerPrId || item.cerPrNo || item.cerprno || cerprno,
              name: displayName,
              size: fileSize,
              type: item.file_type || (rawLeaf.endsWith(".pdf") ? "application/pdf" : "application/octet-stream"),
              data_url: serverRelUrl,
              server_relative_url: serverRelUrl,
              sp_file_id: String(item.Id || item.id),
              uploaded_by: uploaderName,
              uploaded_date: uploadDate,
              version: itemVer,
              version_tag: itemVer,
            };
          });

          // Filter by versionTag
          let result: ICERAttachment[] = [];
          if (versionTag) {
            const targetTag = versionTag.toUpperCase();

            const matchesVersionTag = (verStr: string, tag: string): boolean => {
              if (!verStr || !tag) return false;
              const tokens = verStr.toUpperCase().split(/[,;\s]+/).map((t) => t.trim()).filter(Boolean);
              return tokens.indexOf(tag.toUpperCase()) !== -1;
            };

            // 1. Authoritative Manifest Resolution
            const snapshotProposal = (typeof options === "object" && options?.proposal) || null;
            let snapshotCandidate = snapshotProposal;

            if (!snapshotCandidate) {
              try {
                const historySnapshots = await this.getProposalHistory(cerprno);
                snapshotCandidate = historySnapshots.find(
                  (h) => String((h as any).version || "").toUpperCase() === targetTag
                ) || null;
              } catch {
                snapshotCandidate = null;
              }
            }

            if (snapshotCandidate) {
              const manifest = this._extractAttachmentManifest(snapshotCandidate);
              if (manifest !== null && manifest.length > 0) {
                const snapshotCreatedTime = (snapshotCandidate as any)?.created_at
                  ? new Date((snapshotCandidate as any).created_at).getTime()
                  : snapshotCandidate?.created_date
                  ? new Date(snapshotCandidate.created_date).getTime()
                  : 0;

                // Authoritative historical manifest: return exact files associated with this historical version
                result = manifest.map((m) => {
                  const physical = mapped.find(
                    (p) =>
                      (m.id && String(p.id) === String(m.id)) ||
                      (m.name && p.name.toLowerCase() === m.name.toLowerCase()) ||
                      (m.server_relative_url && (p.server_relative_url || "").toLowerCase() === m.server_relative_url.toLowerCase())
                  );
                  return {
                    id: String(m.id || physical?.id || ""),
                    cerprno: cerprno,
                    name: m.name,
                    size: m.size || (physical ? physical.size : 0),
                    type: m.type || (physical ? physical.type : "application/octet-stream"),
                    data_url: physical?.data_url || m.data_url || m.server_relative_url,
                    server_relative_url: physical?.server_relative_url || m.server_relative_url || m.data_url,
                    uploaded_by: m.uploaded_by || physical?.uploaded_by || "User",
                    uploaded_date: m.uploaded_date || physical?.uploaded_date || "",
                    version: targetTag,
                    version_tag: targetTag,
                  };
                });
                this._cachedAttachments.set(cacheKey, { data: result, timestamp: Date.now() });
                return result;
              }
            }

            // Fallback for legacy snapshots lacking an authoritative manifest
            const explicitMatches = mapped.filter((a) => matchesVersionTag(a.version || "", targetTag));

            const carryOverMatches = mapped.filter((a) => {
              const fileVer = (a.version || "").trim();
              if (fileVer && !matchesVersionTag(fileVer, targetTag)) return false;
              if (!fileVer) {
                return targetTag === "V2" || explicitMatches.length === 0;
              }
              return false;
            });

            const seenIds = new Set<string>();
            result = [];
            for (const att of [...explicitMatches, ...carryOverMatches]) {
              const k = att.id || att.name;
              if (!seenIds.has(k)) {
                seenIds.add(k);
                result.push({
                  ...att,
                  version: att.version || targetTag,
                  version_tag: att.version_tag || att.version || targetTag,
                });
              }
            }
          } else {
            // Active proposal: resolve documents belonging strictly to current active submission
            let activeProp: ICERProposal | null = null;
            try {
              activeProp = (typeof options === "object" && options?.proposal) ? options.proposal : await this.getProposalByNumber(cerprno);
            } catch {
              activeProp = null;
            }

            const activeManifest = activeProp ? this._extractAttachmentManifest(activeProp) : null;
            if (activeManifest !== null && Array.isArray(activeManifest)) {
              const seenIds = new Set<string>();
              const seenNames = new Set<string>();
              const seenUrls = new Set<string>();
              result = [];

              for (const m of activeManifest) {
                const physical = mapped.find((p) =>
                  (m.id && String(p.id) === String(m.id)) ||
                  (m.name && p.name.toLowerCase() === m.name.toLowerCase()) ||
                  (m.server_relative_url && (p.server_relative_url || "").toLowerCase() === m.server_relative_url.toLowerCase())
                );
                const idKey = String(m.id || physical?.id || "").toLowerCase();
                const nameKey = String(m.name || physical?.name || "").toLowerCase();
                const urlKey = String(m.server_relative_url || physical?.server_relative_url || "").toLowerCase();

                if (idKey) seenIds.add(idKey);
                if (physical?.id) seenIds.add(String(physical.id).toLowerCase());
                if (nameKey) seenNames.add(nameKey);
                if (physical?.name) seenNames.add(String(physical.name).toLowerCase());
                if (urlKey) seenUrls.add(urlKey);
                if (physical?.server_relative_url) seenUrls.add(String(physical.server_relative_url).toLowerCase());

                result.push({
                  id: String(physical?.id || m.id || ""),
                  cerprno: cerprno,
                  name: m.name || physical?.name || "document",
                  size: m.size || physical?.size || 0,
                  type: m.type || physical?.type || "application/octet-stream",
                  data_url: physical?.data_url || m.data_url || m.server_relative_url,
                  server_relative_url: physical?.server_relative_url || m.server_relative_url || m.data_url,
                  uploaded_by: m.uploaded_by || physical?.uploaded_by || "User",
                  uploaded_date: m.uploaded_date || physical?.uploaded_date || "",
                  version: physical?.version || m.version_tag || "",
                  version_tag: physical?.version || m.version_tag || "",
                });
              }

              // Also include any newly uploaded unversioned files that are NOT yet in manifest
              for (const physical of mapped) {
                const isUnversioned = !physical.version || physical.version.trim() === "";
                if (isUnversioned) {
                  const idLower = String(physical.id || "").toLowerCase();
                  const nameLower = String(physical.name || "").toLowerCase();
                  const urlLower = String(physical.server_relative_url || "").toLowerCase();
                  const alreadySeen =
                    (idLower && seenIds.has(idLower)) ||
                    (nameLower && seenNames.has(nameLower)) ||
                    (urlLower && seenUrls.has(urlLower));

                  if (!alreadySeen) {
                    if (idLower) seenIds.add(idLower);
                    if (nameLower) seenNames.add(nameLower);
                    result.push(physical);
                  }
                }
              }
            } else {
              // Fallback for active proposals lacking an embedded active manifest:
              // Check if proposal has historical revisions or snapshots in CERProposalsHistory
              let historySnapshots: ICERProposal[] = [];
              try {
                historySnapshots = await this.getProposalHistory(cerprno);
              } catch {
                historySnapshots = [];
              }

              const hasHistory = historySnapshots.length > 0 || (Number(activeProp?.revision_count) || 0) > 0;
              const seenKeys = new Set<string>();
              result = [];

              if (hasHistory) {
                // If this is a revised / post-approval proposal and unversioned files exist,
                // the unversioned files are the active cycle's files.
                // Do NOT leak historical version-tagged files into the active view!
                const unversionedFiles = mapped.filter((a) => !a.version || a.version.trim() === "");
                if (unversionedFiles.length > 0) {
                  for (const att of unversionedFiles) {
                    const k = att.id || att.name;
                    if (!seenKeys.has(k)) {
                      seenKeys.add(k);
                      result.push(att);
                    }
                  }
                } else {
                  // No unversioned files found, return mapped files
                  for (const att of mapped) {
                    const k = att.id || att.name;
                    if (!seenKeys.has(k)) {
                      seenKeys.add(k);
                      result.push(att);
                    }
                  }
                }
              } else {
                // Initial proposal (V1): all uploaded files belong to this proposal
                for (const att of mapped) {
                  const k = att.id || att.name;
                  if (!seenKeys.has(k)) {
                    seenKeys.add(k);
                    result.push(att);
                  }
                }
              }
            }
          }

          this._cachedAttachments.set(cacheKey, { data: result, timestamp: Date.now() });
          return result;
        } catch (e) {
          lastErr = e;
        }
      }

      if (lastErr && (String(lastErr?.message || lastErr).indexOf("404") !== -1 || String(lastErr?.message || lastErr).indexOf("does not exist") !== -1 || String(lastErr?.message || lastErr).indexOf("List not found") !== -1)) {
        console.warn(`[SharePointCERDataService] CERAttachments library not found on site for CER '${cerprno}', defaulting to empty list:`, lastErr);
        return [];
      }

      console.error("[SharePointCERDataService] Error querying CERAttachments from SharePoint:", lastErr);
      throw new Error(`Unable to load attachments for CER '${cerprno}' from SharePoint: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
    })();

    this._inFlightAttachments.set(cacheKey, fetchPromise);
    try {
      const res = await fetchPromise;
      return res.map((a) => ({ ...a }));
    } finally {
      this._inFlightAttachments.delete(cacheKey);
    }
  }

  /**
   * What: Uploads a new file attachment into the `CERAttachments` SharePoint Document Library and tags CER metadata fields.
   * Why: Stores uploaded documents securely in SharePoint rather than inline base64 strings while preserving version associations.
   * When: Invoked during `CreateCERView` and `ChangeCERView` file upload persistence.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async addAttachment(
    attachment: ICERAttachment,
    options?: { versionTag?: string; proposalNo?: string; overwrite?: boolean }
  ): Promise<ICERAttachment> {
    const rawName = (attachment.name || "document").trim();
    // Normalize and sanitize file name: strip any legacy prefixes and unsafe path characters
    const cleanOriginalName = sanitizeAttachmentFileName(
      rawName.replace(/^CER-\d{4}-\d{4}_(?:\d+_)?(?:[a-z0-9]+_)?/i, "")
    );

    const existing = await this.getAttachments(attachment.cerprno);
    const existingSize = existing.reduce((sum, a) => sum + (a.size || 0), 0);

    const validation = validateAttachment(
      attachment,
      existingSize,
      existing.map((a) => (a.name || "").replace(/^CER-\d{4}-\d{4}_(?:\d+_)?(?:[a-z0-9]+_)?/i, ""))
    );
    if (!validation.isValid) {
      throw new Error(`[SharePoint Attachment Policy Violation] ${validation.error}`);
    }

    let uploadedById: number | undefined;

    // 1. Context legacyPageContext userId (instant, synchronous, 100% reliable for current logged-in user)
    if (this._context?.pageContext?.legacyPageContext?.userId) {
      uploadedById = Number(this._context.pageContext.legacyPageContext.userId);
    }

    // 2. Context user email / loginName
    if (!uploadedById) {
      const emailCand = this._context?.pageContext?.user?.email || this._context?.pageContext?.user?.loginName;
      if (emailCand) {
        try {
          const ensured = await PersonFieldService.resolveUser(this._spHttpClient, this._siteUrl, emailCand);
          if (ensured && ensured.Id > 0) {
            uploadedById = ensured.Id;
          }
        } catch { /* continue */ }
      }
    }

    // 3. Attachment uploaded_by (clean any parenthetical company names like '(Microlink)')
    if (!uploadedById && attachment.uploaded_by) {
      try {
        const cleanName = attachment.uploaded_by.replace(/\s*\(.*?\)\s*/g, "").trim();
        const candidates = [attachment.uploaded_by, cleanName];
        for (const cand of candidates) {
          try {
            const ensured = await PersonFieldService.resolveUser(this._spHttpClient, this._siteUrl, cand);
            if (ensured && ensured.Id > 0) {
              uploadedById = ensured.Id;
              break;
            }
          } catch { /* continue */ }
        }
      } catch (ensureErr) {
        console.warn("[SharePointCERDataService] ensureUser resolution warning for uploadedBy:", ensureErr);
      }
    }

    // 4. Site users query fallback
    if (!uploadedById) {
      try {
        const siteUsers = await this._sp.getSiteUsers<{ Id: number; Title?: string; Email?: string }>();
        const targetName = (attachment.uploaded_by || "").replace(/\s*\(.*?\)\s*/g, "").trim().toLowerCase();
        const found = siteUsers.find((u) => {
          const uTitle = (u.Title || "").replace(/\s*\(.*?\)\s*/g, "").trim().toLowerCase();
          const uEmail = (u.Email || "").trim().toLowerCase();
          return (targetName && uTitle === targetName) || (uEmail && targetName.includes(uEmail));
        });
        if (found && found.Id) {
          uploadedById = found.Id;
        }
      } catch { /* continue */ }
    }

    const attFields = await this.getAttachmentListFields();
    const findAttField = (pred: (f: any) => boolean) => attFields.find(pred);

    const cerPrIdField = findAttField((f) => {
      const intName = (f.InternalName || "").toLowerCase();
      const title = (f.Title || "").toLowerCase();
      return intName === "cerprid" || title === "cerprid" || intName === "cerproposalid" || title === "cer proposal id";
    });

    const categoryField = findAttField((f) => {
      const intName = (f.InternalName || "").toLowerCase();
      const title = (f.Title || "").toLowerCase();
      return intName === "category" || title === "category";
    });

    const uploadDateField = findAttField((f) => {
      const intName = (f.InternalName || "").toLowerCase();
      const title = (f.Title || "").toLowerCase();
      return intName === "uploaddate" || title === "uploaddate" || intName === "upload_date" || title === "upload date";
    });

    const uploadedByField = findAttField((f) => {
      const intName = (f.InternalName || "").toLowerCase();
      const title = (f.Title || "").toLowerCase();
      return intName === "uploadedby" || title === "uploadedby" || intName === "uploaded_by" || title === "uploaded by";
    });

    const versionField = findAttField((f) => {
      const intName = (f.InternalName || "").toLowerCase();
      const title = (f.Title || "").toLowerCase();
      return intName === "version" || title === "version" || intName.startsWith("version");
    });

    const modernMetadata: Record<string, any> = {
      Title: cleanOriginalName,
    };

    if (cerPrIdField) {
      modernMetadata[cerPrIdField.InternalName] = attachment.cerprno;
    } else {
      modernMetadata.cerPrId = attachment.cerprno;
    }

    if (categoryField) {
      modernMetadata[categoryField.InternalName] = "Technical";
    } else {
      modernMetadata.category = "Technical";
    }

    const isoDate = new Date().toISOString();
    if (uploadDateField) {
      modernMetadata[uploadDateField.InternalName] = isoDate;
    } else {
      modernMetadata.uploadDate = isoDate;
    }

    if (uploadedByField) {
      const fType = (uploadedByField.TypeAsString || "").toLowerCase();
      if (fType.indexOf("user") !== -1 || fType.indexOf("person") !== -1) {
        if (uploadedById && uploadedById > 0) {
          modernMetadata[`${uploadedByField.InternalName}Id`] = uploadedById;
        }
      } else {
        modernMetadata[uploadedByField.InternalName] = attachment.uploaded_by || "User";
      }
    } else if (uploadedById && uploadedById > 0) {
      modernMetadata.uploadedById = uploadedById;
    }

    if (versionField && options?.versionTag) {
      modernMetadata[versionField.InternalName] = options.versionTag;
    } else if (versionField && !options?.versionTag) {
      modernMetadata[versionField.InternalName] = "";
    }

    const candidateLibraries = [SP_LISTS.CER_ATTACHMENTS];
    let uploaded = false;
    let lastErr: any = null;
    let uploadResult: { itemId: number; serverRelativeUrl: string } | null = null;

    if (attachment.data_url && attachment.data_url.indexOf("data:") === 0) {
      const buffer = this._base64ToArrayBuffer(attachment.data_url);
      const magicCheck = verifyFileMagicBytes(new Uint8Array(buffer), cleanOriginalName);
      if (!magicCheck.isValid) {
        throw new Error(`[SharePoint Attachment Policy Violation] ${magicCheck.error}`);
      }
      const versionPrefix = options?.versionTag ? `${options.versionTag}_` : "";
      const fileName = `${attachment.cerprno}_${versionPrefix}${cleanOriginalName}`;

      for (const libName of candidateLibraries) {
        try {
          uploadResult = await this._sp.uploadFileToLibrary(libName, fileName, buffer, modernMetadata);
          if (uploadResult && uploadResult.itemId > 0) {
            try {
              await this._executeWithFieldFallback(
                (payload) => this._sp.updateListItem(libName, uploadResult!.itemId, payload),
                modernMetadata
              );
            } catch (metaUpdateErr) {
              console.warn("[SharePointCERDataService] Additional metadata update note:", metaUpdateErr);
            }
          }
          uploaded = true;
          break;
        } catch (err: any) {
          lastErr = err;
        }
      }

      if (!uploaded) {
        console.error("[SharePointCERDataService] Failed to upload attachment to CERAttachments library:", lastErr);
        throw new Error(
          `Unable to save attachment '${attachment.name}' to SharePoint CERAttachments library: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
        );
      }
      this._cachedAttachments.clear();

      const uploadedUrl = uploadResult?.serverRelativeUrl || `/sites/CERManagementSystemUAT/CERAttachments/${fileName}`;
      const uploadedId = uploadResult?.itemId && uploadResult.itemId > 0 ? String(uploadResult.itemId) : String(Date.now());

      return {
        id: uploadedId,
        cerprno: attachment.cerprno,
        name: cleanOriginalName,
        size: buffer.byteLength,
        type: attachment.type || "application/octet-stream",
        data_url: uploadedUrl,
        server_relative_url: uploadedUrl,
        uploaded_by: attachment.uploaded_by || "User",
        uploaded_date: modernMetadata.uploadDate,
      };
    }

    return attachment;
  }

  /**
   * What: Recycles/deletes a specific attachment from the `CERAttachments` Document Library and updates active version manifests.
   * Why: Allows owners to clean up superseded documents during Draft edits or Approved CER revisions without losing prior archived versions.
   * When: Triggered when saving edits with removed attachments on `ChangeCERView`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async deleteAttachment(
    id: string,
    options?: { cerprno?: string; force?: boolean; serverRelativeUrl?: string; archiveOnDelete?: boolean }
  ): Promise<void> {
    const cerprno = typeof options === "string" ? options : options?.cerprno;
    const shouldArchive = Boolean(options?.archiveOnDelete);
    if (!options?.force && cerprno) {
      // 1. Check if parent proposal is currently Approved
      try {
        const activeProp = await this.getProposalByNumber(cerprno);
        if (activeProp && activeProp.status === "Approved") {
          throw new Error(
            `[Protected Historical File] Deletion blocked: File belongs to an Approved proposal and cannot be deleted.`
          );
        }
      } catch (err: any) {
        if (err.message && err.message.includes("[Protected Historical File]")) {
          throw err;
        }
      }

      // 2. Check if this file has an archived version tag in CERAttachments
      try {
        const numId = parseInt(id, 10);
        if (!isNaN(numId) && numId > 0) {
          const targetItems = await this._sp.getListItems<any>(SP_LISTS.CER_ATTACHMENTS, {
            filter: `Id eq ${numId}`,
            select: "Id,Title,FileLeafRef,FileRef,cerPrId,version,Version,uploadDate,Created",
            top: 1,
          });
          const targetItem = targetItems && targetItems.length > 0 ? targetItems[0] : null;
          const fileVer = String(targetItem?.version || targetItem?.Version || "").trim();
          if (fileVer) {
            if (shouldArchive) {
              console.log(`[SharePointCERDataService] File ID ${id} is already archived with version '${fileVer}'. Physical deletion safely bypassed.`);
              return;
            }
            throw new Error(
              `[Protected Historical File] Deletion blocked: File (ID: ${id}) belongs to archived historical version '${fileVer}' and cannot be deleted.`
            );
          }

          // 3. Exhaustive check across every historical snapshot manifest in CERProposalsHistory
          let historySnapshots: ICERProposal[] = [];
          try {
            historySnapshots = await this.getProposalHistory(cerprno);
          } catch (histErr) {
            // Fail closed: If historical manifests cannot be reliably fetched, block deletion!
            throw new Error(
              `[Protected Historical File] Deletion blocked: Unable to verify historical proposal manifests for '${cerprno}'. Deletion denied to protect historical audit integrity.`
            );
          }

          if (historySnapshots && historySnapshots.length > 0) {
            const maxHistNum = Math.max(...historySnapshots.map((h) => {
              const vStr = String((h as any).version || (h as any).Version || "").trim().toUpperCase();
              const num = parseInt(vStr.replace(/\D/g, ""), 10);
              return isNaN(num) ? 1 : num;
            }), 1);
            const latestArchivedTag = `V${maxHistNum}`;

            const targetLeaf = String((targetItem as any)?.FileLeafRef || (targetItem as any)?.Title || "").toLowerCase();
            const targetUrl = String((targetItem as any)?.FileRef || (targetItem as any)?.ServerRelativeUrl || "").toLowerCase();

            let matchedHistoryTag: string | null = null;
            for (const snap of historySnapshots) {
              const snapVer = String((snap as any).version || (snap as any).Version || latestArchivedTag).trim().toUpperCase();
              const manifestStr = (snap as any).attachments_manifest || (snap as any).attachmentsManifest || "";
              if (manifestStr) {
                try {
                  const entries: ICERAttachmentManifestEntry[] = JSON.parse(manifestStr);
                  for (const entry of entries) {
                    const entryId = String(entry.id || "").trim();
                    const entryUrl = (entry.server_relative_url || entry.data_url || "").toLowerCase();
                    const entryName = (entry.name || "").toLowerCase();
                    const matchesId = Boolean(entryId && entryId === String(id));
                    const matchesUrl = Boolean(targetUrl && (entryUrl === targetUrl || entryUrl.endsWith(targetUrl) || targetUrl.endsWith(entryUrl)));
                    const matchesName = Boolean(targetLeaf && (targetLeaf === entryName || targetLeaf.endsWith(`_${entryName}`)));

                    if (matchesId || matchesUrl || matchesName) {
                      matchedHistoryTag = snapVer;
                      break;
                    }
                  }
                } catch (jsonErr: any) {
                  // ignore
                }
              }
              if (matchedHistoryTag) break;
            }

            if (matchedHistoryTag) {
              const effectiveTag = matchedHistoryTag;
              if (shouldArchive) {
                try {
                  const attFields = await this.getAttachmentListFields();
                  const vCol = attFields.find((f) => {
                    const intName = (f.InternalName || "").toLowerCase();
                    const title = (f.Title || "").toLowerCase();
                    return intName === "version" || title === "version" || intName.startsWith("version");
                  });
                  const vColName = vCol ? vCol.InternalName : "version";
                  await this._executeWithFieldFallback(
                    (p) => this._sp.updateListItem(SP_LISTS.CER_ATTACHMENTS, numId, p),
                    { [vColName]: effectiveTag }
                  );
                  console.log(`[SharePointCERDataService] Preserved historical file ID ${id} for version ${effectiveTag}. Stamped version and bypassed physical deletion.`);
                  this._cachedAttachments.clear();
                  return;
                } catch (archiveErr) {
                  console.warn("[SharePointCERDataService] Warning stamping historical version tag on attachment:", archiveErr);
                  return;
                }
              } else {
                throw new Error(
                  `[Protected Historical File] Deletion blocked: File (ID: ${id}) belongs to historical version '${effectiveTag}' and cannot be deleted.`
                );
              }
            }
          }
        }
      } catch (err: any) {
        if (err.message && err.message.includes("[Protected Historical File]")) {
          throw err;
        }
      }
    }

    const candidateLibraries = [SP_LISTS.CER_ATTACHMENTS];
    let deleted = false;
    let lastErr: any = null;

    for (const libName of candidateLibraries) {
      try {
        if (/^\d+$/.test(id)) {
          await this._sp.deleteListItem(libName, id);
          deleted = true;
          this._cachedAttachments.clear();
          break;
        }
      } catch (err) {
        lastErr = err;
      }
    }

    if (!deleted && lastErr) {
      console.error("[SharePointCERDataService] Error deleting attachment from SharePoint:", lastErr);
      throw new Error(
        `Unable to delete attachment with ID '${id}' from SharePoint CERAttachments library: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
      );
    }
  }

  private _extractAttachmentManifest(itemOrProposal: any): ICERAttachmentManifestEntry[] | null {
    if (!itemOrProposal) return null;
    const direct = itemOrProposal.attachments_manifest || itemOrProposal.attachmentsManifest || itemOrProposal.attachmentJson;
    if (typeof direct === "string" && direct.trim().startsWith("[")) {
      try {
        const parsed = JSON.parse(direct.trim());
        if (Array.isArray(parsed)) return parsed;
      } catch { /* continue */ }
    } else if (Array.isArray(direct)) {
      return direct;
    }

    const remarksText = String(itemOrProposal.remarks || itemOrProposal.Remarks || itemOrProposal.GeneralRemarks || itemOrProposal.generalRemarks || itemOrProposal.comments || "");

    // 1. Check active attachments tag: [CER_ATTACHMENTS_ACTIVE_START]...[CER_ATTACHMENTS_ACTIVE_END]
    const activeTagMatch = remarksText.match(/\[CER_ATTACHMENTS_ACTIVE_START\]([\s\S]*?)\[CER_ATTACHMENTS_ACTIVE_END\]/i);
    if (activeTagMatch && activeTagMatch[1]) {
      try {
        const parsed = JSON.parse(activeTagMatch[1].trim());
        if (Array.isArray(parsed)) return parsed;
      } catch { /* continue */ }
    }

    // 2. New safe tag format: [CER_ATTACHMENTS_MANIFEST_START]...[CER_ATTACHMENTS_MANIFEST_END]
    const newTagMatch = remarksText.match(/\[CER_ATTACHMENTS_MANIFEST_START\]([\s\S]*?)\[CER_ATTACHMENTS_MANIFEST_END\]/i);
    if (newTagMatch && newTagMatch[1]) {
      try {
        const parsed = JSON.parse(newTagMatch[1].trim());
        if (Array.isArray(parsed)) return parsed;
      } catch { /* continue */ }
    }

    // 2. Legacy nested bracket format: [CER_ATTACHMENTS_MANIFEST:[...]]
    const nestedBracketMatch = remarksText.match(/\[CER_ATTACHMENTS_MANIFEST:(\[[\s\S]*?\])\]/i);
    if (nestedBracketMatch && nestedBracketMatch[1]) {
      try {
        const parsed = JSON.parse(nestedBracketMatch[1].trim());
        if (Array.isArray(parsed)) return parsed;
      } catch { /* continue */ }
    }

    // 3. Fallback repair for any bracket truncated candidates
    const fallbackMatch = remarksText.match(/\[CER_ATTACHMENTS_MANIFEST:([\s\S]*?)\]/i);
    if (fallbackMatch && fallbackMatch[1]) {
      try {
        let candidate = fallbackMatch[1].trim();
        if (candidate.startsWith("[") && !candidate.endsWith("]")) {
          candidate = candidate + "]";
        }
        const parsed = JSON.parse(candidate);
        if (Array.isArray(parsed)) return parsed;
      } catch { /* continue */ }
    }

    // 4. Legacy HTML comment format: <!-- CER_ATTACHMENTS_MANIFEST:... -->
    const htmlMatch = remarksText.match(/<!--\s*CER_ATTACHMENTS_MANIFEST:([\s\S]*?)-->/i);
    if (htmlMatch && htmlMatch[1]) {
      try {
        const parsed = JSON.parse(htmlMatch[1].trim());
        if (Array.isArray(parsed)) return parsed;
      } catch { /* continue */ }
    }

    return null;
  }

  public async getNotificationLogs(_cerprno?: string, _forceRefresh: boolean = false): Promise<INotificationLog[]> {
    return [];
  }

  // Helper / Conversion Methods
  // ---------------------------------------------------------------------------

  private _base64ToArrayBuffer(base64: string): ArrayBuffer {
    const raw = base64.indexOf(",") > -1 ? base64.split(",")[1] : base64;
    const binaryString =
      typeof window !== "undefined" && typeof window.atob === "function"
        ? window.atob(raw)
        : (typeof atob === "function" ? atob(raw) : "");
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i++) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    return bytes.buffer;
  }

  private _mapSharePointItemToProposal(item: any): ICERProposal {
    const ownerPerson = PersonFieldService.extractPersonField(item, "cerOwner") || PersonFieldService.extractPersonField(item, "owname");
    const authorPerson = PersonFieldService.extractPersonField(item, "Author") ||
                         PersonFieldService.extractPersonField(item, "initiator") ||
                         PersonFieldService.extractPersonField(item, "cerInitiator") ||
                         PersonFieldService.extractPersonField(item, "Created_x0020_By");
    const pendingPersons = PersonFieldService.extractMultiPersonField(item, "pendingWithEmail");
    const multiPendingEmails = pendingPersons.map((p) => p.email).filter(Boolean);
    const multiPendingNames = pendingPersons.map((p) => p.name).filter(Boolean);
    const pendingPerson = pendingPersons.length > 0 ? pendingPersons[0] : (
      PersonFieldService.extractPersonField(item, "pendingWith") ||
      PersonFieldService.extractPersonField(item, "pendingWithUser") ||
      PersonFieldService.extractPersonField(item, "pendingApprover")
    );
    const authorName = authorPerson?.name || item.Author?.Title || item.Author?.title || (typeof item.created_by === "string" ? item.created_by : "") || (typeof item.createdBy === "string" ? item.createdBy : "") || "System";
    const cerId = String(item.cerPrId || item.cerPrNo || item.cerprno || item.Title || "");
    const propNo = String(item.proposalNo || item.proposal_no || item.cerPrId || item.cerPrNo || item.cerprno || item.Title || "");
    const engineerCost = Number(item.engineeringCost ?? item.engineer ?? 0);
    const surfaceCost = Number(item.surfaceFacilitiesCost ?? item.s_fac ?? 0);
    const comisCost = Number(item.commissioningCost ?? item.comis ?? 0);
    const wellsCost = Number(item.wellsCost ?? item.wells ?? item.WellsCost ?? item.preoperativeCost ?? item.preop ?? 0);
    const preopCost = wellsCost;
    let otherCost = Number(item.otherCosts ?? item.others ?? 0);
    const totalCost = Number(item.total || 0);
    const proposalAmount = Number(item.amount || 0);

    // Guard against rogue SharePoint column default (where otherCosts defaults to 1 on unpopulated Section D)
    if (
      otherCost === 1 &&
      engineerCost === 0 &&
      surfaceCost === 0 &&
      comisCost === 0 &&
      wellsCost === 0 &&
      (totalCost === 0 || Math.abs(totalCost - proposalAmount) > 0.01)
    ) {
      otherCost = 0;
    }

    const rawRemarks = String(item.remarks || item.Remarks || item.GeneralRemarks || item.generalRemarks || item.comments || "");
    const manifestFromRaw = this._extractAttachmentManifest(item);
    const cleanRemarks = stripAttachmentsManifest(rawRemarks);

    // Initiator resolution:
    // 1. Check for metadata tag in remarks: [CER_INITIATED_BY: Name]
    const initiatorTagMatch = rawRemarks.match(/\[CER_INITIATED_BY:([\s\S]*?)\]/i);
    const taggedInitiator = initiatorTagMatch && initiatorTagMatch[1] ? initiatorTagMatch[1].trim() : "";

    // 2. Check for explicit initiator column if present
    const explicitInitiator =
      PersonFieldService.extractPersonField(item, "initiator")?.name ||
      PersonFieldService.extractPersonField(item, "cerInitiator")?.name ||
      (typeof item.initiator === "string" ? item.initiator : "") ||
      (typeof item.cerInitiator === "string" ? item.cerInitiator : "") ||
      (typeof item.initiatedBy === "string" ? item.initiatedBy : "");

    // 3. Retroactive resubmission detection for existing SharePoint records:
    // When a proposal is in active approval ("In Approval") at Level 1 and was modified by an Editor different from Author,
    // that Editor is the user who triggered/re-submitted the active approval workflow.
    const rawStatus = (item.status === "Approval" ? "In Approval" : item.status) || "In Approval";
    const currentLvl = Number(item.currentLevel ?? item.current_level ?? 1);
    const editorTitle = item.Editor?.Title || "";
    const isResubmittedAtL1 =
      rawStatus === "In Approval" &&
      currentLvl === 1 &&
      editorTitle &&
      editorTitle !== "System" &&
      editorTitle !== (item.Author?.Title || "");

    const effectiveInitiator =
      taggedInitiator ||
      explicitInitiator ||
      (isResubmittedAtL1 ? editorTitle : "") ||
      authorName;

    return {
      id: String(item.Id || item.id),
      cer_proposal_id: cerId,
      cerPrId: cerId,
      proposal_no: propNo,
      cerprno: cerId,
      pr_name: item.prName || item.pr_name || "",
      owname: ownerPerson?.name || (typeof item.cerOwner === "string" ? item.cerOwner : "") || (typeof item.owname === "string" ? item.owname : "") || item.ownname || (item.Author?.Title ? item.Author.Title : ""),
      owner_email: ownerPerson?.email || item.owner_email || (item.Author?.EMail ? item.Author.EMail : ""),
      sbu: item.sbu || "RJ North",
      status: (() => {
        const raw = (item.status === "Approval" ? "In Approval" : item.status) || "In Approval";
        return (raw === "Revised" || raw === "Sent Back") ? "Send Back" : raw;
      })(),
      object: item.object || "",
      amount: proposalAmount,
      currency: item.currency || "USD",
      cat: item.category || item.cat || "Vital",
      payable: item.payable || "Payback",
      period: item.period || "",
      payback_quarters: item.paybackQuarters !== undefined && item.paybackQuarters !== null && Number(item.paybackQuarters) > 0
        ? Number(item.paybackQuarters)
        : (item.payback_quarters !== undefined && item.payback_quarters !== null && Number(item.payback_quarters) > 0
            ? Number(item.payback_quarters)
            : 0),
      ben_npv: Number(item.benefitNpv ?? item.ben_npv ?? 0),
      ben_irr: Number(item.benefitIrr ?? item.ben_irr ?? 0),
      cost_assumptions: item.costAssumptions || item.cost_assumptions || "",
      st_date: (item.startDate || item.st_date) ? String(item.startDate || item.st_date).split("T")[0] : "",
      com_date: (item.completionDate || item.com_date) ? String(item.completionDate || item.com_date).split("T")[0] : "",
      duration_months: Number(item.durationMonths ?? item.duration_months ?? 0),
      cbudget: item.currentBudgeted || item.cbudget || "Yes",
      cb_amnt: Number(item.currentBudgetAmount ?? item.cb_amnt ?? 0),
      cb_currency: item.currentBudgetCurrency || item.cb_currency || "USD",
      reason: item.unbudgetedReason || item.reason || "",
      jv: item.jointVenture || item.jv || "No",
      jv_recoverable: item.jvRecoverable || item.jv_recoverable || "No",
      jv_cost: Number(item.jvCost ?? item.jv_cost ?? 0),
      jv_budget: item.jvBudgeted ?? item.jv_budget ?? "No",
      jv_amnt: Number(item.jvAmount ?? item.jv_amnt ?? 0),
      jv_reason: item.jvReason || item.jv_reason || "",
      ph_till_label: item.phTillLabel || item.ph_till_label || getCurrentFiscalYearPhasingLabels(item.Created ? new Date(item.Created) : (item.created_date ? new Date(item.created_date) : new Date())).ph_till_label,
      ph_fy_label: item.phFyLabel || item.ph_fy_label || getCurrentFiscalYearPhasingLabels(item.Created ? new Date(item.Created) : (item.created_date ? new Date(item.created_date) : new Date())).ph_fy_label,
      ph_beyond_label: item.phBeyondLabel || item.ph_beyond_label || getCurrentFiscalYearPhasingLabels(item.Created ? new Date(item.Created) : (item.created_date ? new Date(item.created_date) : new Date())).ph_beyond_label,
      prod_till: Number(item.prodTill ?? item.prod_till ?? 0),
      prod_fy: Number(item.prodFy ?? item.prod_fy ?? 0),
      prod_beyond: Number(item.prodBeyond ?? item.prod_beyond ?? 0),
      capex_till: Number(item.capexTill ?? item.capex_till ?? 0),
      capex_fy: Number(item.capexFy ?? item.capex_fy ?? 0),
      capex_beyond: Number(item.capexBeyond ?? item.capex_beyond ?? 0),
      opex_till: Number(item.opexTill ?? item.opex_till ?? 0),
      opex_fy: Number(item.opexFy ?? item.opex_fy ?? 0),
      opex_beyond: Number(item.opexBeyond ?? item.opex_beyond ?? 0),
      engineer: engineerCost,
      s_fac: surfaceCost,
      comis: comisCost,
      wells: wellsCost,
      wellsCost: wellsCost,
      preop: preopCost,
      others: otherCost,
      total: (otherCost === 0 && engineerCost === 0 && surfaceCost === 0 && comisCost === 0 && wellsCost === 0) ? 0 : totalCost,
      remarks: cleanRemarks,
      attachments_manifest: manifestFromRaw || item.attachments_manifest || item.attachmentsManifest || item.attachmentJson || undefined,
      remarks_jv: item.remarksJv || item.remarks_jv || "",
      current_level: Number(item.currentLevel ?? item.current_level ?? 1),
      pending_with_role: item.pendingWithRole || item.pending_with_role || "L1 - Technical Review",
      pending_with_email: (multiPendingEmails.length > 0 ? multiPendingEmails.join(";") : (pendingPerson?.email || (typeof item.pendingWithEmail === "string" ? item.pendingWithEmail : "") || (typeof item.pending_with_email === "string" ? item.pending_with_email : "") || (typeof item.pendingWith === "string" ? item.pendingWith : "") || "")),
      pending_with_name: (multiPendingNames.length > 0 ? multiPendingNames.join(", ") : (pendingPerson?.name || "")),
      request_date: (item.RequestDate || item.requestDate || item.request_date) ? String(item.RequestDate || item.requestDate || item.request_date).split("T")[0] : undefined,
      created_date: item.Created || new Date().toISOString(),
      created_by: effectiveInitiator,
      created_by_email: authorPerson?.email || item.Author?.EMail || undefined,
      modified_date: item.Modified || new Date().toISOString(),
      modified_by: item.Editor?.Title || "System",
      revision_count: Number(item.revisionCount ?? item.revision_count ?? 0),
      version: item.version || item.Version ? String(item.version || item.Version).trim().toUpperCase() : undefined,
      etag: item["odata.etag"] || item["@odata.etag"] || item.__metadata?.etag || undefined,
    };
  }

  private _mapProposalToModernSharePointItem(proposal: ICERProposal): any {
    const formatIsoDate = (val?: string) => {
      if (!val) return null;
      if (val.indexOf("T") !== -1) return val;
      return `${val}T00:00:00Z`;
    };

    const cerId = proposal.cer_proposal_id || proposal.cerprno;
    const propNo = proposal.proposal_no || proposal.cerprno;

    const cleanRemarks = stripAttachmentsManifest(proposal.remarks);
    let activeEntries: any[] | null = null;
    if (Array.isArray(proposal.attachments_manifest)) {
      activeEntries = proposal.attachments_manifest;
    } else if (typeof proposal.attachments_manifest === "string" && proposal.attachments_manifest.trim().startsWith("[")) {
      try {
        const parsed = JSON.parse(proposal.attachments_manifest.trim());
        if (Array.isArray(parsed)) activeEntries = parsed;
      } catch { /* continue */ }
    }

    let activeJson = "";
    if (activeEntries !== null && activeEntries.length > 0) {
      activeJson = JSON.stringify(activeEntries.map((a: any) => ({
        id: String(a.id || ""),
        name: a.name || "document",
        size: a.size || 0,
        type: a.type || "application/octet-stream",
        server_relative_url: a.server_relative_url || a.data_url || "",
        version_tag: a.version_tag || a.version || "",
      })));
    }

    const initiatorName = proposal.created_by || "";
    let remarksWithInitiator = cleanRemarks;
    if (initiatorName) {
      remarksWithInitiator = `${cleanRemarks}\n[CER_INITIATED_BY:${initiatorName}]`.trim();
    }

    return {
      Title: cerId,
      cerPrId: cerId,
      proposalNo: propNo,
      prName: proposal.pr_name,
      sbu: proposal.sbu,
      status: (proposal.status === "Revised" || proposal.status === "Sent Back") ? "Send Back" : proposal.status,
      object: proposal.object,
      amount: Number(proposal.amount || 0),
      currency: proposal.currency || "USD",
      category: proposal.cat || "Vital",
      payable: proposal.payable || "Payback",
      period: proposal.period,
      paybackQuarters: proposal.payback_quarters !== undefined && proposal.payback_quarters !== null && Number(proposal.payback_quarters) > 0 ? Number(proposal.payback_quarters) : null,
      benefitNpv: proposal.ben_npv !== undefined && proposal.ben_npv !== null ? Number(proposal.ben_npv) : null,
      benefitIrr: proposal.ben_irr !== undefined && proposal.ben_irr !== null ? Number(proposal.ben_irr) : null,
      costAssumptions: proposal.cost_assumptions,
      startDate: formatIsoDate(proposal.st_date),
      completionDate: formatIsoDate(proposal.com_date),
      durationMonths: proposal.duration_months !== undefined && proposal.duration_months !== null ? Number(proposal.duration_months) : null,
      currentBudgeted: proposal.cbudget || "Yes",
      currentBudgetAmount: proposal.cb_amnt !== undefined && proposal.cb_amnt !== null ? Number(proposal.cb_amnt) : null,
      currentBudgetCurrency: proposal.cb_currency || undefined,
      unbudgetedReason: proposal.reason,
      jointVenture: proposal.jv || "No",
      jvRecoverable: proposal.jv_recoverable || "No",
      jvCost: proposal.jv_cost !== undefined && proposal.jv_cost !== null ? Number(proposal.jv_cost) : null,
      jvBudgeted: proposal.jv_budget || "No",
      jvAmount: proposal.jv_amnt !== undefined && proposal.jv_amnt !== null ? Number(proposal.jv_amnt) : null,
      jvReason: proposal.jv_reason,
      phTillLabel: proposal.ph_till_label || getCurrentFiscalYearPhasingLabels().ph_till_label,
      phFyLabel: proposal.ph_fy_label || getCurrentFiscalYearPhasingLabels().ph_fy_label,
      phBeyondLabel: proposal.ph_beyond_label || getCurrentFiscalYearPhasingLabels().ph_beyond_label,
      prodTill: Number(proposal.prod_till || 0),
      prodFy: Number(proposal.prod_fy || 0),
      prodBeyond: Number(proposal.prod_beyond || 0),
      capexTill: Number(proposal.capex_till || 0),
      capexFy: Number(proposal.capex_fy || 0),
      capexBeyond: Number(proposal.capex_beyond || 0),
      opexTill: Number(proposal.opex_till || 0),
      opexFy: Number(proposal.opex_fy || 0),
      opexBeyond: Number(proposal.opex_beyond || 0),
      engineeringCost: Number(proposal.engineer || 0),
      surfaceFacilitiesCost: Number(proposal.s_fac || 0),
      commissioningCost: Number(proposal.comis || 0),
      wellsCost: Number(proposal.wells !== undefined && proposal.wells !== null ? proposal.wells : ((proposal as any).wellsCost !== undefined && (proposal as any).wellsCost !== null ? (proposal as any).wellsCost : (proposal.preop || 0))),
      otherCosts: Number(proposal.others || 0),
      total: Number(proposal.total || 0),
      remarks: remarksWithInitiator,
      Remarks: remarksWithInitiator,
      attachmentsManifest: activeJson,
      remarksJv: proposal.remarks_jv,
      currentLevel: Number(proposal.current_level || 1),
      pendingWithRole: proposal.pending_with_role,
      RequestDate: formatIsoDate(proposal.request_date),
      revisionCount: Number(proposal.revision_count || 0),
      initiator: initiatorName || undefined,
      cerInitiator: initiatorName || undefined,
      initiatedBy: initiatorName || undefined,
    };
  }

  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // Directory Search (Tenant Directory & Site Users)
  // ---------------------------------------------------------------------------

  /**
   * What: Searches corporate directory users via SharePoint People Picker and site user endpoints.
   * Why: Powers autocomplete selection for CER Owner and Admin Role Matrix assignment pickers.
   * When: Triggered on user search input inside `DirectoryPeoplePicker`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async searchDirectoryUsers(query: string): Promise<IDirectoryUser[]> {
    const trimmed = (query || "").trim().toLowerCase();
    if (!trimmed || trimmed.length < 1) {
      return [];
    }

    const candidateMap = new Map<string, IDirectoryUser>();

    // Helper to compute relevance score for a directory user against query
    const computeRelevance = (user: IDirectoryUser): number => {
      const name = (user.displayName || "").toLowerCase().trim();
      const email = (user.mail || "").toLowerCase().trim();
      const upn = (user.userPrincipalName || "").toLowerCase().trim();
      // Remove company / vendor tags like "(STL Digital)" or "(Microlink)" for clean name scoring
      const cleanName = name.replace(/\(.*?\)/g, "").replace(/\[.*?\]/g, "").trim();

      let score = 0;

      // 1. Exact match on display name
      if (cleanName === trimmed || name === trimmed) {
        score += 2000;
      } else if (cleanName.startsWith(trimmed)) {
        // First name starts with query (e.g. "Shiven" starts with "s") -> highest priority
        score += 1000;
      } else {
        const words = cleanName.split(/\s+/).filter(Boolean);
        // Any word in name starts with query (e.g. "Sharma" or "Singh" starts with "s")
        if (words.some((w) => w.startsWith(trimmed))) {
          score += 600;
        } else if (cleanName.includes(trimmed)) {
          score += 300;
        } else if (name.includes(trimmed)) {
          score += 150;
        }
      }

      // 2. Email / UPN matches
      const emailPrefix = email.split("@")[0] || "";
      const upnPrefix = upn.split("@")[0] || "";
      if (email === trimmed || upn === trimmed) {
        score += 1500;
      } else if (emailPrefix.startsWith(trimmed) || upnPrefix.startsWith(trimmed)) {
        score += 800;
      } else if (email.includes(trimmed) || upn.includes(trimmed)) {
        score += 200;
      }

      return score;
    };

    // Graph search promise (if context is present and has msGraphClientFactory)
    const ctx = this._context;
    const graphPromise: Promise<any[]> = (ctx?.msGraphClientFactory
      ? (async () => {
          try {
            const client = await ctx.msGraphClientFactory.getClient("3");
            const safeQuery = trimmed.replace(/'/g, "''");
            const filterQuery = [
              `startswith(displayName,'${safeQuery}')`,
              `startswith(givenName,'${safeQuery}')`,
              `startswith(surname,'${safeQuery}')`,
              `startswith(mail,'${safeQuery}')`,
              `startswith(userPrincipalName,'${safeQuery}')`,
              `startswith(employeeId,'${safeQuery}')`,
            ].join(" or ");

            const res = await client
              .api("/users")
              .filter(filterQuery)
              .select("id,displayName,givenName,surname,mail,userPrincipalName,jobTitle,employeeId,department")
              .top(30)
              .get();

            return (res && Array.isArray(res.value)) ? res.value : [];
          } catch (graphErr) {
            console.warn("[SharePointCERDataService] Graph search failed:", graphErr);
            return [];
          }
        })()
      : Promise.resolve([]));

    // Run Microsoft Graph, People Picker, and site users in parallel
    const [graphUsers, peoplePickerUsers, siteUsers] = await Promise.all([
      graphPromise,
      this._sp.searchPeoplePicker(trimmed, 30).catch((err) => {
        console.warn("[SharePointCERDataService] PeoplePicker search failed:", err);
        return [] as Record<string, unknown>[];
      }),
      this._sp.getSiteUsers<{
        Id: number;
        Title: string;
        Email: string;
        LoginName: string;
        IsSiteAdmin: boolean;
      }>({
        filter: "PrincipalType eq 1 and Email ne ''",
        select: "Id,Title,Email,LoginName,IsSiteAdmin",
      }).catch((err) => {
        console.warn("[SharePointCERDataService] Querying siteusers failed:", err);
        return [];
      }),
    ]);

    // 0. Process Microsoft Graph users (direct Microsoft Entra ID / Azure AD)
    if (Array.isArray(graphUsers)) {
      for (const gu of graphUsers) {
        const email = (gu.mail || gu.userPrincipalName || "").trim();
        const upn = (gu.userPrincipalName || gu.mail || "").trim();
        const displayName = (gu.displayName || "").trim();
        const key = (email || upn || displayName).toLowerCase().trim();
        if (!key) continue;

        candidateMap.set(key, {
          id: gu.id || email || displayName,
          displayName: displayName,
          mail: email,
          userPrincipalName: upn,
          jobTitle: gu.jobTitle || undefined,
          department: gu.department || undefined,
        });
      }
    }

    // 1. Process People Picker results (full tenant directory)
    if (Array.isArray(peoplePickerUsers)) {
      for (const item of peoplePickerUsers as any[]) {
        const email = (item.EntityData?.Email || (item.Description && item.Description.indexOf("@") !== -1 ? item.Description : "") || "").trim();
        const upn = ((item.Key && item.Key.indexOf("|") !== -1)
          ? item.Key.split("|").pop()
          : (email || item.DisplayText || "")).trim();
        const displayName = (item.DisplayText || "").trim();
        const key = (email || upn || displayName).toLowerCase().trim();
        if (!key) continue;

        // Skip claim/group entities like "Everyone except external users" so only individual employees are returned
        const lowerName = displayName.toLowerCase();
        if (
          lowerName.includes("everyone except external users") ||
          lowerName === "everyone" ||
          (lowerName.includes("members") && !email)
        ) {
          continue;
        }

        const rawTitle = (item.EntityData?.Title || "").trim();
        const rawDept = (item.EntityData?.Department || "").trim();
        const isGenericTitle = rawTitle.toLowerCase().includes("portal member") || rawTitle.toLowerCase().includes("site administrator");
        const isGenericDept = rawDept.toLowerCase().includes("cer management portal");

        const jobTitle = (!isGenericTitle && rawTitle) ? rawTitle : undefined;
        const department = (!isGenericDept && rawDept) ? rawDept : undefined;

        candidateMap.set(key, {
          id: item.Key || email || displayName,
          displayName: displayName,
          mail: email,
          userPrincipalName: upn || email,
          jobTitle,
          department,
        });
      }
    }

    // 2. Process Site Users (local SharePoint site users)
    if (Array.isArray(siteUsers)) {
      for (const u of siteUsers) {
        const email = (u.Email || "").trim();
        const upn = (u.LoginName && u.LoginName.indexOf("|") !== -1)
          ? u.LoginName.split("|").pop()
          : email;
        const displayName = (u.Title || "").trim();
        const key = (email || upn || displayName).toLowerCase().trim();
        if (!key) continue;

        // Skip claims and group objects
        const lowerTitle = displayName.toLowerCase();
        if (
          lowerTitle.includes("everyone except external users") ||
          lowerTitle === "everyone" ||
          (lowerTitle.includes("members") && !email)
        ) {
          continue;
        }

        const existing = candidateMap.get(key);
        if (existing) {
          if (!existing.mail && email) existing.mail = email;
          if (!existing.userPrincipalName && upn) existing.userPrincipalName = upn;
        } else {
          candidateMap.set(key, {
            id: String(u.Id || email || displayName),
            displayName: displayName,
            mail: email,
            userPrincipalName: upn || email,
            jobTitle: undefined,
            department: undefined,
          });
        }
      }
    }

    // STRICT FILTER: ONLY include users whose name, email, or account actually matches the query (score > 0)
    const scoredList: Array<{ user: IDirectoryUser; score: number }> = [];
    for (const user of Array.from(candidateMap.values())) {
      const score = computeRelevance(user);
      if (score > 0) {
        scoredList.push({ user, score });
      }
    }

    scoredList.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.user.displayName.localeCompare(b.user.displayName);
    });

    return scoredList.map((item) => item.user);
  }

  // ---------------------------------------------------------------------------
  // 6. Role-Based Access Control (RBAC) & User Roles
  // ---------------------------------------------------------------------------

  /**
   * What: Reads `CERRoleMatrix` SharePoint list items, parses per-SBU `sbuApprovalMap` JSON (with legacy multi-choice fallback), and expands per-SBU role entries.
   * Why: Supplies both RBAC identity roles and SBU-isolated approval tier mappings while maintaining one unique SharePoint row per user.
   * When: Called on Auth resolution, `getWorkflowLevels`, and Admin Role Matrix table rendering.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getUserRoles(forceRefresh = false): Promise<IUserRoleAssignment[]> {
    if (!forceRefresh && this._cachedUserRoles) {
      return [...this._cachedUserRoles];
    }
    if (this._inFlightUserRoles) {
      const pending = await this._inFlightUserRoles;
      return [...pending];
    }

    this._inFlightUserRoles = (async () => {
      try {
        let items: Record<string, any>[] = [];
        const listName = SP_LISTS.CER_ROLE_MATRIX;

        try {
          // Tier 1: Modern CERRoleMatrix schema with wildcard select and Person field 'User' expanded
          items = await this._sp.getListItems<Record<string, any>>(listName, {
            select: "*,User/Id,User/Title,User/EMail,User/Name",
            expand: "User",
            top: 4800,
          });
        } catch {
          try {
            // Tier 2: Unexpanded query (fallback if tenant blocks expand or User column is missing)
            items = await this._sp.getListItems<Record<string, any>>(listName, {
              top: 4800,
            });
          } catch (err) {
            console.warn(`[SharePointCERDataService] Query on ${listName} failed:`, err);
            items = [];
          }
        }

        if (!items || items.length === 0) {
          this._cachedUserRoles = [];
          this._cachedUserRolesTimestamp = Date.now();
          return [];
        }

        // Ensure dynamic SBU registry is primed for code conversions
        await this.getSBUs().catch(() => []);

        const nestedList: IUserRoleAssignment[][] = await Promise.all(items.map(async (item: any) => {
          let userPerson = PersonFieldService.extractPersonField(item, "User");
          const assignedByPerson = PersonFieldService.extractPersonField(item, "assignedBy");

          const rawUserId = userPerson?.id || (item.UserId ? Number(item.UserId) : (item.User && typeof item.User === "number" ? Number(item.User) : undefined));

          // If Person field was not expanded but UserId exists, resolve identity via resolveUserById
          if ((!userPerson || !userPerson.email) && rawUserId && rawUserId > 0) {
            try {
              const resolved = await PersonFieldService.resolveUserById(this._spHttpClient, this._siteUrl, rawUserId);
              if (resolved) {
                userPerson = {
                  id: resolved.Id,
                  name: resolved.Title,
                  email: resolved.Email,
                  loginName: resolved.LoginName,
                };
              }
            } catch {
              // Continue with fallback fields
            }
          }

          const userName = userPerson?.name || item.Title || item.user_name || "";

          // Priority 1: Resolved Person field email
          let userEmail = (userPerson?.email || "").trim();

          // Priority 2: Valid UPN extracted from SharePoint LoginName
          const rawLogin = (userPerson?.loginName || item.login_name || item.LoginName || "").trim();
          if (!userEmail && rawLogin) {
            const claimsStripped = rawLogin.replace(/^i:0#.f\|membership\|/i, "").replace(/^membership\|/i, "");
            if (claimsStripped.indexOf("@") !== -1) {
              userEmail = claimsStripped;
            }
          }

          // Priority 3: Explicitly stored and validated email/UPN from the role matrix
          if (!userEmail && item.user_email && String(item.user_email).indexOf("@") !== -1) {
            userEmail = String(item.user_email).trim();
          }

          const loginName = rawLogin || userEmail;
          const userId = userPerson?.id || (item.UserId ? Number(item.UserId) : undefined);

          const assignedByName = assignedByPerson?.name || item.assignedBy || item.assigned_by || (item.Author ? item.Author.Title : "System Administrator");
          const assignedDate = item.assignedDate || item.assigned_date || item.Created || new Date().toISOString();

          const rawLevel =
            item.approverLevel !== undefined
              ? item.approverLevel
              : item.approvalLevel !== undefined
              ? item.approvalLevel
              : item.approval_level !== undefined
              ? item.approval_level
              : item.ApprovalLevel !== undefined
              ? item.ApprovalLevel
              : item.ApproverLevel !== undefined
              ? item.ApproverLevel
              : item.ApprovalLevelStage !== undefined
              ? item.ApprovalLevelStage
              : item.Stage !== undefined
              ? item.Stage
              : item.stage !== undefined
              ? item.stage
              : item.Level !== undefined
              ? item.Level
              : item.level;

          const rawRoleTitle =
            item.approverRoleTitle !== undefined
              ? item.approverRoleTitle
              : item.approver_role_title !== undefined
              ? item.approver_role_title
              : item.ApproverRoleTitle !== undefined
              ? item.ApproverRoleTitle
              : item.roleTitle !== undefined
              ? item.roleTitle
              : item.RoleTitle;

          const rawSbuApprovalMap =
            item.sbuApprovalMap !== undefined
              ? item.sbuApprovalMap
              : item.sbu_approval_map !== undefined
              ? item.sbu_approval_map
              : item.SBUApprovalMap;

          const parseMultiValues = (val: any): string[] => {
            if (val === undefined || val === null || val === "") return [];
            if (Array.isArray(val)) {
              return val.map((x) => String(typeof x === "object" && x?.Value !== undefined ? x.Value : x).trim()).filter(Boolean);
            }
            if (typeof val === "object" && val.results && Array.isArray(val.results)) {
              return val.results.map((x: any) => String(typeof x === "object" && x?.Value !== undefined ? x.Value : x).trim()).filter(Boolean);
            }
            const strVal = String(typeof val === "object" && val.Value !== undefined ? val.Value : val).trim();
            if (strVal.indexOf(";#") !== -1) {
              return strVal.split(";#").map((s) => s.trim()).filter(Boolean);
            }
            if (strVal.indexOf(",") !== -1) {
              return strVal.split(",").map((s) => s.trim()).filter(Boolean);
            }
            return strVal ? [strVal] : [];
          };

          const parsedSbus = parseMultiValues(item.sbu || item.SBU);
          let parsedMap = parseSbuApprovalMap(rawSbuApprovalMap);
          let needsMigration = false;

          // Backward-compatibility fallback: if sbuApprovalMap is empty, derive per-SBU map from legacy columns
          if (Object.keys(parsedMap).length === 0) {
            const rawLevels = parseMultiValues(rawLevel);
            const parsedLevels: number[] = [];
            for (const lStr of rawLevels) {
              const match = lStr.match(/\d+/);
              if (match) {
                const num = parseInt(match[0], 10);
                if (!isNaN(num) && parsedLevels.indexOf(num) === -1) parsedLevels.push(num);
              } else if (!isNaN(Number(lStr))) {
                const num = Number(lStr);
                if (parsedLevels.indexOf(num) === -1) parsedLevels.push(num);
              }
            }
            const parsedRoleTitles = parseMultiValues(rawRoleTitle);
            for (const title of parsedRoleTitles) {
              const lvlFromTitle = mapRoleTitleToLevel(title);
              if (lvlFromTitle !== null && parsedLevels.indexOf(lvlFromTitle) === -1) {
                parsedLevels.push(lvlFromTitle);
              }
            }
            parsedLevels.sort((a, b) => a - b);

            if (parsedLevels.length > 0) {
              parsedMap = buildLegacyFallbackMap(parsedSbus, parsedLevels, parsedRoleTitles);
              needsMigration = Object.keys(parsedMap).length > 0;
            }
          }

          const rawRole =
            item.role !== undefined
              ? item.role
              : item.Role !== undefined
              ? item.Role
              : item.UserRole !== undefined
              ? item.UserRole
              : item.user_role !== undefined
              ? item.user_role
              : item.RoleTitle !== undefined
              ? item.RoleTitle
              : item.roleTitle;

          const roleValue =
            typeof rawRole === "object" && rawRole !== null && rawRole.Value !== undefined
              ? String(rawRole.Value).trim()
              : typeof rawRole === "string"
              ? rawRole.trim()
              : "";

          const isItemAdmin = roleValue.toLowerCase() === "admin";
          const parsedRole: UserRole = isItemAdmin
            ? "Admin"
            : roleValue.toLowerCase() === "approver"
            ? "Approver"
            : roleValue.toLowerCase().indexOf("finance") !== -1
            ? "Finance_Audit"
            : (roleValue as UserRole) || "Initiator";

          const spItemId = String(item.ID !== undefined ? item.ID : item.Id !== undefined ? item.Id : item.id || Date.now());
          const syncedSbus = getSyncedSbusFromMap(parsedMap);
          const effectiveUserSbus = syncedSbus.length > 0 ? syncedSbus : parsedSbus;
          const hasHierarchyAccess = item.approvalHierarchyPage === true || item.approvalHierarchyPage === 1 || String(item.approvalHierarchyPage).toLowerCase() === "yes";

          if (Object.keys(parsedMap).length === 0) {
            return [
              {
                id: spItemId,
                user_name: userName,
                user_email: userEmail,
                login_name: loginName,
                user_id: userId,
                role: parsedRole,
                approval_level: undefined,
                approval_levels: [],
                approver_role_title: "",
                approver_role_titles: [],
                department: item.department || undefined,
                sbu: effectiveUserSbus[0] || "",
                sbus: effectiveUserSbus,
                sbu_approval_map: {},
                needs_sbu_map_migration: false,
                is_active: item.isActive !== undefined ? !!item.isActive : true,
                approval_hierarchy_page: hasHierarchyAccess,
                assigned_by: assignedByName,
                assigned_date: assignedDate,
              },
            ];
          }

          // SBU-isolated expansion: each SBU resolves strictly its own configured levels (no Cartesian leakage)
          const assignments: IUserRoleAssignment[] = [];
          for (const sbuCode of Object.keys(parsedMap)) {
            const entry = parsedMap[sbuCode];
            const sbuDisplay = toSbuDisplayName(sbuCode);
            const entryLevels = entry.levels || [];
            const entryTitles = entry.roleTitles || [];
            for (let i = 0; i < entryLevels.length; i++) {
              const lvl = entryLevels[i];
              const matchedTitle = entryTitles[i] || getDefaultRoleTitleForLevel(lvl);
              assignments.push({
                id: `${spItemId}__${sbuDisplay}__${lvl}`,
                user_name: userName,
                user_email: userEmail,
                login_name: loginName,
                user_id: userId,
                role: parsedRole,
                approval_level: lvl,
                approval_levels: [...entryLevels],
                approver_role_title: matchedTitle,
                approver_role_titles: [...entryTitles],
                department: item.department || undefined,
                sbu: sbuDisplay,
                sbus: effectiveUserSbus,
                sbu_approval_map: parsedMap,
                needs_sbu_map_migration: needsMigration,
                is_active: item.isActive !== undefined ? !!item.isActive : true,
                approval_hierarchy_page: hasHierarchyAccess,
                assigned_by: assignedByName,
                assigned_date: assignedDate,
              });
            }
          }
          return assignments;
        }));
        const flattenedList: IUserRoleAssignment[] = nestedList.reduce((acc: IUserRoleAssignment[], val: IUserRoleAssignment[]) => acc.concat(val), []);
        flattenedList.sort((a: IUserRoleAssignment, b: IUserRoleAssignment) => new Date(b.assigned_date).getTime() - new Date(a.assigned_date).getTime());
        
        this._cachedUserRoles = flattenedList;
        this._cachedUserRolesTimestamp = Date.now();
        return flattenedList;
      } catch (e) {
        console.warn("[SharePointCERDataService] Querying role matrix caught unexpected error, defaulting to empty roles:", e);
        this._cachedUserRoles = [];
        this._cachedUserRolesTimestamp = Date.now();
        return [];
      } finally {
        this._inFlightUserRoles = null;
      }
    })();

    const result = await this._inFlightUserRoles;
    return [...result];
  }

  /**
   * Returns the list of identity strings for users permitted to manage the Approval Hierarchy.
   * Derived from CERRoleMatrix rows where approvalHierarchyPage = Yes (and is_active = true).
   * No separate SharePoint list query — reuses the already-cached getUserRoles result.
   */
  public async getHierarchyAdmins(forceRefresh = false): Promise<string[]> {
    try {
      const roles = await this.getUserRoles(forceRefresh);
      const admins: string[] = [];

      roles
        .filter((r) => r.is_active && r.approval_hierarchy_page)
        .forEach((r) => {
          if (r.user_email) {
            const cleanEmail = r.user_email.trim().toLowerCase();
            admins.push(cleanEmail);
            if (cleanEmail.indexOf("@") !== -1) {
              admins.push(cleanEmail.split("@")[0]);
            }
          }
          if (r.login_name) {
            const cleanLogin = r.login_name.trim().toLowerCase();
            admins.push(cleanLogin);
            const normLogin = cleanLogin
              .replace(/^i:0#\.f\|membership\|/i, "")
              .replace(/^membership\|/i, "");
            admins.push(normLogin);
            if (normLogin.indexOf("@") !== -1) {
              admins.push(normLogin.split("@")[0]);
            }
            if (normLogin.indexOf("#ext#") !== -1) {
              const b2bPrefix = normLogin.split("#ext#")[0];
              const lastUnderscore = b2bPrefix.lastIndexOf("_");
              if (lastUnderscore > 0) {
                admins.push(b2bPrefix.substring(0, lastUnderscore));
              }
            }
          }
          if (r.user_name) {
            const cleanName = r.user_name.toLowerCase();
            admins.push(cleanName);
            const strippedName = r.user_name.replace(/\s*\(.*?\)\s*/g, "").replace(/\s+/g, " ").trim().toLowerCase();
            if (strippedName) admins.push(strippedName);
          }
          if (r.user_id && r.user_id > 0) {
            admins.push(String(r.user_id));
            admins.push(`id:${r.user_id}`);
          }
        });

      return Array.from(new Set(admins.filter(Boolean)));
    } catch (err) {
      console.warn("[SharePointCERDataService] Failed to derive hierarchy administrators from CERRoleMatrix:", err);
      return [];
    }
  }

  private async _resolveRoleMatrixSpUserId(assignment: Partial<IUserRoleAssignment>): Promise<number | null> {
    let spUserId: number | null = assignment.user_id || null;
    if (!spUserId && (assignment.login_name || assignment.user_email)) {
      const candidates = [
        assignment.login_name,
        assignment.user_email,
        assignment.login_name && assignment.login_name.indexOf("|") === -1 ? `i:0#.f|membership|${assignment.login_name}` : "",
        assignment.user_email && assignment.user_email.indexOf("|") === -1 ? `i:0#.f|membership|${assignment.user_email}` : "",
      ].filter(Boolean) as string[];

      for (const candidate of candidates) {
        try {
          const ensured = await PersonFieldService.resolveUser(this._spHttpClient, this._siteUrl, candidate);
          if (ensured && ensured.Id) {
            spUserId = ensured.Id;
            break;
          }
        } catch {
          // try next candidate
        }
      }

      if (!spUserId) {
        try {
          const siteUsers = await this._sp.getSiteUsers<{ Id: number; Email?: string; LoginName?: string; Title?: string }>();
          const normEmail = (assignment.user_email || "").toLowerCase().trim();
          const normLogin = (assignment.login_name || "").toLowerCase().trim();
          const normName = (assignment.user_name || "").toLowerCase().trim();

          const found = siteUsers.find((u) => {
            const uEmail = (u.Email || "").toLowerCase().trim();
            const uLogin = (u.LoginName || "").toLowerCase().trim();
            const uTitle = (u.Title || "").toLowerCase().trim();
            return (
              (normEmail && (uEmail === normEmail || uLogin.indexOf(normEmail) !== -1)) ||
              (normLogin && (uLogin === normLogin || uLogin.indexOf(normLogin) !== -1)) ||
              (normName && uTitle === normName)
            );
          });
          if (found && found.Id) {
            spUserId = found.Id;
          }
        } catch {
          // ignore fallback error
        }
      }
    }
    return spUserId;
  }

  private _findMatchingRolesForUser(
    allRoles: IUserRoleAssignment[],
    target: Partial<IUserRoleAssignment>,
    spUserId?: number | null
  ): IUserRoleAssignment[] {
    const normEmail = (target.user_email || "").trim().toLowerCase();
    const normLogin = (target.login_name || "").trim().toLowerCase();
    const normName = (target.user_name || "").trim().toLowerCase();
    const baseTargetId = target.id ? String(target.id).split("__")[0] : "";

    return (allRoles || []).filter((r) => {
      const baseRId = String(r.id).split("__")[0];
      if (baseTargetId && baseRId === baseTargetId) return true;
      if (spUserId && r.user_id && Number(r.user_id) === Number(spUserId)) return true;
      const rEmail = (r.user_email || "").trim().toLowerCase();
      const rLogin = (r.login_name || "").trim().toLowerCase();
      const rName = (r.user_name || "").trim().toLowerCase();
      return (
        (normEmail && (rEmail === normEmail || rLogin === normEmail)) ||
        (normLogin && (rLogin === normLogin || rEmail === normLogin)) ||
        (normName && rName === normName)
      );
    });
  }

  private _resolveFinalSbuMapForSave(
    assignment: Partial<IUserRoleAssignment>,
    existingRolesForUser: IUserRoleAssignment[],
    mode: "merge" | "replace"
  ): SbuApprovalMap {
    const existingMap = reconstructUserSbuMapFromRoles(existingRolesForUser);

    if (assignment.sbu_approval_map !== undefined) {
      return parseSbuApprovalMap(assignment.sbu_approval_map);
    }

    const targetSbu = (assignment.sbu || "").trim();
    if (!targetSbu) {
      return mode === "replace" ? {} : existingMap;
    }

    if (assignment.approval_levels !== undefined) {
      return updateSbuInApprovalMap(
        existingMap,
        targetSbu,
        assignment.approval_levels,
        assignment.approver_role_titles
      );
    }

    if (assignment.approval_level !== undefined && assignment.approval_level !== null) {
      if (mode === "merge") {
        return mergeSingleAssignmentIntoMap(
          existingMap,
          targetSbu,
          assignment.approval_level,
          assignment.approver_role_title
        );
      }
      return updateSbuInApprovalMap(
        existingMap,
        targetSbu,
        [assignment.approval_level],
        assignment.approver_role_title ? [assignment.approver_role_title] : undefined
      );
    }

    if (mode === "replace") {
      return updateSbuInApprovalMap(existingMap, targetSbu, []);
    }
    return existingMap;
  }

  private async _buildRoleMatrixWritePayload(
    userName: string,
    isTargetAdmin: boolean,
    spUserId: number | null,
    mapToSave: SbuApprovalMap
  ): Promise<{ payload: Record<string, any>; syncedSbus: string[]; serializedMap: string }> {
    const roleInfo = await this._getRoleFieldInfo();
    const sbuInfo = await this._getSbuFieldInfo();
    const mapFieldInfo = await this._getSbuApprovalMapFieldInfo();

    if (mapFieldInfo.schemaKnown && !mapFieldInfo.exists) {
      throw new Error(
        "Missing SharePoint column 'sbuApprovalMap' (Multiple lines of text - Plain text) on list 'CERRoleMatrix'. Please create this column in SharePoint List Settings before saving SBU-specific approval assignments."
      );
    }

    const syncedSbus = getSyncedSbusFromMap(mapToSave);
    const serializedMap = serializeSbuApprovalMap(mapToSave);

    const payload: Record<string, any> = {
      Title: userName,
      [roleInfo.name]: isTargetAdmin ? "Admin" : null,
      [mapFieldInfo.name]: serializedMap || null,
    };

    if (sbuInfo.isMultiChoice) {
      payload[sbuInfo.name] = syncedSbus;
    } else {
      payload[sbuInfo.name] = syncedSbus[0] || null;
    }

    if (spUserId) {
      payload.UserId = spUserId;
    }

    return { payload, syncedSbus, serializedMap };
  }

  private _applyRoleMatrixODataRetry(
    currentPayload: Record<string, any>,
    errStr: string,
    isTargetAdmin: boolean
  ): boolean {
    // 1. PrimitiveValue expected when an array or object was sent
    if (
      errStr.indexOf("primitivevalue") !== -1 ||
      errStr.indexOf("primitive value") !== -1 ||
      errStr.indexOf("cannot convert a primitive value") !== -1 ||
      (errStr.indexOf("startarray") !== -1 && errStr.indexOf("primitive") !== -1)
    ) {
      const propMatch = errStr.match(/property named '([^']+)'/i);
      const key =
        propMatch && propMatch[1]
          ? Object.keys(currentPayload).find((k) => k.toLowerCase() === propMatch[1].toLowerCase())
          : Object.keys(currentPayload).find(
              (k) =>
                Array.isArray(currentPayload[k]) ||
                (currentPayload[k] && typeof currentPayload[k] === "object" && Array.isArray(currentPayload[k].results))
            );
      if (key) {
        const val = currentPayload[key];
        if (Array.isArray(val)) {
          currentPayload[key] = val.length > 0 ? String(val[0]) : null;
          return true;
        }
        if (val && typeof val === "object" && Array.isArray((val as any).results)) {
          const r = (val as any).results;
          currentPayload[key] = r.length > 0 ? String(r[0]) : null;
          return true;
        }
      }
    }

    // 2. StartArray expected when a primitive or StartObject was sent
    if (errStr.indexOf("startarray") !== -1 && errStr.indexOf("primitive") === -1) {
      const propMatch = errStr.match(/property named '([^']+)'/i);
      if (propMatch && propMatch[1]) {
        const key = Object.keys(currentPayload).find((k) => k.toLowerCase() === propMatch[1].toLowerCase());
        if (key) {
          const val = currentPayload[key];
          if (val && typeof val === "object" && !Array.isArray(val) && Array.isArray((val as any).results)) {
            currentPayload[key] = (val as any).results;
          } else if (val !== null && val !== undefined && !Array.isArray(val)) {
            currentPayload[key] = [val];
          } else if (val === null || val === undefined) {
            currentPayload[key] = [];
          }
          return true;
        }
      }
    }

    // 3. StartObject expected when a raw array was sent (verbose OData expecting { results: [...] })
    if (errStr.indexOf("startobject") !== -1) {
      const propMatch = errStr.match(/property named '([^']+)'/i);
      if (propMatch && propMatch[1]) {
        const key = Object.keys(currentPayload).find((k) => k.toLowerCase() === propMatch[1].toLowerCase());
        if (key) {
          const val = currentPayload[key];
          if (Array.isArray(val)) {
            currentPayload[key] = { results: val };
          } else if (val !== null && val !== undefined) {
            currentPayload[key] = { results: [val] };
          } else {
            currentPayload[key] = { results: [] };
          }
          return true;
        }
      }
    }

    // 4. Prune missing optional fields cleanly
    const fieldMatch =
      errStr.match(/The property '([^']+)' does not exist/i) ||
      errStr.match(/property '([^']+)' does not exist/i) ||
      errStr.match(/field or property '([^']+)' does not exist/i) ||
      errStr.match(/field '([^']+)' does not exist/i) ||
      errStr.match(/column named '([^']+)' was not found/i);
    if (fieldMatch && fieldMatch[1]) {
      const missingField = fieldMatch[1].toLowerCase();
      if (missingField === "sbuapprovalmap" || missingField === "sbu_approval_map") {
        throw new Error(
          "Missing SharePoint column 'sbuApprovalMap' (Multiple lines of text - Plain text) on list 'CERRoleMatrix'. Please create this column in SharePoint List Settings before saving."
        );
      }
      const keyToRemove = Object.keys(currentPayload).find((k) => k.toLowerCase() === missingField);
      if (keyToRemove) {
        delete currentPayload[keyToRemove];
        if ((missingField === "role" || missingField === "userrole" || missingField === "cerrole") && isTargetAdmin) {
          const altRoleKey = missingField === "role" ? "Role" : "role";
          if (currentPayload[altRoleKey] === undefined) {
            currentPayload[altRoleKey] = "Admin";
          }
        }
        return true;
      }
    }

    return false;
  }

  /**
   * What: Creates or merges a user role / approver level assignment in `CERRoleMatrix` while preserving assignments on other SBUs.
   * Why: Enforces one unique SharePoint list record per user and synchronizes both `sbuApprovalMap` JSON and `sbu` multi-choice columns.
   * When: Called for individual Admin Console role assignments or legacy integrations.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async assignUserRole(
    assignment: Omit<IUserRoleAssignment, "id">,
    actor: { name: string; email: string }
  ): Promise<IUserRoleAssignment> {
    this.clearRoleMatrixCache();

    const incomingHasAssignments =
      (assignment.sbu_approval_map && Object.keys(assignment.sbu_approval_map).length > 0) ||
      assignment.approval_level !== undefined ||
      (assignment.approval_levels && assignment.approval_levels.length > 0);

    // Security restriction: System Admin accounts cannot be created via the UI if they do not already exist
    if (assignment.role === "Admin" && !incomingHasAssignments) {
      throw new Error(
        "Security Restriction: System Admin accounts cannot be created or modified through the web interface. System Admin permissions must be managed directly in SharePoint CERRoleMatrix list."
      );
    }

    try {
      const spUserId = await this._resolveRoleMatrixSpUserId(assignment);
      const allRoles = await this.getUserRoles(true);
      const matchingExisting = this._findMatchingRolesForUser(allRoles, assignment, spUserId);

      const isTargetAdmin =
        String(assignment.role || "").trim().toLowerCase() === "admin" ||
        matchingExisting.some((r) => String(r.role || "").trim().toLowerCase() === "admin");

      const finalMap = this._resolveFinalSbuMapForSave(assignment, matchingExisting, "merge");
      const syncedSbus = getSyncedSbusFromMap(finalMap);

      // Maintain strictly one unique SharePoint record per user
      if (matchingExisting.length > 0 && matchingExisting[0].id) {
        const primaryItemId = String(matchingExisting[0].id).split("__")[0];
        await this.updateUserRole(
          {
            ...matchingExisting[0],
            ...assignment,
            id: primaryItemId,
            role: isTargetAdmin ? "Admin" : (assignment.role || matchingExisting[0].role),
            user_id: spUserId || matchingExisting[0].user_id,
            sbu: syncedSbus[0] || assignment.sbu || "",
            sbus: syncedSbus,
            sbu_approval_map: finalMap,
            is_active: true,
          },
          actor
        );
        return {
          ...matchingExisting[0],
          ...assignment,
          id: primaryItemId,
          role: isTargetAdmin ? "Admin" : (assignment.role || matchingExisting[0].role),
          user_id: spUserId || matchingExisting[0].user_id,
          sbu: syncedSbus[0] || assignment.sbu || "",
          sbus: syncedSbus,
          sbu_approval_map: finalMap,
          is_active: true,
        };
      }

      const { payload } = await this._buildRoleMatrixWritePayload(
        assignment.user_name,
        isTargetAdmin,
        spUserId,
        finalMap
      );

      let res: { Id?: number; ID?: number } | null = null;
      const listName = SP_LISTS.CER_ROLE_MATRIX;
      const currentPayload: Record<string, any> = { ...payload };
      let lastCreateErr: any = null;

      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          res = await this._sp.createListItem<{ Id?: number; ID?: number }>(listName, currentPayload);
          break;
        } catch (createErr: any) {
          lastCreateErr = createErr;
          const errStr = String(createErr?.message || "").toLowerCase();

          // Recover cleanly if [User] uniqueness constraint found an existing record we missed
          if (
            errStr.indexOf("spduplicatevaluesfoundexception") !== -1 ||
            errStr.indexOf("duplicate values were found") !== -1
          ) {
            const freshRoles = await this.getUserRoles(true);
            const dupMatches = this._findMatchingRolesForUser(freshRoles, assignment, spUserId);
            if (dupMatches.length > 0 && dupMatches[0].id) {
              const dupBaseId = String(dupMatches[0].id).split("__")[0];
              const dupAdmin =
                isTargetAdmin ||
                dupMatches.some((r) => String(r.role || "").trim().toLowerCase() === "admin");
              const mergedDupMap = this._resolveFinalSbuMapForSave(assignment, dupMatches, "merge");
              const mergedSbus = getSyncedSbusFromMap(mergedDupMap);
              await this.updateUserRole(
                {
                  ...dupMatches[0],
                  ...assignment,
                  id: dupBaseId,
                  role: dupAdmin ? "Admin" : (assignment.role || dupMatches[0].role),
                  user_id: spUserId || dupMatches[0].user_id,
                  sbu: mergedSbus[0] || assignment.sbu || "",
                  sbus: mergedSbus,
                  sbu_approval_map: mergedDupMap,
                  is_active: true,
                },
                actor
              );
              return {
                ...dupMatches[0],
                ...assignment,
                id: dupBaseId,
                role: dupAdmin ? "Admin" : (assignment.role || dupMatches[0].role),
                user_id: spUserId || dupMatches[0].user_id,
                sbu: mergedSbus[0] || assignment.sbu || "",
                sbus: mergedSbus,
                sbu_approval_map: mergedDupMap,
                is_active: true,
              };
            }
          }

          if (this._applyRoleMatrixODataRetry(currentPayload, errStr, isTargetAdmin)) {
            continue;
          }
          break;
        }
      }

      if (!res) {
        throw new Error(
          `Failed to write to role matrix list in SharePoint. (${lastCreateErr instanceof Error ? lastCreateErr.message : String(lastCreateErr)})`
        );
      }

      const created: IUserRoleAssignment = {
        ...assignment,
        id: String(res.ID !== undefined ? res.ID : res.Id !== undefined ? res.Id : Date.now()),
        user_id: spUserId || undefined,
        role: isTargetAdmin ? "Admin" : assignment.role,
        sbu: syncedSbus[0] || assignment.sbu || "",
        sbus: syncedSbus,
        sbu_approval_map: finalMap,
        assigned_by: actor.name,
        assigned_date: new Date().toISOString(),
      };

      void this.logAdminAudit({
        actor_name: actor.name,
        actor_email: actor.email,
        action: "ROLE_ASSIGNED",
        target_type: "USER",
        target_id: created.id,
        details: `Assigned role '${created.role}' to ${created.user_name} (${created.user_email}) for SBU(s) '${syncedSbus.join(", ") || "None"}'.`,
        after_value: JSON.stringify(created),
        timestamp: new Date().toISOString(),
      }).catch(() => undefined);

      this.clearRoleMatrixCache();
      return created;
    } catch (e) {
      console.error("[SharePointCERDataService] assignUserRole failed in SharePoint:", e);
      throw new Error(
        `Unable to assign user role to '${assignment.user_name}' in SharePoint role matrix: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  /**
   * What: Updates an existing user's role flags, active status, or SBU approval mapping in `CERRoleMatrix`.
   * Why: Preserves other SBUs untouched when editing a single SBU or toggling Admin status.
   * When: Called during Admin Console user updates and Role Matrix saves.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async updateUserRole(
    assignment: IUserRoleAssignment,
    actor: { name: string; email: string }
  ): Promise<void> {
    this.clearRoleMatrixCache();

    try {
      const spUserId = await this._resolveRoleMatrixSpUserId(assignment);
      const targetItemId = String(assignment.id).split("__")[0];

      // Fetch current rows so existing Admin privileges and non-target SBU mappings are preserved
      const allRoles = await this.getUserRoles(true);
      const matchingExisting = this._findMatchingRolesForUser(allRoles, { ...assignment, id: targetItemId }, spUserId);

      const isTargetAdmin =
        String(assignment.role || "").trim().toLowerCase() === "admin" ||
        matchingExisting.some((r) => String(r.role || "").trim().toLowerCase() === "admin");

      const finalMap = this._resolveFinalSbuMapForSave(assignment, matchingExisting, "replace");
      const { payload, serializedMap } = await this._buildRoleMatrixWritePayload(
        assignment.user_name,
        isTargetAdmin,
        spUserId,
        finalMap
      );

      const listName = SP_LISTS.CER_ROLE_MATRIX;
      let updated = false;
      const currentPayload: Record<string, any> = { ...payload };
      let lastUpdateErr: any = null;

      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await this._sp.updateListItem(listName, targetItemId, currentPayload);
          updated = true;
          break;
        } catch (updateErr: any) {
          lastUpdateErr = updateErr;
          const errStr = String(updateErr?.message || "").toLowerCase();
          if (this._applyRoleMatrixODataRetry(currentPayload, errStr, isTargetAdmin)) {
            continue;
          }
          break;
        }
      }

      if (!updated) {
        throw new Error(
          `Failed to update item ${assignment.id} in role matrix. (${lastUpdateErr instanceof Error ? lastUpdateErr.message : String(lastUpdateErr)})`
        );
      }

      void this.logAdminAudit({
        actor_name: actor.name,
        actor_email: actor.email,
        action: "ROLE_UPDATED",
        target_type: "USER",
        target_id: targetItemId,
        details: `Updated SBU approval map for ${assignment.user_name}: ${serializedMap || "(no SBU assignments)"}. Role: ${isTargetAdmin ? "Admin" : "Standard"}.`,
        after_value: JSON.stringify(assignment),
        timestamp: new Date().toISOString(),
      }).catch(() => undefined);
      this.clearRoleMatrixCache();
      return;
    } catch (e) {
      console.error("[SharePointCERDataService] updateUserRole failed in SharePoint:", e);
      throw new Error(
        `Unable to update user role for '${assignment.user_name}' in SharePoint role matrix: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  /**
   * What: Revokes a user's approval level(s) for a specific SBU (or removes their full role record if no roles/SBUs remain).
   * Why: Isolates revocation to the target SBU so removing an approver from one SBU never affects their authority on another SBU.
   * When: Triggered during Admin Role Matrix removal or user revocation actions.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async revokeUserRole(
    assignmentId: string,
    actor: { name: string; email: string }
  ): Promise<void> {
    this.clearRoleMatrixCache();
    const parts = String(assignmentId).split("__");
    const targetItemId = parts[0];
    const scopedSbu = parts[1];
    const scopedLevel = parts[2] ? Number(parts[2]) : undefined;

    const existingRoles = await this.getUserRoles(true);
    const rowsForItem = existingRoles.filter((r) => String(r.id).split("__")[0] === targetItemId);
    const primaryTarget = rowsForItem[0] || existingRoles.find((r) => String(r.id) === String(assignmentId));
    const isAdmin = rowsForItem.some((r) => r.role === "Admin") || primaryTarget?.role === "Admin";

    // If scoped to a specific SBU/level, remove only that scope from sbuApprovalMap first
    if (scopedSbu && primaryTarget) {
      const currentMap = reconstructUserSbuMapFromRoles(rowsForItem);
      const sbuCode = toStableSbuCode(scopedSbu);
      const entry = currentMap[sbuCode];
      const nextLevels =
        scopedLevel !== undefined && entry
          ? entry.levels.filter((l) => Number(l) !== scopedLevel)
          : [];
      const updatedMap = updateSbuInApprovalMap(currentMap, scopedSbu, nextLevels);

      if (Object.keys(updatedMap).length > 0 || isAdmin) {
        const syncedSbus = getSyncedSbusFromMap(updatedMap);
        await this.updateUserRole(
          {
            ...primaryTarget,
            id: targetItemId,
            sbu: syncedSbus[0] || "",
            sbus: syncedSbus,
            sbu_approval_map: updatedMap,
          },
          actor
        );
        return;
      }
    }

    // Security restriction: System Admin accounts cannot be deleted via the UI
    if (isAdmin) {
      throw new Error(
        "Security Restriction: System Admin accounts cannot be deleted through the web interface. System Admin permissions must be managed directly in SharePoint CERRoleMatrix list."
      );
    }

    try {
      const listName = SP_LISTS.CER_ROLE_MATRIX;
      await this._sp.deleteListItem(listName, targetItemId);

      void this.logAdminAudit({
        actor_name: actor.name,
        actor_email: actor.email,
        action: "ROLE_REVOKED",
        target_type: "USER",
        target_id: assignmentId,
        details: `Revoked role assignment ID '${assignmentId}'.`,
        timestamp: new Date().toISOString(),
      }).catch(() => undefined);
      this.clearRoleMatrixCache();
      return;
    } catch (e) {
      console.error("[SharePointCERDataService] revokeUserRole failed in SharePoint:", e);
      throw new Error(
        `Unable to revoke user role assignment '${assignmentId}' in SharePoint role matrix: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  /**
   * Executes multiple Role Matrix updates/assignments/revokes in parallel with a
   * single pre-flight schema/role resolution and a single post-save refresh.
   * Reduces SBU matrix save latency from ~30 sequential REST calls to 1 parallel batch.
   * What: Saves batch updates to the Approval Role Matrix for an SBU in parallel with single post-save cache invalidation.
   * When: Triggered when an Admin clicks `Save` in the SBU Role Matrix edit modal.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async saveRoleMatrixBatch(
    operations: IRoleMatrixBatchOperation[],
    actor: { name: string; email: string }
  ): Promise<IUserRoleAssignment[]> {
    if (!operations || operations.length === 0) {
      return this.getUserRoles(false);
    }

    // 1. Warm schema fields, SBU registry, and current role snapshot in parallel ONCE
    const [, allRoles] = await Promise.all([
      this.getRoleMatrixFields(),
      this.getUserRoles(false),
      this.getSBUs(false).catch(() => []),
    ]);

    // 2. Resolve any missing SharePoint numeric UserIds in parallel ONCE
    const resolvedUserIds = await Promise.all(
      operations.map((op) =>
        op.assignment ? this._resolveRoleMatrixSpUserId(op.assignment) : Promise.resolve(null)
      )
    );

    const listName = SP_LISTS.CER_ROLE_MATRIX;

    // 3. Execute all distinct SharePoint user row mutations concurrently
    await Promise.all(
      operations.map(async (op, idx) => {
        if (op.type === "revoke" && op.revokeId) {
          const baseId = String(op.revokeId).split("__")[0];
          const rowsForItem = allRoles.filter((r) => String(r.id).split("__")[0] === baseId);
          const isAdmin = rowsForItem.some((r) => String(r.role || "").trim().toLowerCase() === "admin");
          if (isAdmin) {
            throw new Error(
              "Security Restriction: System Admin accounts cannot be deleted through the web interface."
            );
          }
          await this._sp.deleteListItem(listName, baseId);
          return;
        }

        const assignment = op.assignment;
        if (!assignment) return;

        const spUserId = resolvedUserIds[idx];
        const matchingExisting = this._findMatchingRolesForUser(allRoles, assignment, spUserId);
        const existingItem = matchingExisting[0];
        const targetItemId =
          ("id" in assignment && assignment.id ? String(assignment.id).split("__")[0] : "") ||
          (existingItem?.id ? String(existingItem.id).split("__")[0] : "");

        const isTargetAdmin =
          String(assignment.role || "").trim().toLowerCase() === "admin" ||
          matchingExisting.some((r) => String(r.role || "").trim().toLowerCase() === "admin");

        const mode: "merge" | "replace" = op.type === "assign" && !targetItemId ? "merge" : "replace";
        const finalMap = this._resolveFinalSbuMapForSave(assignment, matchingExisting, mode);

        const { payload } = await this._buildRoleMatrixWritePayload(
          assignment.user_name,
          isTargetAdmin,
          spUserId,
          finalMap
        );

        const currentPayload: Record<string, any> = { ...payload };
        let succeeded = false;
        let lastErr: any = null;

        if (targetItemId) {
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              await this._sp.updateListItem(listName, targetItemId, currentPayload);
              succeeded = true;
              break;
            } catch (err: any) {
              lastErr = err;
              const errStr = String(err?.message || "").toLowerCase();
              if (this._applyRoleMatrixODataRetry(currentPayload, errStr, isTargetAdmin)) {
                continue;
              }
              break;
            }
          }
        } else {
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              await this._sp.createListItem(listName, currentPayload);
              succeeded = true;
              break;
            } catch (createErr: any) {
              lastErr = createErr;
              const errStr = String(createErr?.message || "").toLowerCase();
              if (
                errStr.indexOf("spduplicatevaluesfoundexception") !== -1 ||
                errStr.indexOf("duplicate values were found") !== -1
              ) {
                const freshRoles = await this.getUserRoles(true);
                const dupMatches = this._findMatchingRolesForUser(freshRoles, assignment, spUserId);
                if (dupMatches.length > 0 && dupMatches[0].id) {
                  const dupBaseId = String(dupMatches[0].id).split("__")[0];
                  await this._sp.updateListItem(listName, dupBaseId, currentPayload);
                  succeeded = true;
                  break;
                }
              }
              if (this._applyRoleMatrixODataRetry(currentPayload, errStr, isTargetAdmin)) {
                continue;
              }
              break;
            }
          }
        }

        if (!succeeded) {
          throw new Error(
            `Failed to save role matrix changes for '${assignment.user_name}': ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
          );
        }
      })
    );

    void this.logAdminAudit({
      actor_name: actor.name,
      actor_email: actor.email,
      action: "ROLE_UPDATED",
      target_type: "USER",
      target_id: "BATCH",
      details: `Batch updated ${operations.length} role matrix record(s).`,
      timestamp: new Date().toISOString(),
    }).catch(() => undefined);

    this.clearRoleMatrixCache();
    return this.getUserRoles(true);
  }

  /**
   * What: Migrates legacy `CERRoleMatrix` rows that still rely on flat `approverLevel`/`approverRoleTitle` into `sbuApprovalMap` JSON while keeping `sbu` synchronized.
   * Why: Upgrades older multi-choice role records automatically so every user operates on SBU-isolated JSON assignments without data loss.
   * When: Triggered manually or automatically when upgrading existing Role Matrix records.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async migrateLegacyRoleMatrixEntries(actor: { name: string; email: string }): Promise<{ migratedCount: number }> {
    const mapFieldInfo = await this._getSbuApprovalMapFieldInfo();
    if (!mapFieldInfo.exists && mapFieldInfo.schemaKnown) {
      return { migratedCount: 0 };
    }

    const roles = await this.getUserRoles(true);
    const itemsToMigrate = new Map<string, IUserRoleAssignment>();

    for (const r of roles) {
      if (r.needs_sbu_map_migration && r.sbu_approval_map && Object.keys(r.sbu_approval_map).length > 0) {
        const baseId = String(r.id).split("__")[0];
        if (!itemsToMigrate.has(baseId)) {
          itemsToMigrate.set(baseId, r);
        }
      }
    }

    let migratedCount = 0;
    for (const [baseId, sampleRole] of Array.from(itemsToMigrate.entries())) {
      try {
        const syncedSbus = getSyncedSbusFromMap(sampleRole.sbu_approval_map);
        await this.updateUserRole(
          {
            ...sampleRole,
            id: baseId,
            sbu: syncedSbus[0] || "",
            sbus: syncedSbus,
            sbu_approval_map: sampleRole.sbu_approval_map,
          },
          actor
        );
        migratedCount++;
      } catch (migErr) {
        console.warn(`[SharePointCERDataService] Migration skipped for role matrix item ${baseId}:`, migErr);
      }
    }

    if (migratedCount > 0) {
      this.clearRoleMatrixCache();
    }
    return { migratedCount };
  }

  // ---------------------------------------------------------------------------
  // 7. Administrative Audit Log (Stored in CERAuditTrail)
  // ---------------------------------------------------------------------------

  /**
   * What: Retrieves recent administrative configuration changes (`ROLE_ASSIGNED`, `ROLE_REVOKED`, `SBU_CREATED`, etc.) from `CERAuditTrail`.
   * Why: Gives Admins visibility into RBAC and SBU configuration history inside Admin Console.
   * When: Loaded when viewing the Admin Audit History tab.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async getAdminAuditLog(): Promise<IAdminAuditRecord[]> {
    if (this._auditListUnavailable) {
      return [];
    }
    try {
      const fetchItems = typeof this._sp.getAllListItems === "function"
        ? (opts: any) => this._sp.getAllListItems(SP_LISTS.CER_AUDIT_TRAIL, opts)
        : (opts: any) => this._sp.getListItems(SP_LISTS.CER_AUDIT_TRAIL, opts);
      const items = await fetchItems({
        top: 4800,
        orderby: "Created desc",
      });

      return items.map((item: any) => ({
        id: String(item.Id || item.id),
        actor_name: item.userName || item.actor_name || item.Title || "Admin",
        actor_email: item.userEmail || item.actor_email || "",
        action: item.actionType || item.action || "UPDATE",
        target_type: item.fieldName || item.target_type || "SETTINGS",
        target_id: item.cerPrId || item.cerPrNo || item.target_id || "",
        details: item.fieldName ? `Field '${item.fieldName}' changed from '${item.oldValue || ""}' to '${item.newValue || ""}'` : (item.details || ""),
        before_value: item.oldValue || item.before_value || "",
        after_value: item.newValue || item.after_value || "",
        timestamp: item.timestamp || item.Created || new Date().toISOString(),
      }));
    } catch (err: any) {
      const msg = String(err?.message || err || "").toLowerCase();
      if (msg.indexOf("404") !== -1 || msg.indexOf("does not exist") !== -1) {
        this._auditListUnavailable = true;
      }
      return [];
    }
  }

  /**
   * What: Writes an administrative change audit record (`ROLE_ASSIGNED`, `ROLE_MATRIX_UPDATED`, etc.) into `CERAuditTrail`.
   * Why: Maintains a permanent compliance log of who changed approval permissions or SBUs and when.
   * When: Invoked after Role Matrix mutations and SBU additions.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-12-07 19:16 IST
   */
  public async logAdminAudit(record: Omit<IAdminAuditRecord, "id">): Promise<void> {
    if (this._auditListUnavailable) {
      return;
    }
    const payload: any = {
      Title: record.target_id || "ADMIN",
      cerPrId: record.target_id || "ADMIN",
      fieldName: record.target_type || "SETTINGS",
      oldValue: record.before_value || "",
      newValue: record.after_value || record.details || "",
      userName: record.actor_name,
      userEmail: record.actor_email,
      actionType: "UPDATE",
      timestamp: record.timestamp || new Date().toISOString(),
    };

    try {
      await this._sp.createListItem(SP_LISTS.CER_AUDIT_TRAIL, payload);
    } catch (err: any) {
      const msg = String(err?.message || err || "").toLowerCase();
      if (msg.indexOf("404") !== -1 || msg.indexOf("does not exist") !== -1) {
        this._auditListUnavailable = true;
      }
      // non-blocking
    }
  }
}


