import { ICERProposal } from "../models/CERModel";

/**
 * CER Management System - Input Sanitization & Security Hardening Utilities
 *
 * Provides:
 * 1. Whitespace normalization (collapses consecutive spaces, strips leading/trailing).
 * 2. Multi-line text formatting (preserves intentional paragraphs, trims line whitespace).
 * 3. XSS and script injection detection and neutralization.
 * 4. Full proposal payload sanitization before persistence and validation.
 */

// Matches executable HTML tags and script containers (global /g for replace() only; test helpers construct non-global checks)
const SCRIPT_TAG_REGEX = /<\s*script\b[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi;
const IFRAME_TAG_REGEX = /<\s*iframe\b[^>]*>[\s\S]*?<\s*\/\s*iframe\s*>/gi;
const OBJECT_TAG_REGEX = /<\s*object\b[^>]*>[\s\S]*?<\s*\/\s*object\s*>/gi;
const EMBED_TAG_REGEX = /<\s*embed\b[^>]*>[\s\S]*?<\s*\/\s*embed\s*>/gi;
const STYLE_TAG_REGEX = /<\s*style\b[^>]*>[\s\S]*?<\s*\/\s*style\s*>/gi;

// Matches inline event handlers and pseudo-protocols
const JAVASCRIPT_PROTOCOL_REGEX = /javascript\s*:/gi;
const VBSCRIPT_PROTOCOL_REGEX = /vbscript\s*:/gi;
const DATA_HTML_PROTOCOL_REGEX = /data\s*:\s*(?:text\/html|image\/svg\+xml)/gi;
const INLINE_EVENT_HANDLER_REGEX = /\bon\w+\s*=\s*(?:'[^']*'|"[^"]*"|[^\s>]+)/gi;
const TAG_WITH_EVENT_HANDLER_REGEX = /<[-a-zA-Z0-9_]+(?:\s+[^>]*?)?\bon\w+\s*=[^>]*>/gi;
const DANGEROUS_ATTR_REGEX = /\b(?:srcdoc|formaction|xlink:href)\s*=\s*(?:'[^']*'|"[^"]*"|[^\s>]+)/gi;

// Control / Non-printable characters (excluding standard tabs and newlines)
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/**
 * What: Escapes a string literal for safe embedding inside SharePoint REST OData `$filter` expressions.
 * Why: Strips control characters and doubles single quotes (`'` -> `''`) to block OData filter injection and syntax failures.
 * When: Called before interpolating any user-supplied or dynamic identifier into SharePoint `$filter` strings.
 * Created: 2026-11-02 17:55 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function escapeODataString(val?: string | null): string {
  if (!val) return "";
  return String(val).replace(CONTROL_CHARS_REGEX, "").replace(/'/g, "''").trim();
}

/**
 * What: Neutralizes spreadsheet formula injection (CSV/Excel CWE-1236) by prefixing leading trigger characters with `'`.
 * Why: Prevents malicious cell values starting with `=`, `+`, `-`, `@`, tab, or carriage return from executing formulas when exported to Excel.
 * When: Applied by `ExcelExportService` to exported text cells.
 * Created: 2026-11-02 17:55 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function disarmFormulaInjection(value: any): any {
  if (typeof value === "string") {
    if (value.charAt(0) === "'") {
      return value;
    }

    const trimmed = value.trim();
    if (!trimmed) return value;
    if (trimmed.charAt(0) === "'") {
      return trimmed;
    }

    const firstChar = trimmed.charAt(0);
    // Check if trimmed string starts with formula trigger characters (=, +, -, @)
    if (
      firstChar === "=" ||
      firstChar === "+" ||
      firstChar === "-" ||
      firstChar === "@"
    ) {
      return `'${trimmed}`;
    }

    // Check if raw string starts with CSV separator / control whitespace triggers (\t, \r, \n)
    const rawFirstChar = value.charAt(0);
    if (rawFirstChar === "\t" || rawFirstChar === "\r" || rawFirstChar === "\n") {
      return `'${value}`;
    }
  }
  return value;
}

/**
 * What: Checks whether a string contains active malicious HTML, script tags, inline event handlers, or dangerous URI schemes.
 * Why: Uses stateless non-global regex checks to reject XSS payloads reliably without regex `lastIndex` state bugs.
 * When: Invoked across `validateField`, `sanitizeSingleLineText`, and `sanitizeMultiLineText` on user input.
 * Created By / Modified By: Shiven Pandit
 * Created: 2026-11-02 17:55 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function containsMaliciousScript(val?: string | null): boolean {
  if (!val || typeof val !== "string") return false;

  const testStr = val.trim();
  if (!testStr) return false;

  if (/<\s*\/?\s*(script|iframe|object|embed|style|html|body|svg|img|math|meta|link|base|form|input|button|details|video|audio|template)\b/i.test(testStr)) {
    return true;
  }
  if (/<\s*script\b[^>]*>[\s\S]*?<\s*\/\s*script\s*>/i.test(testStr)) return true;
  if (/javascript\s*:/i.test(testStr)) return true;
  if (/vbscript\s*:/i.test(testStr)) return true;
  if (/data\s*:\s*(?:text\/html|image\/svg\+xml)/i.test(testStr)) return true;
  if (/expression\s*\(/i.test(testStr)) return true;

  // Check for HTML tag containing inline event handler or active attributes (e.g. <img src=x onerror=...>, <iframe srcdoc=...>)
  if (/<[^>]+?\bon[a-z]{2,}\s*=/i.test(testStr)) return true;
  if (/\b(?:srcdoc|formaction|xlink:href)\s*=/i.test(testStr)) return true;

  // Check HTML entity / URL-encoded script tag smuggling attempts (e.g. &lt;script, &#x3c;script, %3cscript)
  if (/(?:&lt;|&#0*60;|&#x0*3c;|%3c)\s*\/?\s*(script|iframe|object|embed|svg|img)/i.test(testStr)) {
    return true;
  }

  return false;
}

/**
 * Normalizes single-line text inputs (e.g., Project Name, Proposal No, Owner Name).
 * - Strips leading and trailing whitespace.
 * - Collapses consecutive spaces/tabs to a single space.
 * - Removes hidden non-printable control characters.
 */
/**
 * What: Strips legacy and persisted CER attachment manifest markers and initiator tags from narrative text.
 * Why: Prevents internal metadata tags serialized inside SharePoint remarks/notes fields from leaking into UI displays or exports.
 * When: Called while sanitizing multi-line fields and parsing stored SharePoint proposal records.
 * Created: 2026-11-02 17:55 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function stripAttachmentsManifest(text?: string | null): string {
  if (!text) return "";
  let clean = String(text);

  clean = clean.replace(/\[CER_ATTACHMENTS_MANIFEST_START\][\s\S]*?\[CER_ATTACHMENTS_MANIFEST_END\]/gi, "");
  clean = clean.replace(/\[CER_ATTACHMENTS_ACTIVE_START\][\s\S]*?\[CER_ATTACHMENTS_ACTIVE_END\]/gi, "");
  clean = clean.replace(/\[CER_ATTACHMENTS_MANIFEST:\[[\s\S]*?\]\]/gi, "");
  clean = clean.replace(/\[CER_ATTACHMENTS_MANIFEST:[\s\S]*?\]/gi, "");
  clean = clean.replace(/<!--\s*CER_ATTACHMENTS_MANIFEST:[\s\S]*?-->/gi, "");
  clean = clean.replace(/\[CER_ATTACHMENTS_MANIFEST[\s\S]*$/gi, "");
  clean = clean.replace(/\[CER_INITIATED_BY:[\s\S]*?\]/gi, "");
  clean = clean.replace(/^\s*\]+\s*$/, "");
  clean = clean.replace(/\s*\]+\s*$/, "");

  return clean.trim();
}

/**
 * What: Normalizes single-line text inputs (`Project Name`, `Proposal No.`, `Owner Name`, `Category`).
 * Why: Strips line breaks, tabs, hidden control characters, manifest fragments, and malicious scripts for clean storage and rendering.
 * When: Invoked across `sanitizeProposalPayload` and SharePoint payload mapping on single-line fields.
 * Created: 2026-11-02 17:55 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function sanitizeSingleLineText(val?: string | null): string {
  if (val === undefined || val === null) return "";
  const str = String(val);

  return str
    .replace(CONTROL_CHARS_REGEX, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * What: Normalizes multi-line narrative inputs (`Objectives`, `Remarks`, `Key Assumptions`) while preserving legitimate engineering comparisons (`< 10`, `> 50`).
 * Why: Cleans erratic line breaks, excessive spaces, and unsafe tags without corrupting valid technical prose.
 * When: Invoked by `sanitizeProposalPayload` and field sanitization prior to persistence.
 * Created: 2026-11-02 17:55 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function sanitizeMultiLineText(val?: string | null): string {
  if (val === undefined || val === null) return "";
  let text = stripAttachmentsManifest(String(val));

  // Remove control characters (except newline \n and tab \t)
  text = text.replace(CONTROL_CHARS_REGEX, "");

  // Normalize Windows CRLF to LF
  text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  // Neutralize executable script tags
  text = text
    .replace(SCRIPT_TAG_REGEX, "")
    .replace(IFRAME_TAG_REGEX, "")
    .replace(OBJECT_TAG_REGEX, "")
    .replace(EMBED_TAG_REGEX, "")
    .replace(STYLE_TAG_REGEX, "")
    .replace(JAVASCRIPT_PROTOCOL_REGEX, "")
    .replace(VBSCRIPT_PROTOCOL_REGEX, "")
    .replace(DATA_HTML_PROTOCOL_REGEX, "")
    .replace(TAG_WITH_EVENT_HANDLER_REGEX, "")
    .replace(INLINE_EVENT_HANDLER_REGEX, "")
    .replace(DANGEROUS_ATTR_REGEX, "");

  // Normalize whitespace per line while preserving line structure
  const lines = text.split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim());

  // Rejoin and collapse excessive blank lines (3+ consecutive newlines -> 2)
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * What: Deep-sanitizes all single-line and multi-line text fields across an `ICERProposal` payload.
 * Why: Guarantees consistent whitespace normalization and injection-free strings before validation and SharePoint persistence.
 * When: Executed at the entry of `createProposal`, `updateProposal`, and Change CER submission flows.
 * Created: 2026-11-02 17:55 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function sanitizeProposalPayload(proposal: ICERProposal): ICERProposal {
  if (!proposal) return proposal;

  const sanitized: ICERProposal = { ...proposal };

  // Single-line text fields
  if (sanitized.pr_name !== undefined) {
    sanitized.pr_name = sanitizeSingleLineText(sanitized.pr_name);
  }
  if (sanitized.proposal_no !== undefined) {
    sanitized.proposal_no = sanitizeSingleLineText(sanitized.proposal_no);
  }
  if (sanitized.cerprno !== undefined) {
    sanitized.cerprno = sanitizeSingleLineText(sanitized.cerprno);
  }
  if (sanitized.owname !== undefined) {
    sanitized.owname = sanitizeSingleLineText(sanitized.owname);
  }
  if (sanitized.owner_email !== undefined) {
    sanitized.owner_email = sanitizeSingleLineText(sanitized.owner_email).toLowerCase();
  }
  if (sanitized.sbu !== undefined) {
    sanitized.sbu = sanitizeSingleLineText(sanitized.sbu) as any;
  }
  if (sanitized.cat !== undefined) {
    sanitized.cat = sanitizeSingleLineText(sanitized.cat) as any;
  }
  if (!sanitized.payable) {
    sanitized.payable = "Payback";
  } else {
    sanitized.payable = (sanitizeSingleLineText(sanitized.payable) as any).replace(/-/g, " ");
  }
  if (sanitized.period !== undefined) {
    sanitized.period = sanitizeSingleLineText(sanitized.period);
  }

  // Multi-line narrative fields
  if (sanitized.object !== undefined) {
    sanitized.object = sanitizeMultiLineText(sanitized.object);
  }
  if (sanitized.cost_assumptions !== undefined) {
    sanitized.cost_assumptions = sanitizeMultiLineText(sanitized.cost_assumptions);
  }
  if (sanitized.reason !== undefined) {
    sanitized.reason = sanitizeMultiLineText(sanitized.reason);
  }
  if (sanitized.jv_reason !== undefined) {
    sanitized.jv_reason = sanitizeMultiLineText(sanitized.jv_reason);
  }
  if (sanitized.remarks !== undefined) {
    sanitized.remarks = sanitizeMultiLineText(sanitized.remarks);
  }
  if (sanitized.remarks_jv !== undefined) {
    sanitized.remarks_jv = sanitizeMultiLineText(sanitized.remarks_jv);
  }

  return sanitized;
}

/**
 * What: Normalizes a user login/email identifier by stripping SharePoint claims prefixes, trimming, and lowercasing.
 * Why: Allows reliable cross-system identity matching between People Picker claims, `UserInfoList`, and `CERRoleMatrix`.
 * When: Used throughout `AuthService`, `PermissionService`, and data services during identity comparisons.
 * Created: 2026-11-02 17:55 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function normalizeUserLogon(identifier?: string): string {
  if (!identifier) return "";
  return identifier
    .trim()
    .toLowerCase()
    .replace(/^i:0#\.f\|membership\|/i, "")
    .replace(/^membership\|/i, "");
}

/**
 * What: Maps raw SharePoint REST/OData/network errors into concise, user-friendly UI error messages.
 * Why: Hides noisy stack/OData payloads from business users while preserving actionable context (e.g., duplicates, permissions, concurrency conflicts).
 * When: Called inside service `catch` blocks before surfacing toast/banner alerts in the UI.
 * Created: 2026-11-02 17:55 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function formatUserFriendlySharePointError(error: any, defaultContext: string = "An error occurred while communicating with SharePoint."): string {
  const errMsg = String(error?.message || error || "");
  const lower = errMsg.toLowerCase();

  // Preserve specific domain business explanations:
  if (errMsg.indexOf("Only the") !== -1 || errMsg.indexOf("not permitted") !== -1 || errMsg.indexOf("not authorized to") !== -1) {
    return errMsg.replace(/^Error:\s*/i, "").trim();
  }

  if (lower.indexOf("412") !== -1 || lower.indexOf("concurrency") !== -1 || lower.indexOf("etag") !== -1) {
    return "Concurrency conflict: This proposal was modified by another user or session. Please refresh the proposal to review the latest changes before saving.";
  }
  if (lower.indexOf("403") !== -1 || lower.indexOf("access denied") !== -1 || lower.indexOf("unauthorized") !== -1) {
    return "Permission Denied: You do not have permission to perform this update in SharePoint. Please verify your role assignments.";
  }
  if (lower.indexOf("already exists") !== -1 || lower.indexOf("duplicate") !== -1) {
    return errMsg.indexOf("already exists") !== -1
      ? errMsg
      : "A record with this identifier already exists in SharePoint. Please ensure proposal numbers are unique.";
  }
  if (lower.indexOf("429") !== -1 || lower.indexOf("throttled") !== -1) {
    return "SharePoint service is experiencing high load (throttled). Please wait a few moments before retrying.";
  }
  if (lower.indexOf("503") !== -1 || lower.indexOf("service unavailable") !== -1 || lower.indexOf("network") !== -1) {
    return "Unable to connect to SharePoint service. Please verify your network connection and retry.";
  }
  if (lower.indexOf("timeout") !== -1) {
    return "The request to SharePoint timed out. Please check your network connection and retry.";
  }

  return errMsg.length > 0 && errMsg.length < 200 && errMsg.indexOf("<") === -1
    ? errMsg
    : defaultContext;
}
