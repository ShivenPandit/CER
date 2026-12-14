import { ICERProposal } from "../models/CERModel";
import { getProposalFiscalYear } from "./dateUtils";

export type ReportVersionScope = "LATEST" | "ALL";

export interface IReportProposalFilterCriteria {
  searchTerm?: string;
  statusFilter?: string;
  categoryFilter?: string;
  sbuFilter?: string;
  ownerFilter?: string;
  dateFrom?: string;
  dateTo?: string;
  fiscalYearFilter?: string;
  excludeDrafts?: boolean;
}

/**
 * What: Resolves a clean workflow version label (`V1`, `V2`, ...) for both active `CERProposals` and archived `CERProposalsHistory` items.
 * Why: Active items may not always store an explicit `version` field on initial creation (`revision_count === 0` -> `V1`), whereas archived snapshots carry `V1`, `V2`, etc.
 * When: Displayed in `ReportProposalList` Version badges and exported in Excel reports.
 * Created By / Modified By: Shiven Pandit
 * Created: 2026-12-14 16:30 IST
 * Last Modified: 2026-12-14 16:30 IST
 */
export function resolveProposalVersionTag(proposal: ICERProposal): string {
  const explicit = (proposal.version || "").trim().toUpperCase();
  if (explicit) {
    return explicit.startsWith("V") ? explicit : `V${explicit}`;
  }
  const rev = Number(proposal.revision_count || 0);
  return `V${Math.max(1, rev + 1)}`;
}

/**
 * What: Combines active `CERProposals` records and optional `CERProposalsHistory` snapshots for Reports & Excel export.
 * Why: Gives a unified, deduplicated dataset when `versionScope === "ALL"`, clearly tagging `_recordSource` (`CERProposals` vs `CERProposalsHistory`) and sorting revisions cleanly.
 * When: Invoked by `ReportsView` and `ExcelExportService.exportAllMatchingProposalsAsync`.
 * Created By / Modified By: Shiven Pandit
 * Created: 2026-12-14 16:30 IST
 * Last Modified: 2026-12-14 16:30 IST
 */
export function buildReportVersionDataset(
  activeProposals: ICERProposal[],
  historyProposals: ICERProposal[] = [],
  versionScope: ReportVersionScope = "LATEST",
  excludeDrafts: boolean = true
): ICERProposal[] {
  const isBusinessProposal = (p: ICERProposal): boolean => {
    const no = (p.cerprno || "").toUpperCase();
    const status = (p.status || "").trim();
    if (no.startsWith("CER-COUNTER-") || status.toLowerCase() === "systemcounter") {
      return false;
    }
    if (excludeDrafts && status === "Draft") {
      return false;
    }
    return true;
  };

  const normalizedActive = (activeProposals || [])
    .filter(isBusinessProposal)
    .map((p) => ({
      ...p,
      _recordSource: "CERProposals" as const,
      version: resolveProposalVersionTag(p),
    }));

  if (versionScope !== "ALL") {
    return normalizedActive;
  }

  const seenVersionKeys = new Set<string>();
  const combined: ICERProposal[] = [];

  for (const activeItem of normalizedActive) {
    const cerKey = (activeItem.cer_proposal_id || activeItem.cerprno || activeItem.id || "").trim().toUpperCase();
    const verKey = resolveProposalVersionTag(activeItem);
    seenVersionKeys.add(`${cerKey}::${verKey}`);
    combined.push(activeItem);
  }

  for (const histItem of historyProposals || []) {
    if (!isBusinessProposal(histItem)) continue;
    const verKey = (histItem.version || "V1").trim().toUpperCase();
    const normalizedVer = verKey.startsWith("V") ? verKey : `V${verKey}`;
    const cerKey = (histItem.cer_proposal_id || histItem.cerprno || histItem.id || "").trim().toUpperCase();
    const dedupKey = `${cerKey}::${normalizedVer}`;

    // Skip only if identical CER ID + Version already came from active CERProposals (prevents exact duplicates)
    if (seenVersionKeys.has(dedupKey)) {
      continue;
    }
    seenVersionKeys.add(dedupKey);
    combined.push({
      ...histItem,
      _recordSource: "CERProposalsHistory" as const,
      version: normalizedVer,
    });
  }

  // Group revisions of the same CER together ordered newest cycle first while preserving chronological CER order
  combined.sort((a, b) => {
    const idA = (a.cer_proposal_id || a.cerprno || "").toUpperCase();
    const idB = (b.cer_proposal_id || b.cerprno || "").toUpperCase();
    if (idA === idB) {
      const numA = parseInt(resolveProposalVersionTag(a).replace(/\D+/g, ""), 10) || 1;
      const numB = parseInt(resolveProposalVersionTag(b).replace(/\D+/g, ""), 10) || 1;
      if (numA !== numB) return numB - numA;
    }
    const timeA = new Date(a.modified_date || a.created_date || 0).getTime() || 0;
    const timeB = new Date(b.modified_date || b.created_date || 0).getTime() || 0;
    return timeB - timeA;
  });

  return combined;
}

/**
 * What: Evaluates whether a CER proposal matches search, category, SBU, owner, date range, Financial Year, and optional status filters.
 * Why: Keeps on-screen `ReportsView`/`ReportProposalList` counts and `ExcelExportService` output 100% consistent.
 * When: Called for both pre-status KPI counts and final filtered report/export datasets.
 * Created: 2026-12-14 16:30 IST
 * Last Modified: 2026-12-14 16:30 IST
 */
export function filterReportProposals(
  proposals: ICERProposal[],
  criteria: IReportProposalFilterCriteria,
  applyStatusFilter: boolean = true
): ICERProposal[] {
  const search = (criteria.searchTerm || "").trim().toLowerCase();
  const catFilter = criteria.categoryFilter || "ALL";
  const sbuFilter = criteria.sbuFilter || "ALL";
  const ownerFilter = (criteria.ownerFilter || "").trim().toLowerCase();
  const dateFrom = criteria.dateFrom || "";
  const dateTo = criteria.dateTo || "";
  const fyFilter = criteria.fiscalYearFilter || "ALL";
  const statusFilter = (criteria.statusFilter || "ALL").toUpperCase();

  return (proposals || []).filter((p) => {
    if (search) {
      const matchesId = (p.cer_proposal_id || "").toLowerCase().includes(search);
      const matchesPropNo = (p.proposal_no || "").toLowerCase().includes(search);
      const matchesCerNo = (p.cerprno || "").toLowerCase().includes(search);
      const matchesName = (p.pr_name || "").toLowerCase().includes(search);
      const matchesOwner = (p.owname || "").toLowerCase().includes(search);
      const matchesSbu = (p.sbu || "").toLowerCase().includes(search);
      const matchesInitiator = (p.created_by || "").toLowerCase().includes(search);
      if (
        !matchesId &&
        !matchesPropNo &&
        !matchesCerNo &&
        !matchesName &&
        !matchesOwner &&
        !matchesSbu &&
        !matchesInitiator
      ) {
        return false;
      }
    }

    if (catFilter !== "ALL" && p.cat !== catFilter) return false;
    if (sbuFilter !== "ALL" && p.sbu !== sbuFilter) return false;
    if (ownerFilter) {
      const matchesOwner = (p.owname || "").toLowerCase().includes(ownerFilter);
      const matchesEmail = (p.owner_email || "").toLowerCase().includes(ownerFilter);
      if (!matchesOwner && !matchesEmail) return false;
    }
    if (dateFrom && (p.st_date || "") < dateFrom) return false;
    if (dateTo && (p.com_date || "") > dateTo) return false;

    if (fyFilter !== "ALL" && getProposalFiscalYear(p) !== fyFilter) {
      return false;
    }

    if (applyStatusFilter && statusFilter !== "ALL") {
      if (statusFilter === "IN_APPROVAL") {
        return ["Pending Approval", "In Approval", "Submitted"].indexOf(p.status) !== -1;
      }
      if (statusFilter === "APPROVED") {
        return p.status === "Approved";
      }
      if (statusFilter === "REVISED" || statusFilter === "SEND_BACK") {
        return p.status === "Send Back" || p.status === "Revised" || p.status === "Sent Back";
      }
      if (statusFilter === "REJECTED") {
        return p.status === "Rejected";
      }
      return (p.status || "").toUpperCase() === statusFilter;
    }

    return true;
  });
}
