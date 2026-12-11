/**
 * Attachment Validation Utility for SPX CER Management System
 * 
 * Enforces SharePoint-compliant file constraints:
 * - Maximum individual file size: 10 MB (10 * 1024 * 1024 bytes = 10,485,760 B)
 * - Maximum combined total size of all attachments: 20 MB (20 * 1024 * 1024 bytes = 20,971,520 B)
 * - Supported formats: PDF, Word (.doc, .docx), Excel (.xls, .xlsx), Images (.png, .jpg, .jpeg, .gif, .webp)
 */

export const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB (10,485,760 bytes)
export const MAX_TOTAL_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB (20,971,520 bytes)

export const ALLOWED_EXTENSIONS = [
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
] as const;

export const ALLOWED_MIME_TYPES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];

const EXPECTED_MIME_BY_EXT: Record<string, string[]> = {
  ".pdf": ["application/pdf"],
  ".doc": ["application/msword", "application/rtf", "text/rtf"],
  ".docx": ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ".xls": ["application/vnd.ms-excel", "application/excel", "application/x-excel"],
  ".xlsx": ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ".png": ["image/png"],
  ".jpg": ["image/jpeg"],
  ".jpeg": ["image/jpeg"],
  ".gif": ["image/gif"],
  ".webp": ["image/webp"],
};

const DANGEROUS_DOUBLE_EXTENSIONS = [
  ".exe", ".msi", ".dll", ".bat", ".cmd", ".com", ".scr", ".ps1", ".vbs", ".vbe",
  ".js", ".jse", ".wsf", ".wsh", ".sh", ".html", ".htm", ".svg", ".xhtml",
  ".php", ".asp", ".aspx", ".jsp", ".jspx", ".jar", ".hta", ".cpl", ".pif",
];

export interface IFileValidationResult {
  isValid: boolean;
  error?: string;
  reason?: "SIZE_PER_FILE" | "SIZE_TOTAL" | "UNSUPPORTED_TYPE" | "DUPLICATE" | "INVALID_SIGNATURE" | "EMPTY_FILE";
}

export interface IBatchValidationResult<T> {
  accepted: { file: T; size: number; name: string }[];
  rejected: { file: T; size: number; name: string; error: string; reason: string }[];
  newTotalSize: number;
}

/**
 * What: Formats a byte count into a human-readable size label (e.g., `"12.4 MB"`, `"450 KB"`, `"0 B"`).
 * Why: Displays intuitive file size limits and validation feedback to users in Attachment controls.
 * When: Called inside `AttachmentSection` and attachment validation error messages.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function formatBytes(bytes: number): string {
  if (bytes <= 0 || isNaN(bytes)) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * What: Sanitizes an uploaded attachment filename by stripping path traversal sequences and control characters.
 * Why: Prevents SharePoint upload errors and path-injection payloads via crafted filenames.
 * When: Executed before validating or uploading files in `AttachmentSection` and data services.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function sanitizeAttachmentFileName(fileName: string): string {
  const base = String(fileName || "")
    .replace(/^.*[/\\]/, "")
    .replace(/\.\.+/g, ".")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_")
    .trim();
  return base || "document";
}

/**
 * What: Detects disguised double extensions in filenames (e.g., `"Webex.exe.pdf"`, `"shell.html.png"`).
 * Why: Mitigates social-engineering and content-sniffing bypasses where an executable extension precedes an allowed one.
 * When: Invoked during `isFileTypeAllowed` and `validateAttachment` checks on file selection.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function hasDangerousDoubleExtension(fileName: string): boolean {
  const base = sanitizeAttachmentFileName(fileName).toLowerCase();
  const segments = base.split(".");
  if (segments.length <= 2) return false;
  // Check any intermediate extension segment before the final extension
  for (let i = 1; i < segments.length - 1; i++) {
    const seg = `.${segments[i]}`;
    if (DANGEROUS_DOUBLE_EXTENSIONS.indexOf(seg) !== -1) {
      return true;
    }
  }
  return false;
}

/**
 * What: Checks whether a file's extension and MIME type match the allowed document/image whitelist.
 * Why: Rejects unsafe or unsupported file formats (`.exe`, `.html`, etc.) even when MIME headers are spoofed.
 * When: Called synchronously during attachment validation prior to magic-byte inspection.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function isFileTypeAllowed(fileName: string, mimeType?: string): boolean {
  const cleanName = sanitizeAttachmentFileName(fileName).toLowerCase();
  const ext = getFileExtension(cleanName);
  if (!ext || ALLOWED_EXTENSIONS.indexOf(ext as any) === -1) {
    return false;
  }
  if (hasDangerousDoubleExtension(cleanName)) {
    return false;
  }

  if (mimeType && mimeType.trim() && mimeType.toLowerCase() !== "application/octet-stream") {
    const lowerMime = mimeType.trim().toLowerCase().split(";")[0];
    const allowedForExt = EXPECTED_MIME_BY_EXT[ext] || [];
    if (allowedForExt.indexOf(lowerMime) === -1) {
      return false;
    }
  }

  return true;
}

/**
 * What: Extracts the lowercase file extension (with leading dot) from a filename.
 * Why: Normalizes extension comparisons across allow-lists and magic-byte rules.
 * When: Called across all attachment validation helpers.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function getFileExtension(fileName: string): string {
  const idx = fileName.lastIndexOf(".");
  return idx !== -1 ? fileName.substring(idx).toLowerCase() : "";
}

/**
 * What: Inspects leading binary magic bytes to verify file content matches its declared extension and blocks disguised executables (`MZ`, `ELF`, `Mach-O`) or active HTML/script payloads.
 * Why: Enforces defense-in-depth beyond file extension and MIME checks, which attackers can trivially spoof on upload.
 * When: Executed on file selection (`validateFileHeaderFromBlob`) and before persistence.
 * Created By / Modified By: Shiven Pandit
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function verifyFileMagicBytes(bytes: Uint8Array, fileName: string): IFileValidationResult {
  const ext = getFileExtension(sanitizeAttachmentFileName(fileName));
  if (!bytes || bytes.length < 4) {
    return {
      isValid: false,
      reason: "INVALID_SIGNATURE",
      error: `File '${fileName}' is empty or too short to be a valid ${ext || "document"} file.`,
    };
  }

  // Block Windows PE executable (MZ / ZM), ELF binary, Mach-O binary, and ZIP scripts outside OOXML
  const isExeMZ = bytes[0] === 0x4d && bytes[1] === 0x5a; // "MZ"
  const isExeZM = bytes[0] === 0x5a && bytes[1] === 0x4d; // "ZM"
  const isElf = bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46; // "\x7FELF"
  const isMachO =
    (bytes[0] === 0xfe && bytes[1] === 0xed && bytes[2] === 0xfa && (bytes[3] === 0xce || bytes[3] === 0xcf)) ||
    (bytes[0] === 0xcf && bytes[1] === 0xfa && bytes[2] === 0xed && bytes[3] === 0xfe);
  if (isExeMZ || isExeZM || isElf || isMachO) {
    return {
      isValid: false,
      reason: "INVALID_SIGNATURE",
      error: `Security Violation: '${fileName}' contains an executable binary signature and is blocked.`,
    };
  }

  // Block plain HTML / SVG / XML script payloads disguised as PDF or Office images
  let asciiHead = "";
  const headLen = Math.min(bytes.length, 64);
  for (let i = 0; i < headLen; i++) {
    asciiHead += String.fromCharCode(bytes[i]);
  }
  const trimmedHeadLower = asciiHead.replace(/^\uFEFF/, "").trim().toLowerCase();
  if (
    trimmedHeadLower.startsWith("<!doctype html") ||
    trimmedHeadLower.startsWith("<html") ||
    trimmedHeadLower.startsWith("<script") ||
    trimmedHeadLower.startsWith("<svg") ||
    trimmedHeadLower.startsWith("<?php")
  ) {
    return {
      isValid: false,
      reason: "INVALID_SIGNATURE",
      error: `Security Violation: '${fileName}' contains script/HTML content disguised as '${ext}' and is blocked.`,
    };
  }

  const startsWithAscii = (sig: string, offset: number = 0): boolean => {
    if (bytes.length < offset + sig.length) return false;
    for (let i = 0; i < sig.length; i++) {
      if (bytes[offset + i] !== sig.charCodeAt(i)) return false;
    }
    return true;
  };

  if (ext === ".pdf") {
    // Allow optional UTF-8 BOM or leading whitespace before "%PDF-"
    if (!startsWithAscii("%PDF-", 0) && !trimmedHeadLower.startsWith("%pdf-")) {
      return {
        isValid: false,
        reason: "INVALID_SIGNATURE",
        error: `Invalid PDF file: '${fileName}' does not have a genuine PDF file signature (%PDF-). Renamed or spoofed files are not permitted.`,
      };
    }
    return { isValid: true };
  }

  if (ext === ".png") {
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const ok = bytes.length >= 8 && pngSig.every((b, idx) => bytes[idx] === b);
    if (!ok) {
      return {
        isValid: false,
        reason: "INVALID_SIGNATURE",
        error: `Invalid PNG image: '${fileName}' failed image signature verification.`,
      };
    }
    return { isValid: true };
  }

  if (ext === ".jpg" || ext === ".jpeg") {
    const ok = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (!ok) {
      return {
        isValid: false,
        reason: "INVALID_SIGNATURE",
        error: `Invalid JPEG image: '${fileName}' failed image signature verification.`,
      };
    }
    return { isValid: true };
  }

  if (ext === ".gif") {
    const ok = startsWithAscii("GIF87a") || startsWithAscii("GIF89a");
    if (!ok) {
      return {
        isValid: false,
        reason: "INVALID_SIGNATURE",
        error: `Invalid GIF image: '${fileName}' failed image signature verification.`,
      };
    }
    return { isValid: true };
  }

  if (ext === ".webp") {
    const ok = bytes.length >= 12 && startsWithAscii("RIFF", 0) && startsWithAscii("WEBP", 8);
    if (!ok) {
      return {
        isValid: false,
        reason: "INVALID_SIGNATURE",
        error: `Invalid WebP image: '${fileName}' failed image signature verification.`,
      };
    }
    return { isValid: true };
  }

  if (ext === ".docx" || ext === ".xlsx") {
    const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05) && (bytes[3] === 0x04 || bytes[3] === 0x06);
    if (!isZip) {
      return {
        isValid: false,
        reason: "INVALID_SIGNATURE",
        error: `Invalid Office file: '${fileName}' does not have a valid ${ext.toUpperCase()} document signature.`,
      };
    }
    return { isValid: true };
  }

  if (ext === ".doc" || ext === ".xls") {
    const ole2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
    const isOle2 = bytes.length >= 8 && ole2.every((b, idx) => bytes[idx] === b);
    const isRtf = ext === ".doc" && startsWithAscii("{\\rtf");
    const isXmlSheet = ext === ".xls" && trimmedHeadLower.startsWith("<?xml");
    if (!isOle2 && !isRtf && !isXmlSheet) {
      return {
        isValid: false,
        reason: "INVALID_SIGNATURE",
        error: `Invalid Office file: '${fileName}' does not have a valid ${ext.toUpperCase()} document signature.`,
      };
    }
    return { isValid: true };
  }

  return {
    isValid: false,
    reason: "UNSUPPORTED_TYPE",
    error: `File '${fileName}' has an unsupported format (${ext || "unknown"}).`,
  };
}

/**
 * What: Decodes the leading bytes of a Base64 string or Data URL into a `Uint8Array`.
 * Why: Allows magic-byte header validation for attachments serialized in mock storage or draft payloads.
 * When: Invoked before verifying signatures on base64-encoded file payloads.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function decodeBase64PrefixBytes(dataOrUrl: string, maxChars: number = 128): Uint8Array | null {
  if (!dataOrUrl || typeof dataOrUrl !== "string") return null;
  let b64 = dataOrUrl.trim();
  const commaIdx = b64.indexOf(",");
  if (b64.startsWith("data:") && commaIdx !== -1) {
    b64 = b64.slice(commaIdx + 1);
  }
  if (!b64) return null;
  // Take a multiple-of-4 prefix
  const sliceLen = Math.min(b64.length, Math.floor(maxChars / 4) * 4);
  if (sliceLen < 4) return null;
  const chunk = b64.slice(0, sliceLen);
  try {
    if (typeof atob === "function") {
      const bin = atob(chunk);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i) & 0xff;
      }
      return out;
    }
    const g: any = typeof globalThis !== "undefined" ? globalThis : {};
    if (typeof g.Buffer !== "undefined") {
      const buf = g.Buffer.from(chunk, "base64");
      const out = new Uint8Array(buf.length);
      for (let i = 0; i < buf.length; i++) {
        out[i] = buf[i] & 0xff;
      }
      return out;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * What: Reads the leading byte header from a browser `Blob`/`File` and runs magic-byte verification.
 * Why: Avoids loading full multi-megabyte attachments into memory just to validate file signatures.
 * When: Awaited in `AttachmentSection` asynchronously when users pick files to attach.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export async function validateFileHeaderFromBlob(blob: Blob, fileName: string): Promise<IFileValidationResult> {
  if (!blob || blob.size === 0) {
    return {
      isValid: false,
      reason: "EMPTY_FILE",
      error: `File '${fileName}' is empty (0 bytes) and cannot be uploaded.`,
    };
  }
  try {
    const headerSlice = blob.slice(0, 64);
    const buffer =
      typeof headerSlice.arrayBuffer === "function"
        ? await headerSlice.arrayBuffer()
        : await new Promise<ArrayBuffer>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result as ArrayBuffer);
            reader.onerror = () => reject(reader.error || new Error("Failed to read file header"));
            reader.readAsArrayBuffer(headerSlice);
          });
    return verifyFileMagicBytes(new Uint8Array(buffer), fileName);
  } catch {
    return {
      isValid: false,
      reason: "INVALID_SIGNATURE",
      error: `Unable to verify file signature for '${fileName}'.`,
    };
  }
}

/**
 * What: Validates a single attachment against file type, double-extension, per-file size limit, duplicate name, and remaining total capacity.
 * Why: Centralizes all synchronous upload guardrails so Create/Change CER and SharePoint upload share identical checks.
 * When: Called for individual files or inside `validateBatchAttachments`.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function validateAttachment(
  file: { name: string; size: number; type?: string; data_url?: string },
  currentTotalSizeBytes: number,
  existingFileNames: string[]
): IFileValidationResult {
  // 0. Reject empty 0-byte files
  if (file.size !== undefined && file.size <= 0) {
    return {
      isValid: false,
      reason: "EMPTY_FILE",
      error: `File '${file.name}' is empty (0 bytes). Please upload a valid non-empty file.`,
    };
  }

  // 1. File format & double extension validation
  if (!isFileTypeAllowed(file.name, file.type)) {
    const ext = getFileExtension(file.name) || "unknown";
    const doubleHint = hasDangerousDoubleExtension(file.name)
      ? " Disguised double extensions are not permitted."
      : "";
    return {
      isValid: false,
      reason: "UNSUPPORTED_TYPE",
      error: `File '${file.name}' has an unsupported or mismatched format (${ext}).${doubleHint} Supported: PDF, Word (.doc, .docx), Excel (.xls, .xlsx), Images (.png, .jpg, .gif, .webp).`,
    };
  }

  // 1b. If base64/data_url payload is already present (service/API boundary), verify magic bytes immediately
  if (file.data_url && file.data_url.startsWith("data:")) {
    const prefixBytes = decodeBase64PrefixBytes(file.data_url);
    if (prefixBytes) {
      const sigResult = verifyFileMagicBytes(prefixBytes, file.name);
      if (!sigResult.isValid) {
        return sigResult;
      }
    }
  }

  // 2. Duplicate detection (case-insensitive check)
  const isDuplicate = existingFileNames.some(
    (name) => name.trim().toLowerCase() === file.name.trim().toLowerCase()
  );
  if (isDuplicate) {
    return {
      isValid: false,
      reason: "DUPLICATE",
      error: `File '${file.name}' is already attached. Remove the existing file before attaching a new version.`,
    };
  }

  // 3. Individual file size limit (10 MB)
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return {
      isValid: false,
      reason: "SIZE_PER_FILE",
      error: `File '${file.name}' (${formatBytes(file.size)}) exceeds the maximum individual limit of 10 MB.`,
    };
  }

  // 4. Combined total size limit (20 MB)
  const remainingCapacity = Math.max(0, MAX_TOTAL_SIZE_BYTES - currentTotalSizeBytes);
  if (currentTotalSizeBytes + file.size > MAX_TOTAL_SIZE_BYTES) {
    return {
      isValid: false,
      reason: "SIZE_TOTAL",
      error: `File '${file.name}' (${formatBytes(file.size)}) exceeds the remaining total capacity of ${formatBytes(
        remainingCapacity
      )}. (Current usage: ${formatBytes(currentTotalSizeBytes)} of 20 MB).`,
    };
  }

  return { isValid: true };
}

/**
 * What: Validates a batch of selected attachment files sequentially while tracking cumulative remaining size capacity.
 * Why: Prevents multi-file drag/drop batches from exceeding the total 25 MB budget across files.
 * When: Invoked when a user drops or selects multiple files in `AttachmentSection`.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-07 19:16 IST
 */
export function validateBatchAttachments<T extends { name: string; size: number; type?: string }>(
  incomingFiles: T[],
  currentAttachments: { name: string; size: number }[]
): IBatchValidationResult<T> {
  let runningTotal = currentAttachments.reduce((sum, a) => sum + (a.size || 0), 0);
  const existingNames = currentAttachments.map((a) => a.name);

  const accepted: { file: T; size: number; name: string }[] = [];
  const rejected: { file: T; size: number; name: string; error: string; reason: string }[] = [];

  for (const item of incomingFiles) {
    const result = validateAttachment(item, runningTotal, existingNames);
    if (result.isValid) {
      accepted.push({ file: item, size: item.size, name: item.name });
      existingNames.push(item.name);
      runningTotal += item.size;
    } else {
      rejected.push({
        file: item,
        size: item.size,
        name: item.name,
        error: result.error || "File rejected by attachment validation rules.",
        reason: result.reason || "SIZE_TOTAL",
      });
    }
  }

  return {
    accepted,
    rejected,
    newTotalSize: runningTotal,
  };
}
