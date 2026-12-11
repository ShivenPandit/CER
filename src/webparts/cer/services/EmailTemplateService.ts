/**
 * EmailTemplateService
 * Generates pre-rendered, responsive, branded HTML email bodies and subjects
 * for the CER Management System outbox notifications.
 */

import { ICERProposal } from "../models/CERModel";

const PORTAL_BASE_URL = "https://vedanta.sharepoint.com/sites/CERManagementSystemUAT";
const APP_PAGE_URL = `${PORTAL_BASE_URL}/SitePages/CER.aspx`;

function escapeHtml(text?: string | null): string {
  if (!text) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function formatAmount(amount?: number | null, currency?: string | null): string {
  const curr = currency || "USD";
  const num = amount !== undefined && amount !== null ? Number(amount) : 0;
  return `${curr} ${num.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function renderPortalBanner(): string {
  return `
    <div style="text-align:center; padding:18px 20px; background:#F8FAFC; border-top:1px solid #E2E8F0;">
      <p style="font-size:13px; color:#475569; margin:0 0 10px; font-weight:500;">Access the CER Management Portal</p>
      <a href="${PORTAL_BASE_URL}" target="_blank" style="display:inline-block; padding:8px 22px; background:#FFFFFF; color:#0078D4 !important; font-family:'Segoe UI', Arial, sans-serif; font-size:13px; font-weight:600; text-decoration:none !important; border-radius:5px; border:1px solid #CBD5E1;">
        <span style="color:#0078D4 !important; text-decoration:none !important; font-weight:600;">Open CER Management Portal &rarr;</span>
      </a>
    </div>`;
}

function renderFooter(): string {
  return `
    <div style="background:#F8FAFC; padding:16px 30px; border-top:1px solid #E2E8F0; font-size:12px; color:#64748B; text-align:center; line-height:1.5;">
      Automated workflow notification from Vedanta Enterprise CER Management Portal.
    </div>`;
}

/**
 * Bulletproof email action button compatible with Outlook Desktop, Outlook Web, Office 365 & Mobile.
 * Uses inline styles + table wrapper + inner span to guarantee pure white text without link color override.
 */
function renderActionButton(url: string, label: string, bgColor: string = "#0078D4"): string {
  return `
    <table border="0" cellpadding="0" cellspacing="0" role="presentation" style="margin:26px auto 12px auto; border-collapse:separate;">
      <tr>
        <td align="center" style="border-radius:6px; background-color:${bgColor}; padding:0;">
          <a href="${url}" target="_blank" style="display:inline-block; padding:13px 34px; font-family:'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, Helvetica, Arial, sans-serif; font-size:14px; font-weight:700; color:#FFFFFF !important; text-decoration:none !important; border-radius:6px; background-color:${bgColor}; border:1px solid ${bgColor}; mso-padding-alt:0; text-align:center;">
            <span style="color:#FFFFFF !important; font-weight:700; font-family:'Segoe UI', -apple-system, BlinkMacSystemFont, Roboto, Helvetica, Arial, sans-serif; text-decoration:none !important;">${escapeHtml(label)} &rarr;</span>
          </a>
        </td>
      </tr>
    </table>`;
}

function renderStakeholderGridRows(proposal: ICERProposal): string {
  const owner = proposal.owname || proposal.owner_email || "";
  const initiator = proposal.created_by || proposal.created_by_email || "";
  const ownerEmail = (proposal.owner_email || "").trim().toLowerCase();
  const initiatorEmail = (proposal.created_by_email || "").trim().toLowerCase();
  const isDifferent = (initiator && owner && initiator.toLowerCase() !== owner.toLowerCase()) ||
                      (initiatorEmail && ownerEmail && initiatorEmail !== ownerEmail);

  let rows = `<tr><td class="label">CER Owner:</td><td class="val">${escapeHtml(owner)}</td></tr>`;
  if (isDifferent && initiator) {
    rows += `<tr><td class="label">Initiated By:</td><td class="val">${escapeHtml(initiator)}</td></tr>`;
  }
  return rows;
}

function formatPaybackDisplay(proposal: ICERProposal): string {
  const payable = String(proposal.payable || "").trim();
  const quarters = proposal.payback_quarters ? Number(proposal.payback_quarters) : 0;
  if (payable.toLowerCase() === "non payback" || payable.toLowerCase() === "non-payback") {
    return "Non Payback";
  }
  if (quarters > 0) {
    return `Payback (${quarters} Quarters)`;
  }
  if (payable.toLowerCase() === "payback") {
    return "Payback";
  }
  return payable || "Non Payback";
}

function renderAmountGridRows(
  proposal: ICERProposal,
  options?: { v1Amount?: number; currentVersionTag?: string }
): string {
  const revisionCount = Number(proposal.revision_count) || 0;
  const hasRevisionSuffix = Boolean(proposal.proposal_no && /-r\d+$/i.test(proposal.proposal_no));
  const isPostApproval = revisionCount > 0 || hasRevisionSuffix || options?.v1Amount !== undefined;

  if (isPostApproval) {
    // Determine the version tag for the current revised submission (e.g. V2, V3, V4...)
    let revTag = options?.currentVersionTag;
    if (!revTag) {
      if (proposal.version && /^v\d+$/i.test(proposal.version)) {
        revTag = proposal.version.toUpperCase();
      } else if (revisionCount > 0) {
        revTag = `V${revisionCount + 1}`;
      } else if (hasRevisionSuffix) {
        const match = proposal.proposal_no!.match(/-r(\d+)$/i);
        const rNum = match ? parseInt(match[1], 10) : 1;
        revTag = `V${rNum + 1}`;
      } else {
        revTag = "V2";
      }
    }

    const v1Val =
      options?.v1Amount !== undefined
        ? options.v1Amount
        : (proposal as any).v1_amount !== undefined
        ? Number((proposal as any).v1_amount)
        : (proposal as any).original_amount !== undefined
        ? Number((proposal as any).original_amount)
        : proposal.amount;

    return `
        <tr><td class="label">CER Amount (V1):</td><td class="val">${escapeHtml(formatAmount(v1Val, proposal.currency))}</td></tr>
        <tr><td class="label">REVISED CER Amount (${escapeHtml(revTag)}):</td><td class="val">${escapeHtml(formatAmount(proposal.amount, proposal.currency))}</td></tr>`;
  }

  return `<tr><td class="label">CER Amount:</td><td class="val">${escapeHtml(formatAmount(proposal.amount, proposal.currency))}</td></tr>`;
}

function formatPendingApproverNames(
  proposal: Partial<ICERProposal>,
  pendingApproverNames?: string[] | string
): string {
  const candidates: string[] = [];

  if (Array.isArray(pendingApproverNames)) {
    pendingApproverNames.forEach((n) => {
      if (n) candidates.push(String(n));
    });
  } else if (typeof pendingApproverNames === "string" && pendingApproverNames.trim()) {
    pendingApproverNames.split(/[;,]/).forEach((n) => {
      if (n.trim()) candidates.push(n.trim());
    });
  }

  if (candidates.length === 0 && proposal.pending_with_name) {
    String(proposal.pending_with_name)
      .split(/[;,]/)
      .forEach((n) => {
        if (n.trim()) candidates.push(n.trim());
      });
  }

  const seen = new Set<string>();
  const uniqueNames: string[] = [];
  for (const raw of candidates) {
    const clean = raw.trim();
    if (!clean) continue;
    if (/^project owner\s*\(auto-fetched/i.test(clean)) {
      const ownerFallback = (proposal.owname || proposal.owner_email || "").trim();
      if (ownerFallback) {
        const key = ownerFallback.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          uniqueNames.push(ownerFallback);
        }
      }
      continue;
    }
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      uniqueNames.push(clean);
    }
  }

  return uniqueNames.join(", ");
}

function renderPendingLevelRow(
  levelNumber: number,
  roleTitle: string,
  proposal: Partial<ICERProposal>,
  pendingApproverNames?: string[] | string
): string {
  const approverDisplay = formatPendingApproverNames(proposal, pendingApproverNames);
  return `<tr><td class="label" style="vertical-align:top;">Pending Level:</td><td class="val">Level ${levelNumber} &mdash; ${escapeHtml(roleTitle)}${
    approverDisplay
      ? `<div style="margin-top:4px; font-size:12px; font-weight:500; color:#475569;">Approver(s): ${escapeHtml(approverDisplay)}</div>`
      : ""
  }</td></tr>`;
}

export class EmailTemplateService {
  /**
   * Resolves the primary recipients for proposal confirmation/update notifications (Scenarios 1b, 2b, 3b, 4, 5, 6).
   * Combines the designated CER Owner (owner_email) and the Initiator (created_by_email / fallbackInitiatorEmail).
   * If they are the same person (case-insensitive email match or missing initiator), returns only the owner's email.
   * If they are different persons, returns both semicolon-separated: "owner@company.com; initiator@company.com".
   * What: Resolves deduplicated semicolon-separated recipient addresses for CER stakeholder notifications.
   * When: Called before queuing submission, stage-advancement, sanction, send-back, and rejection notification emails.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-11-07 00:27 IST
   * Last Modified: 2026-12-07 14:33 IST
   */
  public static resolveStakeholderEmails(
    proposal: Partial<ICERProposal>,
    fallbackInitiatorEmail?: string
  ): string {
    const emails: string[] = [];
    const seen = new Set<string>();

    const add = (candidate?: string | null) => {
      if (!candidate) return;
      let clean = String(candidate).trim();
      // Strip claims prefix if present (e.g. i:0#.f|membership|user@company.com)
      clean = clean.replace(/^i:0#\.f\|membership\|/i, "").replace(/^membership\|/i, "").trim();
      if (!clean) return;

      const atIndex = clean.indexOf("@");
      if (atIndex <= 0 || clean.indexOf(".", atIndex) === -1) {
        return;
      }

      const key = clean.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        emails.push(clean);
      }
    };

    // 1. Primary Recipient: CER Owner
    add(proposal.owner_email);

    // 2. Co-Recipient: Initiator
    add(proposal.created_by_email);
    add(fallbackInitiatorEmail);

    // Fallback: Check if created_by itself is formatted as an email address
    if (proposal.created_by && proposal.created_by.indexOf("@") !== -1) {
      add(proposal.created_by);
    }

    return emails.join("; ");
  }

  /**
   * What: Builds a combined greeting salutation addressing both CER Owner and Initiator when they differ.
   * Why: Personalizes lifecycle emails accurately when a coordinator submits a CER on behalf of a Project Owner.
   * When: Called by owner-facing email template builders (`renderSubmissionOwnerEmail`, etc.).
   * Created: 2026-11-07 00:27 IST
   * Last Modified: 2026-12-07 14:33 IST
   */
  public static getStakeholderSalutation(proposal: Partial<ICERProposal>): string {
    const owner = (proposal.owname || "").trim();
    const initiator = (proposal.created_by || "").trim();
    const ownerEmail = (proposal.owner_email || "").trim().toLowerCase();
    const initiatorEmail = (proposal.created_by_email || "").trim().toLowerCase();

    const isSamePerson =
      Boolean(ownerEmail && initiatorEmail && ownerEmail === initiatorEmail) ||
      Boolean(owner && initiator && owner.toLowerCase() === initiator.toLowerCase());

    if (isSamePerson) {
      return owner || initiator || "CER Owner";
    }

    if (owner && initiator) {
      return `${owner} & ${initiator}`;
    }

    return owner || initiator || "CER Owner / Initiator";
  }

  /**
   * What: Template 1 — Renders the HTML Action Required email sent to Level 1 Approver(s) on CER submission or resubmission.
   * Why: Notifies assigned approvers immediately with project metrics, payback info, live pending approver names, and portal deep link.
   * When: Triggered by `createProposal` and `updateProposal` whenever a proposal enters `In Approval` at Stage 1.
   * Created: 2026-11-07 00:27 IST
   * Last Modified: 2026-12-07 14:33 IST
   */
  public static renderSubmissionApproverEmail(
    proposal: ICERProposal,
    roleTitle: string,
    options?: { v1Amount?: number; currentVersionTag?: string; pendingApproverNames?: string[] | string }
  ): { subject: string; body: string } {
    const cerPrId = proposal.cer_proposal_id || proposal.cerprno || "";
    const subject = `[CER Action Required] Proposal ${cerPrId} Pending Level 1 (${roleTitle}) Review`;
    const displayUrl = `${APP_PAGE_URL}#pending-approvals`;

    const body = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; background-color: #F8FAFC; margin: 0; padding: 20px; color: #1E293B; }
    .card { max-width: 650px; background: #FFFFFF; border-radius: 12px; border: 1px solid #E2E8F0; margin: 0 auto; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }
    .header { background: #012964; padding: 22px 30px; color: #FFFFFF; }
    .header h1 { margin: 0; font-size: 19px; font-weight: 700; }
    .header p { margin: 4px 0 0; font-size: 13px; opacity: 0.85; }
    .badge { display: inline-block; padding: 4px 10px; font-size: 11px; font-weight: 700; border-radius: 16px; text-transform: uppercase; margin-bottom: 10px; background: #2563EB; color: #FFFFFF; }
    .content { padding: 28px 30px; line-height: 1.6; font-size: 14px; }
    .grid { width: 100%; border-collapse: collapse; margin: 18px 0; font-size: 13px; }
    .grid td { padding: 8px 12px; border-bottom: 1px solid #F1F5F9; }
    .grid td.label { font-weight: 600; color: #64748B; width: 38%; }
    .grid td.val { font-weight: 700; color: #0F172A; }
    .btn-wrap { text-align: center; margin: 26px 0 10px; }
    .btn { background: #012964; color: #FFFFFF !important; text-decoration: none; padding: 12px 32px; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="badge">Action Required</div>
      <h1>Capital Expenditure Request System</h1>
      <p>Vedanta Limited / Cairn Oil &amp; Gas</p>
    </div>
    <div class="content">
      <p>Dear Approver,</p>
      <p>A Capital Expenditure Proposal has been submitted and is pending your review and decision at <strong>Level 1 (${escapeHtml(roleTitle)})</strong>.</p>
      
      <table class="grid">
        <tr><td class="label">CER Proposal ID:</td><td class="val">${escapeHtml(cerPrId)}</td></tr>
        <tr><td class="label">Project Name:</td><td class="val">${escapeHtml(proposal.pr_name || "")}</td></tr>
        <tr><td class="label">CER Owner:</td><td class="val">${escapeHtml(proposal.owname || proposal.owner_email)}</td></tr>
        ${renderPendingLevelRow(1, roleTitle, proposal, options?.pendingApproverNames)}
        <tr><td class="label">Payback/NonPayback:</td><td class="val">${escapeHtml(formatPaybackDisplay(proposal))}</td></tr>
        ${renderAmountGridRows(proposal, options)}
      </table>

      ${renderActionButton(displayUrl, "Go to Pending Approvals", "#0078D4")}
    </div>
    ${renderPortalBanner()}
    ${renderFooter()}
  </div>
</body>
</html>`;

    return { subject, body };
  }

  /**
   * What: Template 2 — Renders the submission/resubmission confirmation HTML email sent to the CER Owner and Initiator.
   * Why: Confirms successful workflow routing and displays the Pending Level with currently assigned approver names.
   * When: Triggered upon CER submission (`In Approval`) in `createProposal` and `updateProposal`.
   * Created: 2026-11-07 00:27 IST
   * Last Modified: 2026-12-07 14:33 IST
   */
  public static renderSubmissionOwnerEmail(
    proposal: ICERProposal,
    roleTitle: string,
    options?: { pendingApproverNames?: string[] | string }
  ): { subject: string; body: string } {
    const cerPrId = proposal.cer_proposal_id || proposal.cerprno || "";
    const subject = `[CER Submission] Proposal ${cerPrId} Submitted for Approval`;
    const displayUrl = `${APP_PAGE_URL}#display/${encodeURIComponent(cerPrId)}`;

    const body = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; background-color: #F8FAFC; margin: 0; padding: 20px; color: #1E293B; }
    .card { max-width: 650px; background: #FFFFFF; border-radius: 12px; border: 1px solid #E2E8F0; margin: 0 auto; overflow: hidden; }
    .header { background: #012964; padding: 22px 30px; color: #FFFFFF; }
    .header h1 { margin: 0; font-size: 19px; font-weight: 700; }
    .badge { display: inline-block; padding: 4px 10px; font-size: 11px; font-weight: 700; border-radius: 16px; text-transform: uppercase; margin-bottom: 10px; background: #2563EB; color: #FFFFFF; }
    .content { padding: 28px 30px; line-height: 1.6; font-size: 14px; }
    .grid { width: 100%; border-collapse: collapse; margin: 18px 0; font-size: 13px; }
    .grid td { padding: 8px 12px; border-bottom: 1px solid #F1F5F9; }
    .grid td.label { font-weight: 600; color: #64748B; width: 38%; }
    .grid td.val { font-weight: 700; color: #0F172A; }
    .btn-wrap { text-align: center; margin: 26px 0 10px; }
    .btn { background: #012964; color: #FFFFFF !important; text-decoration: none; padding: 12px 32px; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="badge">Workflow Update</div>
      <h1>Capital Expenditure Request System</h1>
      <p>Vedanta Limited / Cairn Oil &amp; Gas</p>
    </div>
    <div class="content">
      <p>Dear ${escapeHtml(EmailTemplateService.getStakeholderSalutation(proposal))},</p>
      <p>Your proposal <strong>${escapeHtml(cerPrId)} (${escapeHtml(proposal.pr_name || "")})</strong> has been successfully submitted and is currently routed to <strong>Level 1 (${escapeHtml(roleTitle)})</strong>.</p>
      
      <table class="grid">
        <tr><td class="label">CER Proposal ID:</td><td class="val">${escapeHtml(cerPrId)}</td></tr>
        <tr><td class="label">Project Name:</td><td class="val">${escapeHtml(proposal.pr_name || "")}</td></tr>
        ${renderStakeholderGridRows(proposal)}
        <tr><td class="label">Current Status:</td><td class="val">In Approval</td></tr>
        ${renderPendingLevelRow(1, roleTitle, proposal, options?.pendingApproverNames)}
      </table>

      ${renderActionButton(displayUrl, "Track Proposal in CER Portal", "#0078D4")}
    </div>
    ${renderPortalBanner()}
    ${renderFooter()}
  </div>
</body>
</html>`;

    return { subject, body };
  }

  /**
   * What: Template 3 — Renders the Action Required HTML email for the next stage approver(s) when a stage advances.
   * Why: Surfaces prior approval context, current financial values, live pending approvers, and deep link to Pending Approvals.
   * When: Triggered in `recordDecision` when an `Approve` action advances a proposal to levels L2–L6.
   * Created: 2026-11-07 00:27 IST
   * Last Modified: 2026-12-07 14:33 IST
   */
  public static renderStageAdvancementApproverEmail(
    proposal: ICERProposal,
    previousApprover: string,
    previousRemarks: string,
    nextLevel: number,
    nextRoleTitle: string,
    options?: { v1Amount?: number; currentVersionTag?: string; pendingApproverNames?: string[] | string }
  ): { subject: string; body: string } {
    const cerPrId = proposal.cer_proposal_id || proposal.cerprno || "";
    const subject = `[CER Action Required] Proposal ${cerPrId} Pending Level ${nextLevel} (${nextRoleTitle}) Review`;
    const displayUrl = `${APP_PAGE_URL}#pending-approvals`;

    const body = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; background-color: #F8FAFC; margin: 0; padding: 20px; color: #1E293B; }
    .card { max-width: 650px; background: #FFFFFF; border-radius: 12px; border: 1px solid #E2E8F0; margin: 0 auto; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); }
    .header { background: #012964; padding: 22px 30px; color: #FFFFFF; }
    .header h1 { margin: 0; font-size: 19px; font-weight: 700; }
    .badge { display: inline-block; padding: 4px 10px; font-size: 11px; font-weight: 700; border-radius: 16px; text-transform: uppercase; margin-bottom: 10px; background: #2563EB; color: #FFFFFF; }
    .content { padding: 28px 30px; line-height: 1.6; font-size: 14px; }
    .quote-box { background: #F1F5F9; border-left: 4px solid #012964; padding: 12px 16px; border-radius: 0 6px 6px 0; font-size: 13px; margin: 16px 0; }
    .grid { width: 100%; border-collapse: collapse; margin: 18px 0; font-size: 13px; }
    .grid td { padding: 8px 12px; border-bottom: 1px solid #F1F5F9; }
    .grid td.label { font-weight: 600; color: #64748B; width: 38%; }
    .grid td.val { font-weight: 700; color: #0F172A; }
    .btn-wrap { text-align: center; margin: 26px 0 10px; }
    .btn { background: #012964; color: #FFFFFF !important; text-decoration: none; padding: 12px 32px; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="badge">Action Required</div>
      <h1>Capital Expenditure Request System</h1>
      <p>Vedanta Limited / Cairn Oil &amp; Gas</p>
    </div>
    <div class="content">
      <p>Dear Approver,</p>
      <p>Proposal <strong>${escapeHtml(cerPrId)}</strong> was approved by <strong>${escapeHtml(previousApprover)}</strong> and has advanced to your queue for review: <strong>Level ${nextLevel} (${escapeHtml(nextRoleTitle)})</strong>.</p>
      
      ${
        previousRemarks
          ? `<div class="quote-box">
              <strong>Previous Approver Remarks:</strong><br>
              "${escapeHtml(previousRemarks)}"
            </div>`
          : ""
      }

      <table class="grid">
        <tr><td class="label">CER Proposal ID:</td><td class="val">${escapeHtml(cerPrId)}</td></tr>
        <tr><td class="label">Project Name:</td><td class="val">${escapeHtml(proposal.pr_name || "")}</td></tr>
        <tr><td class="label">CER Owner:</td><td class="val">${escapeHtml(proposal.owname || proposal.owner_email)}</td></tr>
        ${renderPendingLevelRow(nextLevel, nextRoleTitle, proposal, options?.pendingApproverNames)}
        <tr><td class="label">Payback/NonPayback:</td><td class="val">${escapeHtml(formatPaybackDisplay(proposal))}</td></tr>
        ${renderAmountGridRows(proposal, options)}
      </table>

      ${renderActionButton(displayUrl, "Go to Pending Approvals", "#0078D4")}
    </div>
    ${renderPortalBanner()}
    ${renderFooter()}
  </div>
</body>
</html>`;

    return { subject, body };
  }

  /**
   * What: Template 3b — Renders the stage progress HTML update sent to CER Owner and Initiator as approvals advance.
   * Why: Keeps stakeholders informed of each completed stage and who holds the next pending approval.
   * When: Triggered in `recordDecision` on intermediate `Approve` actions prior to final L6 sanction.
   * Created: 2026-11-07 00:27 IST
   * Last Modified: 2026-12-07 14:33 IST
   */
  public static renderStageAdvancementOwnerEmail(
    proposal: ICERProposal,
    approverName: string,
    approvedLevel: number,
    nextLevel: number,
    nextRoleTitle: string,
    options?: { pendingApproverNames?: string[] | string }
  ): { subject: string; body: string } {
    const cerPrId = proposal.cer_proposal_id || proposal.cerprno || "";
    const subject = `[CER Update] Proposal ${cerPrId} Approved at Level ${approvedLevel}`;
    const displayUrl = `${APP_PAGE_URL}#display/${encodeURIComponent(cerPrId)}`;

    const body = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; background-color: #F8FAFC; margin: 0; padding: 20px; color: #1E293B; }
    .card { max-width: 650px; background: #FFFFFF; border-radius: 12px; border: 1px solid #E2E8F0; margin: 0 auto; overflow: hidden; }
    .header { background: #012964; padding: 22px 30px; color: #FFFFFF; }
    .header h1 { margin: 0; font-size: 19px; font-weight: 700; }
    .badge { display: inline-block; padding: 4px 10px; font-size: 11px; font-weight: 700; border-radius: 16px; text-transform: uppercase; margin-bottom: 10px; background: #16A34A; color: #FFFFFF; }
    .content { padding: 28px 30px; line-height: 1.6; font-size: 14px; }
    .grid { width: 100%; border-collapse: collapse; margin: 18px 0; font-size: 13px; }
    .grid td { padding: 8px 12px; border-bottom: 1px solid #F1F5F9; }
    .grid td.label { font-weight: 600; color: #64748B; width: 38%; }
    .grid td.val { font-weight: 700; color: #0F172A; }
    .btn-wrap { text-align: center; margin: 26px 0 10px; }
    .btn { background: #012964; color: #FFFFFF !important; text-decoration: none; padding: 12px 32px; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="badge">Stage Approved</div>
      <h1>Capital Expenditure Request System</h1>
      <p>Vedanta Limited / Cairn Oil &amp; Gas</p>
    </div>
    <div class="content">
      <p>Dear ${escapeHtml(EmailTemplateService.getStakeholderSalutation(proposal))},</p>
      <p>Your proposal <strong>${escapeHtml(cerPrId)} (${escapeHtml(proposal.pr_name || "")})</strong> was approved at Level ${approvedLevel} by <strong>${escapeHtml(approverName)}</strong> and has advanced to the next approval stage.</p>
      
      <table class="grid">
        <tr><td class="label">CER Proposal ID:</td><td class="val">${escapeHtml(cerPrId)}</td></tr>
        <tr><td class="label">Project Name:</td><td class="val">${escapeHtml(proposal.pr_name || "")}</td></tr>
        ${renderStakeholderGridRows(proposal)}
        <tr><td class="label">Approved By:</td><td class="val">${escapeHtml(approverName)} (Level ${approvedLevel})</td></tr>
        ${renderPendingLevelRow(nextLevel, nextRoleTitle, proposal, options?.pendingApproverNames)}
      </table>

      ${renderActionButton(displayUrl, "Track Proposal in CER Portal", "#0078D4")}
    </div>
    ${renderPortalBanner()}
    ${renderFooter()}
  </div>
</body>
</html>`;

    return { subject, body };
  }

  /**
   * What: Template 4 — Renders the final executive sanction HTML email when Stage 6 (`VOGL CEO`) grants final approval.
   * Why: Formally notifies CER Owner and Initiator that the capital expenditure request is fully approved and sanctioned.
   * When: Triggered in `recordDecision` when the final approval tier succeeds.
   * Created: 2026-11-07 00:27 IST
   * Last Modified: 2026-12-07 14:33 IST
   */
  public static renderFinalSanctionEmail(
    proposal: ICERProposal,
    finalApproverName: string,
    remarks?: string
  ): { subject: string; body: string } {
    const cerPrId = proposal.cer_proposal_id || proposal.cerprno || "";
    const subject = `[CER Final Sanction] Proposal ${cerPrId} Approved`;
    const displayUrl = `${APP_PAGE_URL}#display/${encodeURIComponent(cerPrId)}`;

    const body = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; background-color: #F8FAFC; margin: 0; padding: 20px; color: #1E293B; }
    .card { max-width: 650px; background: #FFFFFF; border-radius: 12px; border: 1px solid #E2E8F0; margin: 0 auto; overflow: hidden; }
    .header { background: #012964; padding: 22px 30px; color: #FFFFFF; }
    .header h1 { margin: 0; font-size: 19px; font-weight: 700; }
    .badge { display: inline-block; padding: 4px 10px; font-size: 11px; font-weight: 700; border-radius: 16px; text-transform: uppercase; margin-bottom: 10px; background: #16A34A; color: #FFFFFF; }
    .content { padding: 28px 30px; line-height: 1.6; font-size: 14px; }
    .success-box { background: #F0FDF4; border: 1px solid #BBF7D0; border-left: 4px solid #16A34A; padding: 14px 18px; border-radius: 6px; margin: 18px 0; color: #166534; font-size: 14px; font-weight: 600; }
    .quote-box { background: #F8FAFC; border: 1px solid #E2E8F0; padding: 12px 16px; border-radius: 6px; font-size: 13px; margin: 16px 0; }
    .btn-wrap { text-align: center; margin: 26px 0 10px; }
    .btn { background: #012964; color: #FFFFFF !important; text-decoration: none; padding: 12px 32px; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="badge">Final Sanction Granted</div>
      <h1>Capital Expenditure Request System</h1>
      <p>Vedanta Limited / Cairn Oil &amp; Gas</p>
    </div>
    <div class="content">
      <div class="success-box">
        &#10003; Capital Expenditure Proposal ${escapeHtml(cerPrId)} has received Final Executive Sanction.
      </div>
      <p>Dear ${escapeHtml(EmailTemplateService.getStakeholderSalutation(proposal))},</p>
      <p>Proposal <strong>${escapeHtml(cerPrId)} (${escapeHtml(proposal.pr_name || "")})</strong> has successfully completed all required approval stages and is sanctioned for project execution.</p>
      
      <table class="grid">
        <tr><td class="label">CER Proposal ID:</td><td class="val">${escapeHtml(cerPrId)}</td></tr>
        <tr><td class="label">Project Name:</td><td class="val">${escapeHtml(proposal.pr_name || "")}</td></tr>
        ${renderStakeholderGridRows(proposal)}
        <tr><td class="label">Sanctioned By:</td><td class="val">${escapeHtml(finalApproverName)} (Level 6)</td></tr>
      </table>
      
      ${
        remarks
          ? `<div class="quote-box">
              <strong>Final Approver Remarks (${escapeHtml(finalApproverName)}):</strong><br>
              "${escapeHtml(remarks)}"
            </div>`
          : ""
      }

      ${renderActionButton(displayUrl, "View Approved CER Certificate", "#107C41")}
    </div>
    ${renderPortalBanner()}
    ${renderFooter()}
  </div>
</body>
</html>`;

    return { subject, body };
  }

  /**
   * What: Template 5 — Renders the Send Back / Revision Requested HTML notification email with approver remarks.
   * Why: Alerts CER Owner and Initiator to modify and resubmit the proposal via Change CER.
   * When: Triggered in `recordDecision` when an approver chooses `Send Back`.
   * Created: 2026-11-07 00:27 IST
   * Last Modified: 2026-12-07 14:33 IST
   */
  public static renderSendBackEmail(
    proposal: ICERProposal,
    approverName: string,
    remarks: string,
    levelId: number
  ): { subject: string; body: string } {
    const cerPrId = proposal.cer_proposal_id || proposal.cerprno || "";
    const subject = `[CER Revision Requested] Proposal ${cerPrId} Sent Back by Level ${levelId}`;
    const changeUrl = `${APP_PAGE_URL}#change/${encodeURIComponent(cerPrId)}`;

    const body = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; background-color: #F8FAFC; margin: 0; padding: 20px; color: #1E293B; }
    .card { max-width: 650px; background: #FFFFFF; border-radius: 12px; border: 1px solid #E2E8F0; margin: 0 auto; overflow: hidden; }
    .header { background: #012964; padding: 22px 30px; color: #FFFFFF; }
    .header h1 { margin: 0; font-size: 19px; font-weight: 700; }
    .badge { display: inline-block; padding: 4px 10px; font-size: 11px; font-weight: 700; border-radius: 16px; text-transform: uppercase; margin-bottom: 10px; background: #D97706; color: #FFFFFF; }
    .content { padding: 28px 30px; line-height: 1.6; font-size: 14px; }
    .alert-box { background: #FFFBEB; border: 1px solid #FDE68A; border-left: 4px solid #D97706; padding: 14px 18px; border-radius: 6px; margin: 18px 0; color: #92400E; font-size: 14px; }
    .btn-wrap { text-align: center; margin: 26px 0 10px; }
    .btn { background: #012964; color: #FFFFFF !important; text-decoration: none; padding: 12px 32px; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="badge">Revision Required</div>
      <h1>Capital Expenditure Request System</h1>
      <p>Vedanta Limited / Cairn Oil &amp; Gas</p>
    </div>
    <div class="content">
      <p>Dear ${escapeHtml(EmailTemplateService.getStakeholderSalutation(proposal))},</p>
      <p>Your proposal <strong>${escapeHtml(cerPrId)} (${escapeHtml(proposal.pr_name || "")})</strong> has been <strong>Sent Back</strong> for revision by <strong>${escapeHtml(approverName)}</strong> at Level ${levelId}.</p>
      
      <div class="alert-box">
        <strong>Required Clarifications / Changes:</strong><br>
        "${escapeHtml(remarks || "Please review and revise the proposal.")}"
      </div>

      <p>Please log in, review the requested modifications, update the proposal, and submit it again to restart the approval cycle.</p>

      ${renderActionButton(changeUrl, "Edit Proposal Now", "#0078D4")}
    </div>
    ${renderPortalBanner()}
    ${renderFooter()}
  </div>
</body>
</html>`;

    return { subject, body };
  }

  /**
   * What: Template 6 — Renders the proposal rejection HTML notification email with approver remarks.
   * Why: Provides transparent audit closure and rejection rationale to stakeholders.
   * When: Triggered in `recordDecision` when an approver chooses `Reject`.
   * Created: 2026-11-07 00:27 IST
   * Last Modified: 2026-12-07 14:33 IST
   */
  public static renderRejectionEmail(
    proposal: ICERProposal,
    approverName: string,
    remarks: string,
    levelId: number
  ): { subject: string; body: string } {
    const cerPrId = proposal.cer_proposal_id || proposal.cerprno || "";
    const subject = `[CER Rejected] Proposal ${cerPrId} Rejected at Level ${levelId}`;
    const displayUrl = `${APP_PAGE_URL}#display/${encodeURIComponent(cerPrId)}`;

    const body = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; background-color: #F8FAFC; margin: 0; padding: 20px; color: #1E293B; }
    .card { max-width: 650px; background: #FFFFFF; border-radius: 12px; border: 1px solid #E2E8F0; margin: 0 auto; overflow: hidden; }
    .header { background: #012964; padding: 22px 30px; color: #FFFFFF; }
    .header h1 { margin: 0; font-size: 19px; font-weight: 700; }
    .badge { display: inline-block; padding: 4px 10px; font-size: 11px; font-weight: 700; border-radius: 16px; text-transform: uppercase; margin-bottom: 10px; background: #E11D48; color: #FFFFFF; }
    .content { padding: 28px 30px; line-height: 1.6; font-size: 14px; }
    .reject-box { background: #FFF1F2; border: 1px solid #FECDD3; border-left: 4px solid #E11D48; padding: 14px 18px; border-radius: 6px; margin: 18px 0; color: #9F1239; font-size: 14px; }
    .btn-wrap { text-align: center; margin: 26px 0 10px; }
    .btn { background: #012964; color: #FFFFFF !important; text-decoration: none; padding: 12px 32px; border-radius: 8px; font-weight: 600; font-size: 14px; display: inline-block; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <div class="badge">Proposal Rejected</div>
      <h1>Capital Expenditure Request System</h1>
      <p>Vedanta Limited / Cairn Oil &amp; Gas</p>
    </div>
    <div class="content">
      <p>Dear ${escapeHtml(EmailTemplateService.getStakeholderSalutation(proposal))},</p>
      <p>Your proposal <strong>${escapeHtml(cerPrId)} (${escapeHtml(proposal.pr_name || "")})</strong> has been rejected by <strong>${escapeHtml(approverName)}</strong> at Level ${levelId}.</p>
      
      <div class="reject-box">
        <strong>Reason for Rejection:</strong><br>
        "${escapeHtml(remarks || "Proposal was rejected.")}"
      </div>

      ${renderActionButton(displayUrl, "View Decision in CER Portal", "#0078D4")}
    </div>
    ${renderPortalBanner()}
    ${renderFooter()}
  </div>
</body>
</html>`;

    return { subject, body };
  }
}
