/**
 * Date utility helpers for CER Proposal duration calculation and formatting.
 */

/**
 * What: Calculates the exact calendar day difference between start and completion dates.
 * Why: Uses UTC midnight timestamps to avoid daylight saving or timezone shift off-by-one errors.
 * When: Invoked during form validation and duration auto-calculation whenever start/completion dates change.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-12 12:40 IST
 */
export function calculateExactDays(startDateStr?: string, endDateStr?: string): number {
  if (!startDateStr || !endDateStr) return 0;
  const sParts = startDateStr.split("-").map(Number);
  const eParts = endDateStr.split("-").map(Number);
  if (sParts.length !== 3 || eParts.length !== 3) return 0;
  const [sy, sm, sd] = sParts;
  const [ey, em, ed] = eParts;
  if (!sy || !sm || !sd || !ey || !em || !ed) return 0;

  const startUtc = Date.UTC(sy, sm - 1, sd);
  const endUtc = Date.UTC(ey, em - 1, ed);
  const diffMs = endUtc - startUtc;
  if (diffMs < 0) return 0;
  return Math.round(diffMs / (1000 * 60 * 60 * 24));
}

/**
 * What: Calculates approximate duration in months from an exact day count.
 * Why: Provides a month-based equivalent using a standard 30-day divisor when month display is requested.
 * When: Called when converting day durations for summary displays or reporting views.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-12 12:40 IST
 */
export function calculateMonthsFromDays(days: number): number {
  if (days <= 0) return 0;
  const rawMonths = days / 30.4375;
  if (rawMonths < 1) {
    return Math.round(rawMonths * 10) / 10;
  }
  return Math.round(rawMonths);
}

/**
 * What: Formats a day count into a human-readable duration label (`Days` or `Months`).
 * Why: Standardizes singular/plural duration text across View CER, Approval Queue, PDF, and Excel exports.
 * When: Rendered on proposal headers, summary grids, and exported documents.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-12 12:40 IST
 */
export function formatDuration(days: number, unit: "days" | "months" = "days"): string {
  if (days <= 0) return "0 Days";
  if (unit === "months") {
    const months = calculateMonthsFromDays(days);
    return `${months} ${months === 1 ? "Month" : "Months"}`;
  }
  return `${days} ${days === 1 ? "Day" : "Days"}`;
}

/**
 * Phasing period column labels based on Indian Fiscal Year (Apr 1 - Mar 31).
 */
export interface IPhasingPeriodLabels {
  ph_till_label: string;
  ph_fy_label: string;
  ph_beyond_label: string;
}

/**
 * Calculates dynamic expenditure phasing column labels based on the Indian Fiscal Year (Apr 1 - Mar 31).
 *
 * Rules:
 * - If current month is before April (Jan, Feb, Mar): The current fiscal year began on April 1 of (currentYear - 1).
 * - If current month is April or later (Apr - Dec): The current fiscal year began on April 1 of currentYear.
 *
 * Examples:
 * - In October 2026:
 *   - ph_till_label: "Till Mar 2026"
 *   - ph_fy_label: "FY 2026-27"
 *   - ph_beyond_label: "Beyond FY 2026-27"
 * - In April 2027:
 *   - ph_till_label: "Till Mar 2027"
 *   - ph_fy_label: "FY 2027-28"
 *   - ph_beyond_label: "Beyond FY 2027-28"
 * When: Called when rendering Section C/E expenditure phasing column headers and Excel/PDF phasing tables.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-12-14 17:22 IST
 */
export function getCurrentFiscalYearPhasingLabels(referenceDate: Date = new Date()): IPhasingPeriodLabels {
  return getPhasingLabelsForFyStartYear(parseFyStartYear(undefined, referenceDate));
}

/**
 * What: Resolves the 4-digit starting calendar year from any Indian FY string or label (`"2026-2027"`, `"FY 26-27"`, `"FY 2026-27"`).
 * Why: Unifies FY dropdown selections, legacy saved `ph_fy_label` values, and report filters onto a single numeric start-year parser.
 * When: Called by `getPhasingLabelsFromFyString`, `getSelectableFiscalYearOptions`, and `formatFiscalYearDisplayRange`.
 * Created By / Modified By: Shiven Pandit
 * Created: 2026-12-14 16:30 IST
 * Last Modified: 2026-12-14 16:30 IST
 */
export function parseFyStartYear(fyOrLabel?: string, referenceDate: Date = new Date()): number {
  if (fyOrLabel) {
    const trimmed = String(fyOrLabel).trim();
    const m = trimmed.match(/(?:FY\s*)?(\d{2,4})\s*[-/]\s*(\d{2,4})/i);
    if (m) {
      let start = parseInt(m[1], 10);
      if (start < 100) start += 2000;
      if (!isNaN(start) && start >= 1900 && start <= 2200) {
        return start;
      }
    }
  }
  const month = referenceDate.getMonth();
  const fullYear = referenceDate.getFullYear();
  return month >= 3 ? fullYear : fullYear - 1;
}

/**
 * What: Formats any FY string (`"FY 2026-27"`, `"FY 26-27"`, `"2026-2027"`) as clean `"2026-27"` display text.
 * Why: Standardizes all Financial Year selectors, badges, filters, and Excel exports to concise `YYYY-YY` format (`2025-26`, `2026-27`, `2027-28`).
 * When: Rendered inside `PhasingSection`, `ReportsView`, and `ExcelExportService`.
 * Created: 2026-12-14 16:30 IST
 * Last Modified: 2026-12-14 17:15 IST
 */
export function formatFiscalYearDisplayRange(fyOrLabel?: string, referenceDate: Date = new Date()): string {
  const start = parseFyStartYear(fyOrLabel, referenceDate);
  const end2 = ("0" + ((start + 1) % 100)).slice(-2);
  return `${start}-${end2}`;
}

/**
 * Option metadata for the Expenditure Phasing Financial Year dropdown.
 */
export interface IFiscalYearOption {
  phFyLabel: string;
  canonicalFy: string;
  displayLabel: string;
  periodTag: "previous" | "current" | "next" | "historical";
  labels: IPhasingPeriodLabels;
}

/**
 * What: Computes the 3 phasing column labels (`Till Mar YYYY`, `FY YYYY-YY`, `Beyond FY YYYY-YY`) for a 4-digit FY start year.
 * Why: Ensures changing the FY selector updates all three Expenditure Phasing columns and SharePoint `ph*Label` fields cleanly in full-year format.
 * When: Invoked by `getPhasingLabelsFromFyString`, `getCurrentFiscalYearPhasingLabels`, and `resolveNormalizedPhasingLabels`.
 * Created: 2026-12-14 16:30 IST
 * Last Modified: 2026-12-14 17:22 IST
 */
export function getPhasingLabelsForFyStartYear(fyStartYear: number): IPhasingPeriodLabels {
  const fyEndYear = fyStartYear + 1;
  const end2 = ("0" + (fyEndYear % 100)).slice(-2);
  return {
    ph_till_label: `Till Mar ${fyStartYear}`,
    ph_fy_label: `FY ${fyStartYear}-${end2}`,
    ph_beyond_label: `Beyond FY ${fyStartYear}-${end2}`,
  };
}

/**
 * What: Normalizes any stored or legacy phasing labels (including older `"Till Mar'26"` / `"FY 26-27"` rows) into standardized `Till Mar 2026 | FY 2026-27 | Beyond FY 2026-27` format.
 * Why: Ensures existing SharePoint records render identically to new proposals in View CER, Change CER, PDF, and Excel exports without needing data migration.
 * When: Invoked by `PhasingSection`, `DisplayCERView`, `ChangeCERView`, `PDFExportService`, and `ExcelExportService`.
 * Created By / Modified By: Shiven Pandit
 * Created: 2026-12-14 17:22 IST
 * Last Modified: 2026-12-14 17:22 IST
 */
export function resolveNormalizedPhasingLabels(
  source?: {
    ph_till_label?: string;
    ph_fy_label?: string;
    ph_beyond_label?: string;
    created_date?: string;
    st_date?: string;
  } | null,
  fallbackDate: Date = new Date()
): IPhasingPeriodLabels {
  const refDate =
    source?.created_date && !isNaN(new Date(source.created_date).getTime())
      ? new Date(source.created_date)
      : source?.st_date && !isNaN(new Date(source.st_date).getTime())
      ? new Date(source.st_date)
      : fallbackDate;

  if (source?.ph_fy_label && String(source.ph_fy_label).trim()) {
    const m = String(source.ph_fy_label).match(/(?:FY\s*)?(\d{2,4})\s*[-/]\s*(\d{2,4})/i);
    if (m) {
      let start = parseInt(m[1], 10);
      if (start < 100) start += 2000;
      if (!isNaN(start) && start >= 1900 && start <= 2200) {
        return getPhasingLabelsForFyStartYear(start);
      }
    }
  }
  return getCurrentFiscalYearPhasingLabels(refDate);
}

/**
 * What: Resolves 3-column expenditure phasing labels from any FY selector value or label.
 * Why: Allows user-selected Previous/Current/Next FY changes to generate exact persisted column labels cleanly.
 * When: Triggered when the user selects a Financial Year in `PhasingSection`.
 * Created: 2026-12-14 16:30 IST
 * Last Modified: 2026-12-14 16:30 IST
 */
export function getPhasingLabelsFromFyString(
  fyOrLabel?: string,
  referenceDate: Date = new Date()
): IPhasingPeriodLabels {
  return getPhasingLabelsForFyStartYear(parseFyStartYear(fyOrLabel, referenceDate));
}

/**
 * What: Builds Previous, Current (default), and Next Financial Year dropdown options (preserving any older saved FY if provided).
 * Why: Lets initiators/owners pick Previous (`2025-2026`), Current (`2026-2027`), or Next (`2027-2028`) FY cleanly without losing older saved proposals on edit.
 * When: Rendered inside the `PhasingSection` Financial Year selector in `CreateCERView` and `ChangeCERView`.
 * Created By / Modified By: Shiven Pandit
 * Created: 2026-12-14 16:30 IST
 * Last Modified: 2026-12-14 16:30 IST
 */
export function getSelectableFiscalYearOptions(
  referenceDate: Date = new Date(),
  existingPhFyLabel?: string
): IFiscalYearOption[] {
  const currentStart = parseFyStartYear(undefined, referenceDate);
  const buildOption = (
    startYear: number,
    periodTag: IFiscalYearOption["periodTag"]
  ): IFiscalYearOption => {
    const labels = getPhasingLabelsForFyStartYear(startYear);
    const end2 = ("0" + ((startYear + 1) % 100)).slice(-2);
    return {
      phFyLabel: labels.ph_fy_label,
      canonicalFy: `FY ${startYear}-${end2}`,
      displayLabel: `${startYear}-${end2}`,
      periodTag,
      labels,
    };
  };

  const options: IFiscalYearOption[] = [
    buildOption(currentStart - 1, "previous"),
    buildOption(currentStart, "current"),
    buildOption(currentStart + 1, "next"),
  ];

  if (existingPhFyLabel && existingPhFyLabel.trim()) {
    const existingStart = parseFyStartYear(existingPhFyLabel, referenceDate);
    if (!options.some((o) => parseFyStartYear(o.phFyLabel) === existingStart)) {
      options.unshift(buildOption(existingStart, "historical"));
      options.sort((a, b) => parseFyStartYear(a.phFyLabel) - parseFyStartYear(b.phFyLabel));
    }
  }

  return options;
}

/**
 * What: Returns the current Indian Fiscal Year string (e.g., "FY 2026-27").
 * Why: Aligns CER reporting filters and fiscal phasing labels with the April 1 - March 31 Indian FY calendar.
 * When: Called on proposal creation, reporting filter initialization, and audit timestamps.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-12 12:40 IST
 */
export function getCurrentFiscalYearString(referenceDate: Date = new Date()): string {
  const month = referenceDate.getMonth(); // 0 = Jan, 3 = Apr
  const fullYear = referenceDate.getFullYear();
  const fyStartYear = month >= 3 ? fullYear : fullYear - 1;
  const endYear2Digit = ("0" + ((fyStartYear + 1) % 100)).slice(-2);
  return `FY ${fyStartYear}-${endYear2Digit}`;
}

/**
 * What: Computes the Indian Fiscal Year string (e.g., `"FY 2026-27"`) for a CER proposal.
 * Why: Derives reporting fiscal year deterministically from proposal created date, start date, saved phasing label, or proposal number.
 * When: Invoked across Reports & Analytics charts, Excel exports, and dashboard fiscal-year groupings.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-12 12:40 IST
 */
export function getProposalFiscalYear(proposal: {
  created_date?: string;
  st_date?: string;
  ph_fy_label?: string;
  proposal_no?: string;
  cerprno?: string;
}): string {
  // Priority 1: ph_fy_label (e.g. "FY 26-27" -> "FY 2026-27")
  if (proposal.ph_fy_label) {
    const m = proposal.ph_fy_label.match(/FY\s*(\d{2,4})[-/](\d{2,4})/i);
    if (m) {
      let start = parseInt(m[1], 10);
      let end = parseInt(m[2], 10);
      if (start < 100) start += 2000;
      if (end < 100) end += 2000;
      const end2Digit = ("0" + (end % 100)).slice(-2);
      return `FY ${start}-${end2Digit}`;
    }
  }

  // Priority 2: created_date or st_date
  const rawDate = proposal.created_date || proposal.st_date;
  if (rawDate) {
    const d = new Date(rawDate);
    if (!isNaN(d.getTime())) {
      return getCurrentFiscalYearString(d);
    }
  }

  // Priority 3: 4-digit year from proposal_no or cerprno (e.g. CER-2026-0001)
  const noStr = proposal.proposal_no || proposal.cerprno || "";
  const yearMatch = noStr.match(/20\d{2}/);
  if (yearMatch) {
    const year = parseInt(yearMatch[0], 10);
    const end2Digit = ("0" + ((year + 1) % 100)).slice(-2);
    return `FY ${year}-${end2Digit}`;
  }

  // Fallback to Current Fiscal Year
  return getCurrentFiscalYearString();
}

/**
 * What: Formats an ISO timestamp or date/time string into local 24-hour time (`HH:mm:ss`).
 * Why: Accurately converts SharePoint UTC ISO strings to the user's browser timezone for audit/history timestamps.
 * When: Used in Audit Trail tables, Approval History timelines, and Status History views.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-12 12:40 IST
 */
export function formatLocalTime(timestampOrTime?: string | Date): string {
  if (!timestampOrTime) return "";
  let d: Date;
  if (timestampOrTime instanceof Date) {
    d = timestampOrTime;
  } else {
    let str = String(timestampOrTime).trim();
    if (!str) return "";
    // If it's already an explicit HH:mm:ss without date or timezone info, return it
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(str)) {
      return str;
    }
    // If it's an ISO date without timezone indicator Z, treat as UTC
    if (str.includes("T") && !str.endsWith("Z") && !/[+-]\d{2}:\d{2}$/.test(str)) {
      str = str + "Z";
    }
    d = new Date(str);
  }
  if (isNaN(d.getTime())) return String(timestampOrTime);
  const pad2 = (n: number | string): string => ("0" + n).slice(-2);

  const hours = pad2(d.getHours());
  const minutes = pad2(d.getMinutes());
  const seconds = pad2(d.getSeconds());
  return `${hours}:${minutes}:${seconds}`;
}

/**
 * What: Formats an ISO timestamp or date string to a local calendar date (`YYYY-MM-DD`).
 * Why: Converts UTC SharePoint timestamps into the user's browser local calendar date consistently.
 * When: Used across list tables, audit entries, and form date normalizations.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-12 12:40 IST
 */
export function formatLocalDate(timestampOrDate?: string | Date): string {
  if (!timestampOrDate) return "";
  let d: Date;
  if (timestampOrDate instanceof Date) {
    d = timestampOrDate;
  } else {
    let str = String(timestampOrDate).trim();
    if (!str) return "";
    // If it's already just YYYY-MM-DD without time or timezone info, return it
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
      return str;
    }
    if (str.includes("T") && !str.endsWith("Z") && !/[+-]\d{2}:\d{2}$/.test(str)) {
      str = str + "Z";
    }
    d = new Date(str);
  }
  if (isNaN(d.getTime())) return String(timestampOrDate);
  const pad2 = (n: number | string): string => ("0" + n).slice(-2);
  const year = d.getFullYear();
  const month = pad2(d.getMonth() + 1);
  const day = pad2(d.getDate());
  return `${year}-${month}-${day}`;
}

/**
 * What: Extracts local date (`YYYY-MM-DD`), local time (`HH:mm:ss`), and ISO string from a `Date`.
 * Why: Supplies synchronized local date/time values for audit logging and SharePoint submission records.
 * When: Called when recording approval decisions, proposal changes, or audit events.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-12 12:40 IST
 */
export function getLocalComponents(date: Date = new Date()): { localDate: string; localTime: string; isoString: string } {
  const pad2 = (n: number | string): string => ("0" + n).slice(-2);
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  const seconds = pad2(date.getSeconds());
  return {
    localDate: `${year}-${month}-${day}`,
    localTime: `${hours}:${minutes}:${seconds}`,
    isoString: date.toISOString(),
  };
}

/**
 * What: Formats a date string or `Date` for Excel export as `DD-MMM-YYYY` (e.g., `03-Nov-2026`).
 * Why: Prevents regional MM/DD vs DD/MM ambiguity when spreadsheets are opened in Excel.
 * When: Invoked by `ExcelExportService` and report exports for date-only columns.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-12 12:40 IST
 */
export function formatExcelDate(dateVal?: string | Date): string {
  if (!dateVal) return "";
  let d: Date;
  if (dateVal instanceof Date) {
    d = dateVal;
  } else {
    const str = String(dateVal).trim();
    if (!str) return "";
    // If format is DD-MM-YYYY (e.g. 02-11-2026)
    if (/^\d{2}-\d{2}-\d{4}$/.test(str)) {
      const [day, m, y] = str.split("-");
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const mIdx = parseInt(m, 10) - 1;
      return `${day}-${months[mIdx] || m}-${y}`;
    }
    // If format is YYYY-MM-DD
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
      const [y, m, day] = str.split("-");
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const mIdx = parseInt(m, 10) - 1;
      return `${day}-${months[mIdx] || m}-${y}`;
    }
    let parseStr = str;
    if (parseStr.includes("T") && !parseStr.endsWith("Z") && !/[+-]\d{2}:\d{2}$/.test(parseStr)) {
      parseStr = parseStr + "Z";
    }
    d = new Date(parseStr);
  }
  if (isNaN(d.getTime())) return String(dateVal);
  const pad2 = (n: number | string): string => ("0" + n).slice(-2);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = pad2(d.getDate());
  const month = months[d.getMonth()];
  const year = d.getFullYear();
  return `${day}-${month}-${year}`;
}

/**
 * What: Formats a UTC timestamp or `Date` into local timezone `DD-MMM-YYYY HH:mm:ss` for Excel export.
 * Why: Ensures SharePoint Created/Modified and approval action timestamps export cleanly in user local time.
 * When: Called by `ExcelExportService` and Report Excel downloads.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-12 12:40 IST
 */
export function formatExcelDateTime(timestampOrDate?: string | Date): string {
  if (!timestampOrDate) return "";
  let d: Date;
  if (timestampOrDate instanceof Date) {
    d = timestampOrDate;
  } else {
    let str = String(timestampOrDate).trim();
    if (!str) return "";
    // If date-only string without time
    if (!str.includes("T") && !str.includes(":") && !str.includes(" ")) {
      return formatExcelDate(str);
    }
    if (str.includes("T") && !str.endsWith("Z") && !/[+-]\d{2}:\d{2}$/.test(str)) {
      str = str + "Z";
    }
    d = new Date(str);
  }
  if (isNaN(d.getTime())) return String(timestampOrDate);
  const pad2 = (n: number | string): string => ("0" + n).slice(-2);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const day = pad2(d.getDate());
  const month = months[d.getMonth()];
  const year = d.getFullYear();
  const hours = pad2(d.getHours());
  const minutes = pad2(d.getMinutes());
  const seconds = pad2(d.getSeconds());
  return `${day}-${month}-${year} ${hours}:${minutes}:${seconds}`;
}

