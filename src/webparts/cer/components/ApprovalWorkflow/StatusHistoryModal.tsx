import React, { useState, useEffect, useMemo } from "react";
import {
  History,
  X,
  CheckCircle2,
  XCircle,
  Clock,
  RotateCcw,
  FileText,
  ShieldCheck,
  Check,
  MessageSquare,
  AlertTriangle,
} from "lucide-react";
import { ICERProposal } from "../../models/CERModel";
import { IWorkflowLevel, IApprovalDecision } from "../../models/WorkflowModel";
import { ICERDataService } from "../../services/ICERDataService";
import { StatusBadge } from "../Shared/StatusBadge";
import { useModalScrollLock } from "../../hooks/useModalScrollLock";

export interface IStatusHistoryModalProps {
  isOpen: boolean;
  onClose: () => void;
  proposal: ICERProposal;
  levels?: IWorkflowLevel[];
  decisions?: IApprovalDecision[];
  dataService: ICERDataService;
  historyProposals?: ICERProposal[];
}

export interface IFixedApprovalStage {
  level: number;
  levelBadge: string;
  name: string;
}

export const FIXED_APPROVAL_STAGES: readonly IFixedApprovalStage[] = [
  { level: 1, levelBadge: "L1", name: "Finance" },
  { level: 2, levelBadge: "L2", name: "CER Owner" },
  { level: 3, levelBadge: "L3", name: "BU CFO" },
  { level: 4, levelBadge: "L4", name: "BU Director" },
  { level: 5, levelBadge: "L5", name: "VOGL CFO" },
  { level: 6, levelBadge: "L6", name: "VOGL CEO" },
] as const;

export interface IProposalVersionEntry {
  id: string;
  serialNo: number;
  versionLabel: string;
  isCurrent: boolean;
  proposalNo: string;
  status: string;
  amount: number;
  currency: string;
  dateStr: string;
  rawProposal: ICERProposal;
}

export interface IIterationRun {
  iterationIndex: number;
  isLatestActive: boolean;
  isSentBack: boolean;
  sentBackLevel?: number;
  sentBackStageName?: string;
  sentBackBy?: string;
  sentBackDate?: string;
  sentBackRemarks?: string;
  isRejected?: boolean;
  rejectedLevel?: number;
  rejectedStageName?: string;
  rejectedBy?: string;
  rejectedDate?: string;
  rejectedRemarks?: string;
  decisions: IApprovalDecision[];
}

export interface ITableRowData {
  stage: IFixedApprovalStage;
  statusText: "Approved" | "Send Back" | "Rejected" | "Pending" | "Not Started";
  updatedBy: string;
  dateTime: string;
  remarks: string;
}

export function isSendBackDecision(d?: string): boolean {
  const val = (d || "").trim().toUpperCase();
  return (
    val === "SEND_BACK" ||
    val === "SEND BACK" ||
    val === "SENT_BACK" ||
    val === "SENT BACK" ||
    val === "REVISED"
  );
}

export function formatDecisionDateTime(timestamp?: string | Date): string {
  if (!timestamp) return "—";
  let d: Date;
  if (timestamp instanceof Date) {
    d = timestamp;
  } else {
    let str = String(timestamp).trim();
    if (!str) return "—";
    if (str.includes("T") && !str.endsWith("Z") && !/[+-]\d{2}:\d{2}$/.test(str)) {
      str = str + "Z";
    }
    d = new Date(str);
  }
  if (isNaN(d.getTime())) return String(timestamp);
  return (
    d.toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    }) +
    ", " +
    d.toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
  );
}

export function formatVersionDate(timestamp?: string | Date): string {
  if (!timestamp) return "—";
  let d: Date;
  if (timestamp instanceof Date) {
    d = timestamp;
  } else {
    let str = String(timestamp).trim();
    if (!str) return "—";
    if (str.includes("T") && !str.endsWith("Z") && !/[+-]\d{2}:\d{2}$/.test(str)) {
      str = str + "Z";
    }
    d = new Date(str);
  }
  if (isNaN(d.getTime())) return String(timestamp);
  return d.toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

/**
 * Splits a version's sequential decisions into approval iteration runs.
 * When a level is sent back and the proposal is subsequently retriggered / resubmitted,
 * each run is isolated so that the active retriggered workflow appears on top and the prior sent-back run appears below.
 * What: Partitions a CER version's approval decision log into sequential workflow iteration runs delimited by Send Back actions.
 * When: Called while constructing Status & Approval History iteration tables in `StatusHistoryModal`.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function splitDecisionsIntoIterations(
  versionDecisions: IApprovalDecision[],
  isCurrentVersion: boolean,
  currentProposal: ICERProposal
): IIterationRun[] {
  const isPropRejected = (currentProposal.status || "").trim().toUpperCase() === "REJECTED";

  if (!versionDecisions || versionDecisions.length === 0) {
    const rejLvl = currentProposal.current_level || 1;
    const rejStageName = FIXED_APPROVAL_STAGES.find((s) => s.level === rejLvl)?.name || `Stage ${rejLvl}`;
    return [
      {
        iterationIndex: 1,
        isLatestActive: true,
        isSentBack: false,
        isRejected: isCurrentVersion && isPropRejected,
        rejectedLevel: isCurrentVersion && isPropRejected ? rejLvl : undefined,
        rejectedStageName: isCurrentVersion && isPropRejected ? rejStageName : undefined,
        decisions: [],
      },
    ];
  }

  // Sort decisions chronologically ascending (oldest first)
  const sorted = [...versionDecisions].sort((a, b) => {
    const tA = new Date((a as any).decision_date || (a as any).decidedAt || a.timestamp || (a as any).Created || 0).getTime();
    const tB = new Date((b as any).decision_date || (b as any).decidedAt || b.timestamp || (b as any).Created || 0).getTime();
    return tA - tB;
  });

  const iterations: IIterationRun[] = [];
  let currentRunDecs: IApprovalDecision[] = [];

  for (let i = 0; i < sorted.length; i++) {
    const dec = sorted[i];
    currentRunDecs.push(dec);

    const isSendBack = isSendBackDecision(dec.decision);
    const isRejected = (dec.decision || "").trim().toUpperCase() === "REJECTED";

    if (isSendBack || isRejected) {
      // Check if subsequent decisions exist in this list (e.g. L1 Approved after L2 Send Back/Rejected)
      const hasSubsequentDecisions = i < sorted.length - 1;
      // Or if current proposal was retriggered and is actively 'In Approval'
      const isRetriggered = hasSubsequentDecisions || (isCurrentVersion && currentProposal.status === "In Approval");

      if (isRetriggered) {
        const stageName = FIXED_APPROVAL_STAGES.find((s) => s.level === dec.level_id)?.name || `Stage ${dec.level_id}`;
        iterations.push({
          iterationIndex: iterations.length + 1,
          isLatestActive: false,
          isSentBack: isSendBack,
          sentBackLevel: isSendBack ? dec.level_id : undefined,
          sentBackStageName: isSendBack ? stageName : undefined,
          sentBackBy: isSendBack ? dec.approver_name || dec.approver_email || "—" : undefined,
          sentBackDate: isSendBack
            ? formatDecisionDateTime((dec as any).decision_date || (dec as any).decidedAt || dec.timestamp || (dec as any).Created)
            : undefined,
          sentBackRemarks: isSendBack ? dec.comments || (dec as any).remarks || "" : undefined,
          isRejected,
          rejectedLevel: isRejected ? dec.level_id : undefined,
          rejectedStageName: isRejected ? stageName : undefined,
          rejectedBy: isRejected ? dec.approver_name || dec.approver_email || "—" : undefined,
          rejectedDate: isRejected
            ? formatDecisionDateTime((dec as any).decision_date || (dec as any).decidedAt || dec.timestamp || (dec as any).Created)
            : undefined,
          rejectedRemarks: isRejected ? dec.comments || (dec as any).remarks || "" : undefined,
          decisions: [...currentRunDecs],
        });
        currentRunDecs = [];
      }
    }
  }

  // Final / active iteration
  const latestDec = currentRunDecs[currentRunDecs.length - 1];
  const isLatestSentBack = latestDec && isSendBackDecision(latestDec.decision);

  const rejectedDec = currentRunDecs.find(
    (d) => (d.decision || "").trim().toUpperCase() === "REJECTED"
  );
  const isLatestRejected = !!rejectedDec || (isCurrentVersion && isPropRejected);
  const rejLvl = rejectedDec?.level_id || (isCurrentVersion ? currentProposal.current_level : 1) || 1;
  const rejStageName = FIXED_APPROVAL_STAGES.find((s) => s.level === rejLvl)?.name || `Stage ${rejLvl}`;
  const rejBy = rejectedDec ? rejectedDec.approver_name || rejectedDec.approver_email || "—" : undefined;
  const rejDate = rejectedDec
    ? formatDecisionDateTime((rejectedDec as any).decision_date || (rejectedDec as any).decidedAt || rejectedDec.timestamp || (rejectedDec as any).Created)
    : undefined;
  const rejRemarks = rejectedDec ? rejectedDec.comments || (rejectedDec as any).remarks || "" : undefined;

  iterations.push({
    iterationIndex: iterations.length + 1,
    isLatestActive: true,
    isSentBack: !!isLatestSentBack,
    sentBackLevel: isLatestSentBack ? latestDec.level_id : undefined,
    sentBackStageName: isLatestSentBack
      ? FIXED_APPROVAL_STAGES.find((s) => s.level === latestDec.level_id)?.name
      : undefined,
    sentBackBy: isLatestSentBack ? latestDec.approver_name || latestDec.approver_email || "—" : undefined,
    sentBackDate: isLatestSentBack
      ? formatDecisionDateTime((latestDec as any).decision_date || (latestDec as any).decidedAt || latestDec.timestamp || (latestDec as any).Created)
      : undefined,
    sentBackRemarks: isLatestSentBack ? latestDec.comments || (latestDec as any).remarks || "" : undefined,
    isRejected: !!isLatestRejected,
    rejectedLevel: isLatestRejected ? rejLvl : undefined,
    rejectedStageName: isLatestRejected ? rejStageName : undefined,
    rejectedBy: isLatestRejected ? rejBy : undefined,
    rejectedDate: isLatestRejected ? rejDate : undefined,
    rejectedRemarks: isLatestRejected ? rejRemarks : undefined,
    decisions: currentRunDecs,
  });

  return iterations;
}

/**
 * Helper to safely extract an approver's display name from an IUserRoleAssignment or generic user object.
 * What: Normalizes approver display names cleanly from role assignment items or fallback fields.
 * When: Used when rendering Pending and Not Started live approver names in Status History and PDFs.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function getApproverDisplayName(a: any): string {
  if (!a) return "";
  if (typeof a === "string") return a.trim();
  return (
    a.user_name ||
    a.name ||
    a.displayName ||
    a.Title ||
    a.user_email ||
    a.email ||
    ""
  ).trim();
}

/**
 * Builds table row definitions for all 6 fixed workflow levels for a given iteration run.
 * Why: Populates both Pending and Not Started stages in the Active Workflow Cycle with live Role Matrix approver names (or CER Owner for Level 2).
 * When: Executed per version iteration inside `StatusHistoryModal`.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function buildTableRowsForIteration(
  iteration: IIterationRun,
  proposalVersion: IProposalVersionEntry,
  workflowLevels?: IWorkflowLevel[]
): ITableRowData[] {
  const isApprovedHistorical = !proposalVersion.isCurrent && proposalVersion.status === "Approved";

  // Determine highest level approved in this iteration's decisions
  const approvedLevelsInDecs = iteration.decisions
    .filter((d) => (d.decision || "").trim().toUpperCase() === "APPROVED")
    .map((d) => d.level_id);
  const maxApprovedLevelInDecs = approvedLevelsInDecs.length > 0 ? Math.max(...approvedLevelsInDecs) : 0;

  return FIXED_APPROVAL_STAGES.map((stage) => {
    // 1. Strict Sequential Limit for Sent Back:
    // In any iteration where a stage was Sent Back, stages higher than the sent-back level were never reached!
    if (iteration.isSentBack && iteration.sentBackLevel && stage.level > iteration.sentBackLevel) {
      return {
        stage,
        statusText: "Not Started",
        updatedBy: "—",
        dateTime: "—",
        remarks: "",
      };
    }

    // 2. Strict Sequential Limit for Rejected:
    // In any iteration where a stage was Rejected, stages higher than the rejected level were never reached!
    if (iteration.isRejected && iteration.rejectedLevel && stage.level > iteration.rejectedLevel) {
      return {
        stage,
        statusText: "Not Started",
        updatedBy: "—",
        dateTime: "—",
        remarks: "",
      };
    }

    const matchingDecs = iteration.decisions
      .filter((d) => d.level_id === stage.level || (d as any).levelId === stage.level)
      .sort((a, b) => {
        const tA = new Date((a as any).decision_date || (a as any).decidedAt || a.timestamp || (a as any).Created || 0).getTime();
        const tB = new Date((b as any).decision_date || (b as any).decidedAt || b.timestamp || (b as any).Created || 0).getTime();
        return tB - tA;
      });

    const latestDec = matchingDecs[0];

    let statusText: "Approved" | "Send Back" | "Rejected" | "Pending" | "Not Started" = "Not Started";
    let updatedBy = "—";
    let dateTime = "—";
    let remarks = "";

    if (latestDec) {
      const decUpper = (latestDec.decision || "").trim().toUpperCase();
      if (decUpper === "APPROVED") {
        statusText = "Approved";
      } else if (isSendBackDecision(latestDec.decision)) {
        statusText = "Send Back";
      } else if (decUpper === "REJECTED") {
        statusText = "Rejected";
      }

      updatedBy = latestDec.approver_name || latestDec.approver_email || "—";
      dateTime = formatDecisionDateTime(
        (latestDec as any).decision_date ||
        (latestDec as any).decidedAt ||
        latestDec.timestamp ||
        (latestDec as any).Created
      );
      remarks = latestDec.comments || (latestDec as any).remarks || "";
    } else {
      if (isApprovedHistorical) {
        // Historical snapshots: strictly rely on recorded decisions. Do not fabricate approver or timestamp.
        statusText = "Not Started";
        updatedBy = "—";
        dateTime = "—";
      } else if (iteration.isLatestActive) {
        if (proposalVersion.isCurrent) {
          const propStatus = proposalVersion.status;
          const currentLvl = proposalVersion.rawProposal.current_level || 1;

          if (propStatus === "In Approval") {
            if (stage.level === currentLvl) {
              statusText = "Pending";
            } else if (stage.level > currentLvl) {
              statusText = "Not Started";
            } else if (stage.level < currentLvl) {
              // If stage is below current level, it was approved in the active iteration or predecessor
              statusText = "Approved";
            }
          } else if (propStatus === "Approved") {
            statusText = "Approved";
          } else if (propStatus === "Rejected") {
            const rejLevel =
              iteration.decisions.find(
                (d) => (d.decision || "").trim().toUpperCase() === "REJECTED"
              )?.level_id || currentLvl;
            if (stage.level < rejLevel) {
              statusText = "Approved";
            } else if (stage.level === rejLevel) {
              statusText = "Rejected";
            } else {
              statusText = "Not Started";
            }
          } else if (propStatus === "Send Back" || propStatus === "Revised" || propStatus === "Sent Back") {
            const sbLevel = iteration.sentBackLevel || currentLvl;
            if (stage.level < sbLevel) {
              statusText = "Approved";
            } else if (stage.level === sbLevel) {
              statusText = "Send Back";
            } else {
              statusText = "Not Started";
            }
          } else {
            statusText = "Not Started";
          }
        } else {
          statusText = "Not Started";
        }
      } else {
        // In a sent-back prior iteration, stages beyond the sent-back level were not started
        if (iteration.sentBackLevel && stage.level > iteration.sentBackLevel) {
          statusText = "Not Started";
        } else {
          statusText = "Not Started";
        }
      }
    }

    const isActiveWorkflowCycle = iteration.isLatestActive && proposalVersion.isCurrent;

    // Show assigned user(s) live from CERRoleMatrix:
    // 1. For Pending stage (current active queue)
    // 2. For Not Started stages in the Active Workflow Cycle only
    if (statusText === "Pending" || (statusText === "Not Started" && isActiveWorkflowCycle)) {
      if (stage.level === 2 || stage.name === "CER Owner" || stage.name === "Project Owner") {
        updatedBy =
          proposalVersion.rawProposal.owname ||
          proposalVersion.rawProposal.owner_email ||
          "CER Owner";
      } else {
        const lvl = (workflowLevels || []).find(
          (l) => l.level_id === stage.level || (l as any).level === stage.level
        );
        if (lvl) {
          if (lvl.approvers && lvl.approvers.length > 0) {
            updatedBy = lvl.approvers
              .map(getApproverDisplayName)
              .filter(Boolean)
              .join(", ");
          }
          if ((!updatedBy || updatedBy === "—") && (lvl.approver_name || lvl.approver_email)) {
            updatedBy = (lvl.approver_name || lvl.approver_email || "").trim();
          }
        }

        // For Pending stage only: fallback to proposal's pending_with_name / pending_with_role
        if (statusText === "Pending") {
          if (!updatedBy || updatedBy === "—") {
            if (proposalVersion.rawProposal.pending_with_name) {
              updatedBy = proposalVersion.rawProposal.pending_with_name || "";
            }
          }

          if (!updatedBy || updatedBy === "—") {
            updatedBy =
              proposalVersion.rawProposal.pending_with_role ||
              proposalVersion.rawProposal.pending_with_email ||
              `Level ${stage.level} Approver`;
          }
        }
      }

      if (!updatedBy) {
        updatedBy = "—";
      }
    }

    return {
      stage,
      statusText,
      updatedBy,
      dateTime,
      remarks,
    };
  });
}

/**
 * Robustly partitions a master list of approval decisions across proposal versions.
 * Multi-layer deterministic strategy:
 * 1. Layer 1 (Explicit Tag): Matches distinct proposal numbers or 'version' tags (e.g. 'V1', 'V2').
 * 2. Layer 2 (Archive Boundaries): Segments unversioned decisions by historical snapshot archive timestamps.
 * 3. Layer 3 (Cycle Sequence): Fallback segmentation based on sequential approval lifecycle runs.
 * NOTE: Never splices or steals decisions across versions to prevent timestamp inversions.
 * What: Strictly partitions approval decisions to their originating proposal revision (`V1`, `V2`, ... `Active Cycle`) by timestamp boundaries.
 * When: Executed in `StatusHistoryModal` prior to splitting each version into workflow iterations.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function partitionDecisionsByVersion(
  allDecisions: IApprovalDecision[],
  versionEntries: IProposalVersionEntry[]
): Record<string, IApprovalDecision[]> {
  const result: Record<string, IApprovalDecision[]> = {};
  versionEntries.forEach((v) => {
    result[v.id] = [];
  });

  if (!allDecisions || allDecisions.length === 0) return result;

  // Sort all decisions chronologically ascending (oldest first)
  const sorted = [...allDecisions].sort((a, b) => {
    const tA = new Date((a as any).decision_date || (a as any).decidedAt || a.timestamp || (a as any).Created || 0).getTime();
    const tB = new Date((b as any).decision_date || (b as any).decidedAt || b.timestamp || (b as any).Created || 0).getTime();
    return tA - tB;
  });

  const currentVer = versionEntries.find((v) => v.isCurrent) || versionEntries[0];
  const historicalVersAsc = [...versionEntries]
    .filter((v) => !v.isCurrent)
    .sort((a, b) => a.serialNo - b.serialNo);

  // Collect unassigned decisions that need chronological / sequence partitioning
  const unassignedDecisions: IApprovalDecision[] = [];

  sorted.forEach((d) => {
    const rawV = String(
      (d as any).version ||
      (d as any).Version ||
      (d as any).VersionTag ||
      (d as any).versionTag ||
      (d as any).Version_x0020_Tag ||
      (d as any).version_tag ||
      ""
    ).trim().toUpperCase();

    const dNo = (d.cerprno || "").trim().toUpperCase();
    const dTitle = ((d as any).Title || "").trim().toUpperCase();

    // 1. Explicit proposal number match if versions have distinct proposal numbers
    const explicitNoVer = versionEntries.find((v) => {
      const pNo = (v.proposalNo || "").trim().toUpperCase();
      const pId = (v.rawProposal.cer_proposal_id || "").trim().toUpperCase();
      if (!pNo) return false;
      return (dNo === pNo || dTitle === pNo) && pNo !== pId;
    });
    if (explicitNoVer) {
      result[explicitNoVer.id].push(d);
      return;
    }

    // 2. Direct 'version' column matching (e.g. 'V1', 'V2', '1', '2')
    if (rawV) {
      const matchedVer = versionEntries.find((v) => {
        const vExpected = `V${v.serialNo}`.toUpperCase();
        const vNumExpected = String(v.serialNo);
        return rawV === vExpected || rawV === vNumExpected;
      });

      if (matchedVer) {
        result[matchedVer.id].push(d);
        return;
      }

      if (rawV.startsWith("V")) {
        const tagNum = parseInt(rawV.substring(1), 10);
        const maxSerial = Math.max(...versionEntries.map((v) => v.serialNo), 1);
        if (tagNum >= maxSerial) {
          result[currentVer.id].push(d);
          return;
        }
      }
    }

    unassignedDecisions.push(d);
  });

  if (unassignedDecisions.length === 0) {
    return result;
  }

  // 3. Fallback for untagged / unversioned decisions:
  // Route decisions across versions sequentially:
  // - A Send Back and its subsequent L1 re-trigger stay within the same version cycle (as an iteration).
  // - A completed approval cycle (reaches Level 4 or higher) closes that historical version.
  // - A new L1 approval after a completed cycle begins the next version.
  // - Never moves or steals decisions between partitions.
  unassignedDecisions.forEach((d) => {
    let assigned = false;

    for (const hist of historicalVersAsc) {
      const histDecs = result[hist.id];

      if (histDecs.length > 0) {
        const lastDec = histDecs[histDecs.length - 1];
        const lastWasSendBack = isSendBackDecision(lastDec.decision);
        const maxLevelInHist = Math.max(...histDecs.map((hd) => hd.level_id || (hd as any).levelId || 0));

        // Rule A: Next L1 decision after a completed cycle begins the next version
        // (If previous decision was a Send Back, this L1 remains an iteration in the same version)
        if ((d.level_id === 1 || (d as any).levelId === 1) && maxLevelInHist >= 2 && !lastWasSendBack) {
          continue; // hist cycle is closed, move to next version
        }

        // Rule B: Completed approval cycle closure
        // If hist reached Level 4 or higher with an Approved decision, and incoming decision drops down in level without a send back:
        const lastDecUpper = (lastDec.decision || "").trim().toUpperCase();
        if (maxLevelInHist >= 4 && lastDecUpper === "APPROVED" && d.level_id <= maxLevelInHist && !lastWasSendBack) {
          continue; // hist is fully approved, move to next version
        }
      }

      result[hist.id].push(d);
      assigned = true;
      break;
    }

    if (!assigned) {
      result[currentVer.id].push(d);
    }
  });

  // Ensure decisions inside each partition are strictly chronologically sorted
  versionEntries.forEach((v) => {
    result[v.id].sort((a, b) => {
      const tA = new Date((a as any).decision_date || (a as any).decidedAt || a.timestamp || (a as any).Created || 0).getTime();
      const tB = new Date((b as any).decision_date || (b as any).decidedAt || b.timestamp || (b as any).Created || 0).getTime();
      return tA - tB;
    });
  });

  return result;
}

export interface IViewingCommentsData {
  stageName: string;
  levelBadge: string;
  statusText: string;
  updatedBy: string;
  dateTime: string;
  remarks: string;
}

/**
 * What: Modal dialog rendering versioned Status & Approval History timelines across Active and Archived CER cycles.
 * Why: Fetches SBU-scoped live workflow levels and historical revisions so Pending and Not Started stages show current approver names.
 * When: Opened from View CER (`Status History`) or My Proposals rows.
 * Created By / Modified By: Shiven Pandit
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export const StatusHistoryModal: React.FC<IStatusHistoryModalProps> = ({
  isOpen,
  onClose,
  proposal,
  levels: propLevels,
  decisions: initialDecisions,
  dataService,
  historyProposals: propHistoryProposals,
}) => {
  const [historyList, setHistoryList] = useState<ICERProposal[]>(propHistoryProposals || []);
  const [workflowLevels, setWorkflowLevels] = useState<IWorkflowLevel[]>(propLevels || []);
  const [selectedVersionId, setSelectedVersionId] = useState<string>("CURRENT");
  const [versionDecisionsMap, setVersionDecisionsMap] = useState<Record<string, IApprovalDecision[]>>({});
  const [isLoadingDecisions, setIsLoadingDecisions] = useState(false);
  const [isLoadingHistory, setIsLoadingHistory] = useState(false);
  const [viewingComments, setViewingComments] = useState<IViewingCommentsData | null>(null);

  const permanentCerId = proposal?.cer_proposal_id || proposal?.cerprno || "—";

  // Lock background scrolling across SharePoint page containers while modal is open
  useModalScrollLock(isOpen);

  // Handle ESC key to close
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (viewingComments) {
          setViewingComments(null);
        } else {
          onClose();
        }
      }
    };
    if (isOpen) {
      window.addEventListener("keydown", handleKeyDown);
    }
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose, viewingComments]);

  // Load historical proposal snapshots if not supplied via props
  useEffect(() => {
    if (!isOpen || !proposal) return;
    if (propHistoryProposals && propHistoryProposals.length > 0) {
      setHistoryList(propHistoryProposals);
      return;
    }

    let isMounted = true;
    const fetchHistory = async () => {
      setIsLoadingHistory(true);
      try {
        const hist = await dataService.getProposalHistory(permanentCerId);
        if (isMounted) {
          setHistoryList(hist || []);
        }
      } catch (err) {
        console.warn("[StatusHistoryModal] Error fetching proposal history:", err);
      } finally {
        if (isMounted) setIsLoadingHistory(false);
      }
    };

    fetchHistory().catch((e) => console.error(e));

    return () => {
      isMounted = false;
    };
  }, [isOpen, proposal, permanentCerId, propHistoryProposals, dataService]);

  // Load workflow levels live from CERRoleMatrix when modal opens
  useEffect(() => {
    if (propLevels && propLevels.length > 0) {
      setWorkflowLevels(propLevels);
    }
    if (!isOpen || !proposal || !proposal.sbu) return;

    let isMounted = true;
    dataService
      .getWorkflowLevels(proposal.sbu, true)
      .then((lvls) => {
        if (isMounted && lvls && lvls.length > 0) {
          setWorkflowLevels(lvls);
        }
      })
      .catch((err) => {
        console.warn("[StatusHistoryModal] Error fetching workflow levels for assignee:", err);
      });

    return () => {
      isMounted = false;
    };
  }, [isOpen, proposal, propLevels, dataService]);

  // Build sorted version entries (Current + Historical Snapshots, newest first)
  const versionEntries: IProposalVersionEntry[] = useMemo(() => {
    if (!proposal) return [];

    const sortedHist = [...historyList].sort((a, b) => {
      const dateA = new Date(a.modified_date || a.created_date || 0).getTime();
      const dateB = new Date(b.modified_date || b.created_date || 0).getTime();
      return dateB - dateA;
    });

    const totalVersions = sortedHist.length + 1;
    const entries: IProposalVersionEntry[] = [];

    // Current version at top (Serial No. = totalVersions)
    entries.push({
      id: "CURRENT",
      serialNo: totalVersions,
      versionLabel: `v${totalVersions} Active`,
      isCurrent: true,
      proposalNo: proposal.proposal_no || proposal.cerprno,
      status: proposal.status,
      amount: proposal.amount || 0,
      currency: proposal.currency || "USD",
      dateStr: formatVersionDate(proposal.modified_date || proposal.created_date),
      rawProposal: proposal,
    });

    // Historical versions
    sortedHist.forEach((hp, idx) => {
      const serialNo = totalVersions - 1 - idx;
      const vId = hp.id ? `HIST_${hp.id}` : `HIST_${hp.proposal_no || hp.cerprno || "rev"}_${idx}`;
      entries.push({
        id: vId,
        serialNo,
        versionLabel: `v${serialNo} Snapshot`,
        isCurrent: false,
        proposalNo: hp.proposal_no || hp.cerprno,
        status: hp.status || "Approved",
        amount: hp.amount || 0,
        currency: hp.currency || "USD",
        dateStr: formatVersionDate(hp.modified_date || hp.created_date),
        rawProposal: hp,
      });
    });

    return entries;
  }, [proposal, historyList]);

  // Active selected version entry
  const selectedVersion = useMemo(() => {
    return versionEntries.find((v) => v.id === selectedVersionId) || versionEntries[0];
  }, [versionEntries, selectedVersionId]);

  // Check if version entries have distinct proposal numbers
  const hasDistinctProposalNos = useMemo(() => {
    return new Set(versionEntries.map((v) => (v.proposalNo || "").trim().toUpperCase())).size > 1;
  }, [versionEntries]);

  // Unified decision loading across the entire CER lifecycle
  useEffect(() => {
    if (!isOpen || !proposal) return;

    let isMounted = true;
    const loadAllDecisions = async () => {
      setIsLoadingDecisions(true);
      try {
        // Query root permanent CER ID to fetch all decisions across all cycles
        const queryPromises: Array<Promise<IApprovalDecision[]>> = [
          dataService.getApprovalDecisions(permanentCerId, true),
        ];

        // Also query current proposal_no if distinct
        if (proposal.proposal_no && proposal.proposal_no !== permanentCerId) {
          queryPromises.push(dataService.getApprovalDecisions(proposal.proposal_no, true));
        }

        // Query historical proposal numbers if distinct
        historyList.forEach((hp) => {
          if (hp.proposal_no && hp.proposal_no !== permanentCerId) {
            queryPromises.push(dataService.getApprovalDecisions(hp.proposal_no, true));
          }
        });

        const results = await Promise.all(queryPromises);
        const combined: IApprovalDecision[] = [];
        const seenKeys = new Set<string>();

        results.forEach((list) => {
          (list || []).forEach((d) => {
            const key = d.id || `${d.level_id}_${(d as any).decision_date || d.timestamp}_${d.approver_name}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              combined.push(d);
            }
          });
        });

        // Also include initialDecisions if provided
        if (initialDecisions && initialDecisions.length > 0) {
          initialDecisions.forEach((d) => {
            const key = d.id || `${d.level_id}_${(d as any).decision_date || d.timestamp}_${d.approver_name}`;
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              combined.push(d);
            }
          });
        }

        // Partition decisions accurately across all versions
        const partitioned = partitionDecisionsByVersion(combined, versionEntries);

        if (isMounted) {
          setVersionDecisionsMap(partitioned);
        }
      } catch (err) {
        console.warn("[StatusHistoryModal] Error querying unified approval decisions:", err);
      } finally {
        if (isMounted) setIsLoadingDecisions(false);
      }
    };

    loadAllDecisions().catch((e) => console.error(e));

    return () => {
      isMounted = false;
    };
  }, [isOpen, permanentCerId, proposal, historyList, versionEntries, dataService, initialDecisions]);

  if (!isOpen || !proposal) return null;

  // Retrieve decisions for the selected version and split into iterations
  const versionDecisions = (selectedVersion && versionDecisionsMap[selectedVersion.id]) || [];
  const iterations = splitDecisionsIntoIterations(versionDecisions, selectedVersion.isCurrent, selectedVersion.rawProposal);

  // Active iteration (top table) and prior iterations (lower tables)
  const activeIteration = iterations[iterations.length - 1];
  const priorIterations = iterations.slice(0, -1).reverse();

  // Active table rows
  const activeRows = buildTableRowsForIteration(activeIteration, selectedVersion, workflowLevels);

  // Summary Metrics calculations based strictly on the active iteration
  const totalLevels = 6;
  const approvedLevelsCount = activeRows.filter((r) => r.statusText === "Approved").length;

  let currentPendingStageText = "All Approved";
  if (selectedVersion.isCurrent) {
    const status = selectedVersion.status;
    if (status === "In Approval") {
      const currLvl = selectedVersion.rawProposal.current_level || 1;
      const stageName = FIXED_APPROVAL_STAGES.find((s) => s.level === currLvl)?.name || "Approver";
      const displayStageName = stageName === "Project Owner" ? "CER Owner" : stageName;
      currentPendingStageText = `L${currLvl} - ${displayStageName}`;
    } else if (status === "Send Back" || status === "Revised" || status === "Sent Back") {
      currentPendingStageText = "Initiator (Rework)";
    } else if (status === "Draft") {
      currentPendingStageText = "Initiator (Draft)";
    } else if (status === "Rejected") {
      currentPendingStageText = "Rejected";
    } else if (status === "Approved") {
      currentPendingStageText = "All Approved";
    }
  } else {
    currentPendingStageText = "All Approved";
  }

  const sanctionAmountFormatted = `${selectedVersion.currency} ${selectedVersion.amount.toLocaleString()}`;

  // Helper to render standard status badge
  const renderStatusBadge = (statusText: string) => {
    switch (statusText) {
      case "Approved":
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs sm:text-[13px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200 shadow-2xs">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            <span>Approved</span>
          </span>
        );
      case "Send Back":
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs sm:text-[13px] font-semibold bg-amber-50 text-amber-700 border border-amber-200 shadow-2xs">
            <RotateCcw className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            <span>Send Back</span>
          </span>
        );
      case "Rejected":
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs sm:text-[13px] font-semibold bg-rose-50 text-rose-700 border border-rose-200 shadow-2xs">
            <XCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
            <span>Rejected</span>
          </span>
        );
      case "Pending":
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs sm:text-[13px] font-semibold bg-blue-50 text-blue-700 border border-blue-200 shadow-2xs">
            <Clock className="w-3.5 h-3.5 text-blue-600 shrink-0" />
            <span>Pending</span>
          </span>
        );
      case "Not Started":
      default:
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs sm:text-[13px] font-semibold bg-slate-100 text-slate-600 border border-slate-200 shadow-2xs">
            <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
            <span>Not Started</span>
          </span>
        );
    }
  };

  // Helper to render a table row
  const renderTableRow = (row: ITableRowData) => {
    const { stage, statusText, updatedBy, dateTime, remarks } = row;
    return (
      <tr key={stage.level} className="hover:bg-slate-50/70 transition-colors">
        {/* Column 1: Level */}
        <td className="py-3 px-3.5 font-bold">
          <span className="inline-block px-2.5 py-0.5 rounded-md font-mono text-xs sm:text-[13px] font-bold bg-[#012964]/10 text-[#012964] border border-[#012964]/20">
            {stage.levelBadge}
          </span>
        </td>

        {/* Column 2: Level Name */}
        <td className="py-3 px-3.5">
          <span className="font-bold text-slate-900 text-sm">
            {stage.name === "Project Owner" ? "CER Owner" : stage.name}
          </span>
        </td>

        {/* Column 3: Status */}
        <td className="py-3 px-3.5">
          {renderStatusBadge(statusText)}
        </td>

        {/* Column 4: Action By */}
        <td className="py-3 px-3.5">
          {updatedBy !== "—" ? (
            <span className="font-semibold text-slate-800 text-sm">
              {updatedBy}
            </span>
          ) : (
            <span className="text-slate-400 font-medium text-sm">—</span>
          )}
        </td>

        {/* Column 5: Date & Time */}
        <td className="py-3 px-3.5">
          {dateTime !== "—" ? (
            <span className="font-medium text-slate-700 text-xs sm:text-[13px] whitespace-nowrap">
              {dateTime}
            </span>
          ) : (
            <span className="text-slate-400 font-medium text-sm">—</span>
          )}
        </td>

        {/* Column 6: Comments */}
        <td className="py-3 px-3.5 text-center">
          {remarks ? (
            <button
              type="button"
              onClick={() =>
                setViewingComments({
                  stageName: stage.name,
                  levelBadge: stage.levelBadge,
                  statusText,
                  updatedBy,
                  dateTime,
                  remarks,
                })
              }
              className="inline-flex items-center justify-center p-2 rounded-lg text-[#012964] hover:bg-[#012964]/10 transition-colors border border-[#012964]/20 shadow-2xs group cursor-pointer"
              title="View Reviewer Comments & Justification"
              aria-label={`View comments from ${updatedBy}`}
            >
              <MessageSquare className="w-4 h-4 text-[#012964] group-hover:scale-110 transition-transform" />
            </button>
          ) : (
            <span className="text-slate-300 font-medium text-sm select-none">—</span>
          )}
        </td>
      </tr>
    );
  };

  // Helper to render a mobile card row (< md)
  const renderMobileStageCard = (row: ITableRowData) => {
    const { stage, statusText, updatedBy, dateTime, remarks } = row;
    return (
      <div key={`m-card-${stage.level}`} className="p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="inline-block px-2 py-0.5 rounded-md font-mono text-xs font-bold bg-[#012964]/10 text-[#012964] border border-[#012964]/20">
              {stage.levelBadge}
            </span>
            <span className="font-bold text-slate-900 text-sm">
              {stage.name === "Project Owner" ? "CER Owner" : stage.name}
            </span>
          </div>
          <div>{renderStatusBadge(statusText)}</div>
        </div>

        <div className="grid grid-cols-2 gap-2 text-xs pt-1 border-t border-slate-100">
          <div>
            <span className="text-[11px] text-slate-400 font-semibold uppercase block">Action By</span>
            <span className="font-medium text-slate-800 text-xs">
              {updatedBy || "—"}
            </span>
          </div>
          <div>
            <span className="text-[11px] text-slate-400 font-semibold uppercase block">Date & Time</span>
            <span className="font-medium text-slate-800 text-xs">
              {dateTime || "—"}
            </span>
          </div>
        </div>

        {remarks && remarks !== "—" && remarks.trim() !== "" && (
          <div className="bg-slate-50 p-2.5 rounded-lg border border-slate-200/70 text-xs text-slate-700">
            <span className="text-[10px] text-slate-400 uppercase font-bold block mb-0.5">Comments</span>
            <p className="italic leading-relaxed">{remarks}</p>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="cer-display-scope fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-5 bg-slate-900/60 backdrop-blur-xs overscroll-contain animate-fade-in"
      style={{ overscrollBehavior: "contain" }}
      onWheel={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
        }
      }}
    >
      <div
        className="relative w-full max-w-6xl 2xl:max-w-7xl bg-white rounded-2xl shadow-elevated border border-slate-200 overflow-hidden flex flex-col max-h-[95vh] sm:max-h-[92vh] min-h-0 sm:min-h-[580px] overscroll-contain"
        style={{ overscrollBehavior: "contain" }}
      >
        {/* Top Header - White Background matching Proposal History */}
        <div className="flex items-center justify-between px-4 sm:px-5 py-3 sm:py-3.5 border-b border-slate-200 bg-white shrink-0 gap-3">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <div className="p-1.5 sm:p-2 rounded-xl bg-[#012964]/10 border border-[#012964]/20 text-[#012964] shrink-0">
              <History className="w-4 h-4 sm:w-5 sm:h-5 text-[#012964]" />
            </div>
            <h2 className="text-base sm:text-xl font-bold text-slate-900 tracking-tight truncate">
              Status & Approval History ({permanentCerId})
            </h2>
          </div>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {isLoadingDecisions && (
              <div className="flex items-center gap-1.5 text-xs text-slate-500 mr-1">
                <div className="w-3.5 h-3.5 border-2 border-[#012964] border-t-transparent rounded-full animate-spin" />
                <span>Updating...</span>
              </div>
            )}
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
              title="Close modal"
              aria-label="Close modal"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Master-Detail Two-Panel Container */}
        <div className="flex flex-col md:flex-row flex-1 min-h-0 overflow-hidden">
          {/* ========================================================================================= */}
          {/* LEFT PANEL (~30% width): Proposal Versions Selector */}
          {/* ========================================================================================= */}
          <div className="w-full md:w-[32%] lg:w-[30%] shrink-0 border-b md:border-b-0 md:border-r border-slate-200 bg-slate-50/70 flex flex-col overflow-hidden max-h-36 sm:max-h-48 md:max-h-none">
            {/* Sidebar Title */}
            <div className="px-4 py-3 bg-slate-100/80 border-b border-slate-200 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2">
                <FileText className="w-4 h-4 text-[#012964]" />
                <span className="font-bold text-slate-800 text-sm tracking-tight">
                  Proposal Versions
                </span>
              </div>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-white text-slate-700 border border-slate-200 shadow-2xs">
                {versionEntries.length} {versionEntries.length === 1 ? "Version" : "Versions"}
              </span>
            </div>

            {/* Version Cards Scrollable List */}
            <div
              className="flex-1 overflow-y-auto p-3 space-y-2.5 overscroll-contain cer-modal-scrollable"
              style={{ overscrollBehavior: "contain" }}
            >
              {isLoadingHistory && versionEntries.length <= 1 ? (
                <div className="py-8 text-center text-slate-500 text-sm space-y-2">
                  <div className="w-5 h-5 border-2 border-[#012964] border-t-transparent rounded-full animate-spin mx-auto" />
                  <p className="font-medium">Loading versions...</p>
                </div>
              ) : null}

              {versionEntries.map((ver) => {
                const isSelected = selectedVersion.id === ver.id;

                return (
                  <div
                    key={ver.id}
                    onClick={() => setSelectedVersionId(ver.id)}
                    className={`p-3.5 rounded-xl transition-all cursor-pointer relative ${
                      isSelected
                        ? "bg-white border-2 border-[#012964] shadow-xs ring-1 ring-[#012964]/10"
                        : "bg-white/90 hover:bg-white border border-slate-200/90 hover:border-slate-300 shadow-2xs"
                    }`}
                  >
                    {/* Top Header: Version & Status */}
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span
                          className={`text-xs sm:text-[13px] font-bold px-2.5 py-0.5 rounded-md ${
                            isSelected
                              ? "bg-[#012964] text-white"
                              : "bg-slate-100 text-slate-700 border border-slate-200"
                          }`}
                        >
                          V{ver.serialNo}
                        </span>
                        <span
                          className={`text-xs font-semibold px-2 py-0.5 rounded border ${
                            ver.isCurrent
                              ? "bg-blue-50 text-blue-700 border-blue-200"
                              : "bg-slate-100 text-slate-600 border-slate-200"
                          }`}
                        >
                          {ver.isCurrent ? "Active Cycle" : "Archived"}
                        </span>
                      </div>
                      <StatusBadge status={ver.status} size="sm" />
                    </div>

                    {/* Proposal No Reference */}
                    <div className="flex items-center justify-between gap-2 mt-1">
                      <span className="font-mono font-bold text-sm sm:text-[15px] text-[#012964]">
                        {ver.proposalNo}
                      </span>
                    </div>

                    {/* Metadata: Amount & Date */}
                    <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between text-xs sm:text-[13px] text-slate-600">
                      <span className="font-bold text-slate-900">
                        {ver.currency} {ver.amount.toLocaleString()}
                      </span>
                      <span className="text-xs text-slate-500 font-medium">
                        {ver.dateStr}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* ========================================================================================= */}
          {/* RIGHT PANEL (~70% width): Summary Cards & Multi-Iteration Tables */}
          {/* ========================================================================================= */}
          <div
            className="flex-1 flex flex-col overflow-y-auto bg-white p-3.5 sm:p-5 lg:p-6 space-y-3.5 sm:space-y-5 min-w-0 overscroll-contain cer-modal-scrollable"
            style={{ overscrollBehavior: "contain" }}
          >
            {/* 4 Compact Summary Cards */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3 shrink-0">
              {/* Card 1: Total Approval Levels */}
              <div className="bg-slate-50 border border-slate-200/90 rounded-xl p-3.5 flex flex-col justify-between">
                <span className="text-xs sm:text-[13px] uppercase font-bold text-slate-500 tracking-wider">
                  Total Approval Levels
                </span>
                <div className="flex items-baseline gap-1.5 mt-1.5">
                  <span className="text-2xl font-extrabold text-slate-900 leading-none">
                    {totalLevels}
                  </span>
                  <span className="text-xs sm:text-[13px] font-semibold text-slate-500">
                    Fixed Stages
                  </span>
                </div>
              </div>

              {/* Card 2: Approved Levels */}
              <div className="bg-emerald-50/50 border border-emerald-200/80 rounded-xl p-3.5 flex flex-col justify-between">
                <span className="text-xs sm:text-[13px] uppercase font-bold text-emerald-800 tracking-wider">
                  Approved Levels
                </span>
                <div className="flex items-baseline gap-1.5 mt-1.5">
                  <span className="text-2xl font-extrabold text-emerald-700 leading-none">
                    {approvedLevelsCount}
                  </span>
                  <span className="text-xs sm:text-[13px] font-semibold text-emerald-700">
                    of {totalLevels} Stages
                  </span>
                </div>
              </div>

              {/* Card 3: Current / Pending Level */}
              <div className="bg-slate-50 border border-slate-200/90 rounded-xl p-3.5 flex flex-col justify-between min-w-0">
                <span className="text-xs sm:text-[13px] uppercase font-bold text-slate-500 tracking-wider">
                  Current / Pending Level
                </span>
                <div className="mt-1.5">
                  <span className="text-sm sm:text-base font-bold text-[#012964] leading-tight block truncate" title={currentPendingStageText}>
                    {currentPendingStageText}
                  </span>
                </div>
              </div>

              {/* Card 4: Sanction Amount */}
              <div className="bg-slate-50 border border-slate-200/90 rounded-xl p-3.5 flex flex-col justify-between">
                <span className="text-xs sm:text-[13px] uppercase font-bold text-slate-500 tracking-wider">
                  Sanction Amount
                </span>
                <div className="mt-1.5">
                  <span className="text-lg sm:text-xl font-extrabold text-slate-900 leading-tight block truncate">
                    {sanctionAmountFormatted}
                  </span>
                </div>
              </div>
            </div>

            {/* UNIFIED APPROVAL HISTORY BOX (Contains Active Iteration + All Prior Iterations in One Box) */}
            <div className="bg-white rounded-xl border border-slate-200 shadow-2xs overflow-hidden flex flex-col shrink-0">
              {/* Active Iteration Sub-Header Banner */}
              {activeIteration.isRejected ? (
                <div className="px-4 py-3 bg-rose-50/80 border-b border-rose-200/80 flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <XCircle className="w-4 h-4 text-rose-700 shrink-0" />
                    <span className="font-bold text-xs sm:text-[13px] text-rose-950 uppercase tracking-wider">
                      {iterations.length > 1
                        ? `Active Workflow Cycle (Iteration ${activeIteration.iterationIndex}) — Rejected at Level ${activeIteration.rejectedLevel} (${activeIteration.rejectedStageName})`
                        : `Workflow Rejected at Level ${activeIteration.rejectedLevel} (${activeIteration.rejectedStageName})`}
                    </span>
                  </div>
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-rose-100 text-rose-800 border border-rose-300 shrink-0">
                    Rejected
                  </span>
                </div>
              ) : activeIteration.isSentBack ? (
                <div className="px-4 py-3 bg-amber-50/80 border-b border-amber-200/80 flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <RotateCcw className="w-4 h-4 text-amber-700 shrink-0" />
                    <span className="font-bold text-xs sm:text-[13px] text-amber-950 uppercase tracking-wider">
                      {iterations.length > 1
                        ? `Active Workflow Cycle (Iteration ${activeIteration.iterationIndex}) — Send Back at Level ${activeIteration.sentBackLevel} (${activeIteration.sentBackStageName})`
                        : `Workflow Send Back at Level ${activeIteration.sentBackLevel} (${activeIteration.sentBackStageName})`}
                    </span>
                  </div>
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-100 text-amber-800 border border-amber-300 shrink-0">
                    Send Back for Revision
                  </span>
                </div>
              ) : !selectedVersion.isCurrent && selectedVersion.status === "Approved" ? (
                <div className="px-4 py-2.5 bg-emerald-50/70 border-b border-emerald-200/80 flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                    <span className="font-bold text-xs sm:text-[13px] text-emerald-950 uppercase tracking-wider">
                      Approved Proposal Snapshot
                    </span>
                  </div>
                  <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 border border-emerald-300 shrink-0">
                    All Approved
                  </span>
                </div>
              ) : priorIterations.length > 0 ? (
                <div className="px-4 py-2.5 bg-slate-100/70 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-emerald-200 animate-pulse shrink-0" />
                    <span className="text-xs sm:text-[13px] font-bold text-slate-800 uppercase tracking-wide">
                      Active Workflow Cycle (Iteration {activeIteration.iterationIndex})
                    </span>
                  </div>
                  <span className="text-xs font-medium text-slate-600">
                    Current Status: <strong className="font-semibold text-slate-900">{selectedVersion.status}</strong>
                  </span>
                </div>
              ) : (
                <div className="px-4 py-2.5 bg-slate-100/70 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <span className="w-2 h-2 rounded-full bg-emerald-500 ring-2 ring-emerald-200 animate-pulse shrink-0" />
                    <span className="text-xs sm:text-[13px] font-bold text-slate-800 uppercase tracking-wide">
                      Active Workflow Cycle
                    </span>
                  </div>
                  <span className="text-xs font-medium text-slate-600">
                    Current Status: <strong className="font-semibold text-slate-900">{selectedVersion.status}</strong>
                  </span>
                </div>
              )}

              {/* Active Iteration Mobile Card View (< md) */}
              <div className="md:hidden divide-y divide-slate-100">
                {activeRows.map((row) => renderMobileStageCard(row))}
              </div>

              {/* Active Iteration Desktop Table (>= md) */}
              <div className="hidden md:block overflow-x-auto overflow-y-hidden">
                <table className="w-full text-left border-collapse text-sm">
                  <thead>
                    <tr
                      className={
                        activeIteration.isRejected
                          ? "bg-rose-50/40 border-b border-rose-100 text-slate-700 font-bold uppercase text-xs sm:text-[13px] tracking-wider"
                          : activeIteration.isSentBack
                          ? "bg-amber-50/40 border-b border-amber-100 text-slate-700 font-bold uppercase text-xs sm:text-[13px] tracking-wider"
                          : "bg-slate-100/80 border-b border-slate-200 text-slate-700 font-bold uppercase text-xs sm:text-[13px] tracking-wider"
                      }
                    >
                      <th className="py-3 px-3.5 w-16">Level</th>
                      <th className="py-3 px-3.5 w-52">Level Name</th>
                      <th className="py-3 px-3.5 w-40">Status</th>
                      <th className="py-3 px-3.5">Action By</th>
                      <th className="py-3 px-3.5 w-48">Date & Time</th>
                      <th className="py-3 px-3.5 w-28 text-center">Comments</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {activeRows.map((row) => renderTableRow(row))}
                  </tbody>
                </table>
              </div>

              {/* Prior Iteration Tables inside the same unified box */}
              {priorIterations.map((iter) => {
                const iterRows = buildTableRowsForIteration(iter, selectedVersion, workflowLevels);
                const isIterRejected = iter.isRejected;

                return (
                  <div
                    key={`prior-iter-${iter.iterationIndex}`}
                    className={isIterRejected ? "border-t-2 border-rose-200/90" : "border-t-2 border-amber-200/90"}
                  >
                    {/* Prior Iteration Divider Header */}
                    <div
                      className={`px-4 py-3 border-b flex items-center justify-between flex-wrap gap-2 ${
                        isIterRejected
                          ? "bg-rose-50/80 border-rose-200/80"
                          : "bg-amber-50/80 border-amber-200/80"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        {isIterRejected ? (
                          <XCircle className="w-4 h-4 text-rose-700 shrink-0" />
                        ) : (
                          <RotateCcw className="w-4 h-4 text-amber-700 shrink-0" />
                        )}
                        <span
                          className={`font-bold text-xs sm:text-[13px] uppercase tracking-wider ${
                            isIterRejected ? "text-rose-950" : "text-amber-950"
                          }`}
                        >
                          {isIterRejected
                            ? `Prior Iteration ${iter.iterationIndex} — Rejected at Level ${iter.rejectedLevel} (${iter.rejectedStageName})`
                            : `Prior Iteration ${iter.iterationIndex} — Send Back at Level ${iter.sentBackLevel} (${iter.sentBackStageName})`}
                        </span>
                      </div>
                      <span
                        className={`px-2.5 py-0.5 rounded-full text-xs font-bold border shrink-0 ${
                          isIterRejected
                            ? "bg-rose-100 text-rose-800 border-rose-300"
                            : "bg-amber-100 text-amber-800 border-amber-300"
                        }`}
                      >
                        {isIterRejected ? "Rejected" : "Send Back for Revision"}
                      </span>
                    </div>

                    {/* Prior Iteration Mobile Card View (< md) */}
                    <div className="md:hidden divide-y divide-slate-100">
                      {iterRows.map((row) => renderMobileStageCard(row))}
                    </div>

                    {/* Prior Iteration Desktop Table (>= md) */}
                    <div className="hidden md:block overflow-x-auto overflow-y-hidden">
                      <table className="w-full text-left border-collapse text-sm">
                        <thead>
                          <tr
                            className={`border-b text-slate-700 font-bold uppercase text-xs sm:text-[13px] tracking-wider ${
                              isIterRejected
                                ? "bg-rose-50/40 border-rose-100"
                                : "bg-amber-50/40 border-amber-100"
                            }`}
                          >
                            <th className="py-3 px-3.5 w-16">Level</th>
                            <th className="py-3 px-3.5 w-52">Level Name</th>
                            <th className="py-3 px-3.5 w-40">Status</th>
                            <th className="py-3 px-3.5">Action By</th>
                            <th className="py-3 px-3.5 w-48">Date & Time</th>
                            <th className="py-3 px-3.5 w-28 text-center">Comments</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {iterRows.map((row) => renderTableRow(row))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Reviewer Comments & Justification Modal Popup */}
      {viewingComments && (
        <div
          className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs overscroll-contain animate-fade-in"
          style={{ overscrollBehavior: "contain" }}
          onClick={() => setViewingComments(null)}
          onWheel={(e) => {
            if (e.target === e.currentTarget) {
              e.preventDefault();
            }
          }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="reviewer-comments-title"
        >
          <div
            className="relative w-full max-w-lg bg-white rounded-2xl shadow-elevated border border-slate-200 overflow-hidden flex flex-col overscroll-contain animate-scale-up"
            style={{ overscrollBehavior: "contain" }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 bg-white">
              <div className="flex items-center gap-3 min-w-0">
                <div className="p-2 rounded-xl bg-[#012964]/10 border border-[#012964]/20 text-[#012964] shrink-0">
                  <MessageSquare className="w-5 h-5 text-[#012964]" />
                </div>
                <div className="min-w-0">
                  <h3 id="reviewer-comments-title" className="text-base font-bold text-slate-900 leading-tight">
                    Reviewer Comments & Justification
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5 font-medium">
                    {viewingComments.levelBadge} • {viewingComments.stageName}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setViewingComments(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors cursor-pointer"
                title="Close"
                aria-label="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 space-y-4">
              {/* Metadata Banner */}
              <div className="grid grid-cols-2 gap-3 bg-slate-50 p-3.5 rounded-xl border border-slate-200/80 text-xs">
                <div>
                  <span className="font-semibold text-slate-500 uppercase tracking-wider block mb-1">
                    Decision Status
                  </span>
                  <div>{renderStatusBadge(viewingComments.statusText)}</div>
                </div>
                <div>
                  <span className="font-semibold text-slate-500 uppercase tracking-wider block mb-1">
                    Date & Time
                  </span>
                  <span className="font-semibold text-slate-800 text-[13px]">
                    {viewingComments.dateTime}
                  </span>
                </div>
                <div className="col-span-2 pt-2 border-t border-slate-200/60">
                  <span className="font-semibold text-slate-500 uppercase tracking-wider block mb-0.5">
                    Action By
                  </span>
                  <span className="font-bold text-slate-900 text-sm">
                    {viewingComments.updatedBy}
                  </span>
                </div>
              </div>

              {/* Justification Text Area */}
              <div>
                <label className="text-xs uppercase font-bold text-slate-700 tracking-wider block mb-1.5">
                  Comments & Justification
                </label>
                <div className="bg-slate-50/80 border border-slate-200 rounded-xl p-4 text-slate-800 text-sm leading-relaxed whitespace-pre-wrap max-h-56 overflow-y-auto font-normal shadow-2xs">
                  {viewingComments.remarks}
                </div>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="flex items-center justify-end px-5 py-3 border-t border-slate-200 bg-slate-50/80">
              <button
                type="button"
                onClick={() => setViewingComments(null)}
                className="px-4 py-2 text-sm font-semibold rounded-xl bg-[#012964] text-white hover:bg-[#001f4d] transition-colors shadow-2xs cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
