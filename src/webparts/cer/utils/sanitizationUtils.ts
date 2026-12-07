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
 * Escapes a string literal for use inside SharePoint OData $filter expressions.
 * In OData, single quotes are escaped by doubling them (' -> '').
 */
export function escapeODataString(val?: string | null): string {
  if (!val) return "";
  return String(val).replace(CONTROL_CHARS_REGEX, "").replace(/'/g, "''").trim();
}

/**
 * Neutralizes Spreadsheet Formula Injection (CSV / Excel injection attacks - CWE-1236).
 * Prepends a single quote (') if a cell string begins with dangerous execution triggers:
 * '=', '+', '-', '@', tab '\t', or carriage return '\r'.
 * If the string already begins with a single quote, it is safely retained.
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
 * Checks whether a text string contains active malicious script or tag injection patterns.
 * Uses stateless non-global regex checks so repeated validation calls never suffer from lastIndex drift.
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
 * Strips any legacy or persisted attachment manifest markers and payloads from text.
 * Handles:
 * - [CER_ATTACHMENTS_MANIFEST_START]...[CER_ATTACHMENTS_MANIFEST_END]
 * - [CER_ATTACHMENTS_MANIFEST:[...]]
 * - [CER_ATTACHMENTS_MANIFEST:[... (unclosed / truncated)
 * - <!-- CER_ATTACHMENTS_MANIFEST:... -->
 * - Stray trailing brackets "]" left behind by flawed manifest parsing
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

export function sanitizeSingleLineText(val?: string | null): string {
  if (val === undefined || val === null) return "";
  const str = String(val);

  return str
    .replace(CONTROL_CHARS_REGEX, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Normalizes multi-line narrative inputs (e.g., Objectives of CER, Remarks, Key Assumptions).
 * - Trims leading and trailing whitespace of the overall text.
 * - Normalizes line breaks to '\n'.
 * - Trims trailing whitespace on each line.
 * - Collapses multiple spaces within each line to a single space.
 * - Collapses 3 or more consecutive blank lines down to 2.
 * - Neutralizes malicious script/html tags while safely PRESERVING engineering math like '< 10' or '> 50'.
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
 * Deep sanitizes all text fields across an entire ICERProposal object.
 * Guarantees uniform whitespace and injection-free values before validation and persistence.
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
 * Normalizes a user identifier (strips claims prefix, trims, lowercases).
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
 * Sanitizes and formats raw SharePoint REST / OData / Network errors into
 * clean, concise, human-friendly business messages suitable for user-facing UI.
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
