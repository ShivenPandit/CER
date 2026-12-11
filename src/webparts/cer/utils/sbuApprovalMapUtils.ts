import { ISbuApprovalEntry, IUserRoleAssignment, SbuApprovalMap } from "../models/UserModel";
import { ISBUItem } from "../models/CERModel";
import { ROLE_MATRIX_SBUS, ROLE_MATRIX_SBU_CODES } from "../constants";

let dynamicSbuRegistry: ISBUItem[] = [];

/**
 * What: Registers dynamic SBU definitions fetched from SharePoint `SBUMaster` into the in-memory lookup registry.
 * Why: Allows `toStableSbuCode`, `toSbuDisplayName`, and `sbuApprovalMap` serialization to handle newly added SBUs dynamically without code deployments.
 * When: Invoked after fetching `SBUMaster` items on app initialization and Admin SBU creation.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function registerSbuItems(items: ISBUItem[]): void {
  dynamicSbuRegistry = Array.isArray(items) ? [...items] : [];
}

/**
 * What: Returns the currently registered list of dynamic `SBUMaster` items from memory.
 * Why: Provides synchronous access to SBU metadata across helper utilities without repeated async queries.
 * When: Read by UI dropdown helpers and fallback resolvers.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function getRegisteredSbuItems(): ISBUItem[] {
  return [...dynamicSbuRegistry];
}

const DISPLAY_TO_CODE_LOWER: Record<string, string> = {
  cbos: "CBOS",
  rava: "RAVA",
  "rj north": "RJ_NORTH",
  rj_north: "RJ_NORTH",
  "rj-north": "RJ_NORTH",
  rjnorth: "RJ_NORTH",
  "rj south": "RJ_SOUTH",
  rj_south: "RJ_SOUTH",
  "rj-south": "RJ_SOUTH",
  rjsouth: "RJ_SOUTH",
  all: "ALL",
};

const CODE_TO_DISPLAY: Record<string, string> = {
  CBOS: "CBOS",
  RAVA: "RAVA",
  RJ_NORTH: "RJ North",
  RJ_SOUTH: "RJ South",
  ALL: "All",
};

/**
 * What: Converts an SBU display name or code into a stable uppercase underscore key (e.g., `"RJ North"` -> `"RJ_NORTH"`).
 * Why: Ensures JSON keys in `sbuApprovalMap` remain immutable even if display formatting varies slightly across SharePoint lists.
 * When: Used before every `sbuApprovalMap` read, write, merge, or permission match.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function toStableSbuCode(sbuOrCode?: string | null): string {
  const trimmed = String(sbuOrCode || "").trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase().replace(/\s+/g, " ");

  // 1. Check dynamic SBU registry first
  for (const item of dynamicSbuRegistry) {
    if (
      (item.title && item.title.toLowerCase().trim() === lower) ||
      (item.sbuCode && item.sbuCode.toLowerCase().trim() === lower)
    ) {
      return item.sbuCode.trim().toUpperCase();
    }
  }

  // 2. Static lookup
  if (DISPLAY_TO_CODE_LOWER[lower]) {
    return DISPLAY_TO_CODE_LOWER[lower];
  }
  return trimmed
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/**
 * What: Resolves a stable SBU code back into its canonical SharePoint Choice display name (e.g., `"RJ_NORTH"` -> `"RJ North"`).
 * Why: Keeps the `CERRoleMatrix.sbu` Choice column and UI labels synchronized with `sbuApprovalMap` keys.
 * When: Called by `getSyncedSbusFromMap` and approval matrix display formatters.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function toSbuDisplayName(codeOrSbu?: string | null): string {
  const trimmed = String(codeOrSbu || "").trim();
  if (!trimmed) return "";
  const code = toStableSbuCode(trimmed);

  // 1. Check dynamic SBU registry first
  for (const item of dynamicSbuRegistry) {
    if (
      (item.sbuCode && item.sbuCode.toUpperCase().trim() === code) ||
      (item.title && item.title.toLowerCase().trim() === trimmed.toLowerCase())
    ) {
      return item.title;
    }
  }

  // 2. Static lookup
  if (CODE_TO_DISPLAY[code]) {
    return CODE_TO_DISPLAY[code];
  }
  return trimmed;
}

/**
 * What: Returns the canonical role title (`Finance`, `CER Owner`, `BU CFO`, `BU Director`, `VOGL CFO`, `VOGL CEO`) for a numeric approval level.
 * Why: Standardizes role title labels when creating or migrating entries where explicit title strings are absent.
 * When: Invoked by `normalizeLevelsAndTitles` and Role Matrix builders.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function getDefaultRoleTitleForLevel(level: number): string {
  switch (Number(level)) {
    case 1:
      return "Finance";
    case 2:
      return "Project Owner";
    case 3:
      return "BU CFO";
    case 4:
      return "BU Director";
    case 5:
      return "VOGL CFO";
    case 6:
      return "VOGL CEO";
    default:
      return "Approver";
  }
}

/**
 * What: Maps an approver role title string (e.g., `"BU CFO"`, `"Level 3"`) to its sequential numeric workflow level.
 * Why: Recovers level numbers cleanly from legacy `approverRoleTitle` choices and text inputs.
 * When: Called during Role Matrix normalization and legacy data fallback parsing.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function mapRoleTitleToLevel(title?: string | null): number | null {
  const t = String(title || "").toLowerCase().trim();
  if (!t) return null;
  if (t === "finance" || (t.indexOf("finance") !== -1 && t.indexOf("corporate") === -1 && t.indexOf("cfo") === -1)) {
    return 1;
  }
  if (t.indexOf("project owner") !== -1 || t === "owner") {
    return 2;
  }
  if (t.indexOf("bu cfo") !== -1 || (t.indexOf("cfo") !== -1 && t.indexOf("vogl") === -1)) {
    return 3;
  }
  if (t.indexOf("bu director") !== -1 || (t.indexOf("director") !== -1 && t.indexOf("vogl") === -1)) {
    return 4;
  }
  if (t.indexOf("vogl cfo") !== -1) {
    return 5;
  }
  if (t.indexOf("vogl ceo") !== -1 || t.indexOf("ceo") !== -1) {
    return 6;
  }
  const match = t.match(/l(?:evel)?\s*(\d+)/i);
  if (match) {
    const num = parseInt(match[1], 10);
    if (!isNaN(num) && num >= 1 && num <= 7) return num;
  }
  return null;
}

/**
 * What: Normalizes approval levels and role titles so levels are sorted ascending, deduplicated, and aligned 1:1 with titles.
 * Why: Prevents misaligned parallel arrays or duplicate stage entries in `sbuApprovalMap`.
 * When: Called internally by `parseSbuApprovalMap`, `serializeSbuApprovalMap`, and `updateSbuInApprovalMap`.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function normalizeLevelsAndTitles(
  rawLevels: Array<number | string>,
  rawTitles?: string[]
): ISbuApprovalEntry {
  const levelSet = new Set<number>();
  for (const val of rawLevels || []) {
    const num = Number(val);
    if (!isNaN(num) && num >= 1 && num <= 7) {
      levelSet.add(num);
    }
  }
  for (const title of rawTitles || []) {
    const inferred = mapRoleTitleToLevel(title);
    if (inferred !== null && (!rawLevels || rawLevels.length === 0)) {
      levelSet.add(inferred);
    }
  }

  const levels = Array.from(levelSet).sort((a, b) => a - b);
  const roleTitles = levels.map((lvl) => {
    const matched = (rawTitles || []).find((t) => mapRoleTitleToLevel(t) === lvl);
    return (matched || getDefaultRoleTitleForLevel(lvl)).trim();
  });

  return { levels, roleTitles };
}

/**
 * What: Strips accidental SharePoint Rich Text HTML markup and decodes entities before `JSON.parse`.
 * Why: Prevents `SyntaxError` failures if a SharePoint list column returns HTML-wrapped or entity-escaped JSON.
 * When: Called inside `parseSbuApprovalMap` whenever reading `sbuApprovalMap` as a string.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function stripHtmlForJson(raw: string): string {
  if (!raw) return "";
  if (raw.indexOf("<") === -1 && raw.indexOf("&") === -1) return raw.trim();
  return raw
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .trim();
}

/**
 * What: Parses a raw SharePoint `sbuApprovalMap` JSON string or object into a normalized `SbuApprovalMap`.
 * Why: Normalizes legacy array formats, mixed-case SBU keys, and level-title pairs into one canonical dictionary.
 * When: Invoked whenever reading user role matrix records from SharePoint or mock data.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function parseSbuApprovalMap(rawVal: unknown): SbuApprovalMap {
  if (!rawVal) return {};

  let parsedObj: unknown = rawVal;
  if (typeof rawVal === "string") {
    const cleaned = stripHtmlForJson(rawVal);
    if (!cleaned) return {};
    try {
      parsedObj = JSON.parse(cleaned);
    } catch {
      return {};
    }
  }

  if (!parsedObj || typeof parsedObj !== "object" || Array.isArray(parsedObj)) {
    return {};
  }

  const result: SbuApprovalMap = {};
  const objMap = parsedObj as Record<string, any>;
  for (const rawKey of Object.keys(objMap)) {
    const rawEntry = objMap[rawKey];
    const code = toStableSbuCode(rawKey);
    if (!code) continue;

    let levelsInput: Array<number | string> = [];
    let titlesInput: string[] = [];

    if (Array.isArray(rawEntry)) {
      levelsInput = rawEntry;
    } else if (rawEntry && typeof rawEntry === "object") {
      if (Array.isArray(rawEntry.levels)) {
        levelsInput = rawEntry.levels;
      } else if (rawEntry.level !== undefined) {
        levelsInput = [rawEntry.level];
      }
      if (Array.isArray(rawEntry.roleTitles)) {
        titlesInput = rawEntry.roleTitles.map(String);
      } else if (Array.isArray(rawEntry.approverRoleTitles)) {
        titlesInput = rawEntry.approverRoleTitles.map(String);
      }
    }

    const entry = normalizeLevelsAndTitles(levelsInput, titlesInput);
    if (entry.levels.length > 0) {
      if (result[code]) {
        const merged = normalizeLevelsAndTitles(
          result[code].levels.concat(entry.levels),
          result[code].roleTitles.concat(entry.roleTitles)
        );
        result[code] = merged;
      } else {
        result[code] = entry;
      }
    }
  }

  return result;
}

/**
 * What: Serializes an `SbuApprovalMap` object into a deterministic JSON string (returning `""` when empty).
 * Why: Orders keys canonically according to active `SBUMaster` sort order so SharePoint writes stay predictable and diff-clean.
 * When: Called before persisting `sbuApprovalMap` back to the `CERRoleMatrix` SharePoint list.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function serializeSbuApprovalMap(map?: SbuApprovalMap | null): string {
  if (!map) return "";
  const cleaned: SbuApprovalMap = {};
  const orderedCodes = [
    ...(dynamicSbuRegistry.length > 0
      ? dynamicSbuRegistry.map((s) => s.sbuCode)
      : ROLE_MATRIX_SBUS.map((s) => ROLE_MATRIX_SBU_CODES[s])),
    ...Object.keys(map).sort(),
  ];
  const seen = new Set<string>();

  for (const rawKey of orderedCodes) {
    const code = toStableSbuCode(rawKey);
    if (!code || seen.has(code)) continue;
    seen.add(code);

    const matchingKey = Object.keys(map).find((k) => toStableSbuCode(k) === code);
    if (!matchingKey || !map[matchingKey]) continue;

    const entry = normalizeLevelsAndTitles(
      map[matchingKey].levels || [],
      map[matchingKey].roleTitles || []
    );
    if (entry.levels.length > 0) {
      cleaned[code] = entry;
    }
  }

  if (Object.keys(cleaned).length === 0) return "";
  return JSON.stringify(cleaned);
}

/**
 * What: Returns sorted canonical SharePoint Choice SBU display names synchronized with active keys in `map`.
 * Why: Keeps the SharePoint `sbu` multi-choice column aligned with the SBU keys present inside `sbuApprovalMap`.
 * When: Called during role matrix saves and user record updates in `SharePointCERDataService` and `LocalMockCERDataService`.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function getSyncedSbusFromMap(map?: SbuApprovalMap | null): string[] {
  if (!map) return [];
  const activeDisplays = new Set<string>();
  for (const k of Object.keys(map)) {
    const entry = map[k];
    if (!entry || !Array.isArray(entry.levels) || entry.levels.length === 0) continue;
    const display = toSbuDisplayName(k);
    if (display) activeDisplays.add(display);
  }

  if (dynamicSbuRegistry.length > 0) {
    const sortedRegistered = [...dynamicSbuRegistry]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((s) => s.title)
      .filter((title) => activeDisplays.has(title));
    const extras = Array.from(activeDisplays)
      .filter((s) => !dynamicSbuRegistry.some((d) => d.title.toLowerCase() === s.toLowerCase()))
      .sort();
    return [...sortedRegistered, ...extras];
  }

  const orderedKnown = ROLE_MATRIX_SBUS.filter((s) => activeDisplays.has(s));
  const extras = Array.from(activeDisplays)
    .filter((s) => (ROLE_MATRIX_SBUS as readonly string[]).indexOf(s) === -1)
    .sort();
  return [...orderedKnown, ...extras];
}

/**
 * What: Immutably updates only `targetSbu`'s levels and titles inside `existingMap`, preserving all other SBUs untouched.
 * Why: Prevents editing approvers in one SBU (e.g., RJ South) from overwriting assignments in another SBU (e.g., RJ North). Passing empty `newLevels` removes `targetSbu` cleanly.
 * When: Called on Role Matrix batch saves and single-SBU role revocations/assignments.
 * Created By / Modified By: Shiven Pandit
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-12-11 12:30 IST
 */
export function updateSbuInApprovalMap(
  existingMap: SbuApprovalMap | undefined | null,
  targetSbu: string,
  newLevels: number[],
  newTitles?: string[]
): SbuApprovalMap {
  const next: SbuApprovalMap = {};
  if (existingMap) {
    for (const k of Object.keys(existingMap)) {
      const entry = existingMap[k];
      const code = toStableSbuCode(k);
      if (!code || !entry) continue;
      const normEntry = normalizeLevelsAndTitles(entry.levels || [], entry.roleTitles || []);
      if (normEntry.levels.length > 0) {
        next[code] = normEntry;
      }
    }
  }

  const targetCode = toStableSbuCode(targetSbu);
  if (!targetCode) return next;

  const normalizedTarget = normalizeLevelsAndTitles(newLevels || [], newTitles);
  if (normalizedTarget.levels.length > 0) {
    next[targetCode] = normalizedTarget;
  } else {
    delete next[targetCode];
  }

  return next;
}

/**
 * What: Additively merges a single `(sbu, level)` assignment into an existing `SbuApprovalMap`.
 * Why: Preserves all existing SBU mappings and other approval levels when adding one role assignment incrementally.
 * When: Called by `assignUserRole` or when reconstructing per-SBU maps from flat records.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function mergeSingleAssignmentIntoMap(
  existingMap: SbuApprovalMap | undefined | null,
  targetSbu: string,
  level?: number,
  title?: string
): SbuApprovalMap {
  const existingCopy = updateSbuInApprovalMap(existingMap, "", []);
  const targetCode = toStableSbuCode(targetSbu);
  if (!targetCode || level === undefined || level === null) return existingCopy;

  const curr = existingCopy[targetCode] || { levels: [], roleTitles: [] };
  const merged = normalizeLevelsAndTitles(
    curr.levels.concat([Number(level)]),
    title ? curr.roleTitles.concat([title]) : curr.roleTitles
  );
  if (merged.levels.length > 0) {
    existingCopy[targetCode] = merged;
  }
  return existingCopy;
}

/**
 * What: Builds an initial `SbuApprovalMap` from legacy flat SharePoint multi-choice columns (`sbu`, `approverLevel`, `approverRoleTitle`).
 * Why: Guarantees seamless backward compatibility for older `CERRoleMatrix` rows that have not yet been migrated to `sbuApprovalMap`.
 * When: Triggered during `getUserRoles` fallback parsing whenever `sbuApprovalMap` is empty or missing.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function buildLegacyFallbackMap(
  parsedSbus: string[],
  parsedLevels: number[],
  parsedTitles: string[]
): SbuApprovalMap {
  const map: SbuApprovalMap = {};
  if (!parsedLevels || parsedLevels.length === 0) return map;

  const effectiveSbus = parsedSbus && parsedSbus.length > 0 ? parsedSbus : ["All"];
  const normEntry = normalizeLevelsAndTitles(parsedLevels, parsedTitles);
  if (normEntry.levels.length === 0) return map;

  for (const sbu of effectiveSbus) {
    const code = toStableSbuCode(sbu);
    if (code) {
      map[code] = {
        levels: [...normEntry.levels],
        roleTitles: [...normEntry.roleTitles],
      };
    }
  }
  return map;
}

/**
 * What: Reconstructs the full `SbuApprovalMap` for a user across expanded `IUserRoleAssignment` entries.
 * Why: Combines per-SBU expanded rows back into a unified map before saving changes or checking permissions.
 * When: Used when updating a user's `CERRoleMatrix` record from expanded in-memory role items.
 * Created: 2026-11-26 12:52 IST
 * Last Modified: 2026-11-26 12:52 IST
 */
export function reconstructUserSbuMapFromRoles(rolesForUser: IUserRoleAssignment[]): SbuApprovalMap {
  let map: SbuApprovalMap = {};
  for (const r of rolesForUser) {
    if (r.sbu_approval_map && Object.keys(r.sbu_approval_map).length > 0) {
      const parsed = parseSbuApprovalMap(r.sbu_approval_map);
      for (const code of Object.keys(parsed)) {
        const entry = parsed[code];
        const existing = map[code];
        if (existing) {
          map[code] = normalizeLevelsAndTitles(
            existing.levels.concat(entry.levels),
            existing.roleTitles.concat(entry.roleTitles)
          );
        } else {
          map[code] = { levels: [...entry.levels], roleTitles: [...entry.roleTitles] };
        }
      }
    } else if (r.sbu && r.approval_level !== undefined && r.approval_level !== null) {
      map = mergeSingleAssignmentIntoMap(map, r.sbu, r.approval_level, r.approver_role_title);
    }
  }
  return map;
}
