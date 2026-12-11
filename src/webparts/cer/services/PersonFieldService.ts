/**
 * Reusable SharePoint Person or Group Field Service
 *
 * Provides a robust, strongly-typed layer for resolving, reading, formatting,
 * and saving SharePoint Person or Group fields (SPFieldUser).
 *
 * Key Capabilities:
 * - Direct integration with DirectoryPeoplePicker and Entra ID / Microsoft 365 identities.
 * - Supported SharePoint REST `ensureUser` execution with site-context-aware caching.
 * - Accurate payload generation for single-person (`FieldNameId: number | null`)
 *   and multi-person (`FieldNameId: { results: number[] }`) columns.
 * - Resilient OData item extraction supporting expanded (`$expand=FieldName`),
 *   flat (`FieldNameId`), and fallback legacy structures.
 * - Explicit error reporting for missing, invalid, or unauthorized identities.
 *
 * @module PersonFieldService
 */

import { SPHttpClient, SPHttpClientResponse } from "@microsoft/sp-http";
import { IDirectoryUser, resolveDirectoryUserEmail } from "../models/UserModel";
import { normalizeUserLogon } from "../utils/sanitizationUtils";

// ---------------------------------------------------------------------------
// Types & Interfaces
// ---------------------------------------------------------------------------

/** Normalized SharePoint User representation returned by ensureUser or list queries */
export interface ISharePointUser {
  Id: number;
  Title: string;
  Email: string;
  LoginName: string;
  IsSiteAdmin?: boolean;
}

/** Normalized identity extraction result from a SharePoint list item */
export interface INormalizedPersonValue {
  id?: number;
  name: string;
  email: string;
  loginName: string;
}

// ---------------------------------------------------------------------------
// PersonFieldService Implementation
// ---------------------------------------------------------------------------

export class PersonFieldService {
  /**
   * Site-context-aware in-memory cache for resolved SharePoint users.
   * Keyed by: `${siteUrl.toLowerCase()}::${normalizedLogon}`
   * Invariant Site User IDs are preserved across operations to eliminate redundant network calls.
   */
  private static _userCache = new Map<string, { user: ISharePointUser; timestamp: number }>();
  private static _inFlightUserResolutions = new Map<string, Promise<ISharePointUser>>();
  private static readonly CACHE_TTL_MS = 600000; // 10 minutes

  /**
   * What: Normalizes a user identifier by stripping SharePoint claims prefixes, trimming, and lowercasing.
   * Why: Delegates to `normalizeUserLogon` so PersonField caching keys stay consistent.
   * When: Called before cache lookups in `resolveUser`.
   * Created: 2026-10-27 23:57 IST
   * Last Modified: 2026-11-24 14:28 IST
   */
  public static normalizeLogon(identifier?: string): string {
    return normalizeUserLogon(identifier);
  }

  /**
   * What: Clears cached `ISharePointUser` resolutions globally or for a single site URL.
   * Why: Prevents stale Site User IDs across test runs or explicit permission refreshes.
   * When: Called during cache resets and unit tests.
   * Created: 2026-10-27 23:57 IST
   * Last Modified: 2026-11-24 14:28 IST
   */
  public static clearCache(siteUrl?: string): void {
    if (siteUrl) {
      const prefix = `${siteUrl.toLowerCase()}::`;
      for (const key of Array.from(this._userCache.keys())) {
        if (key.startsWith(prefix)) {
          this._userCache.delete(key);
        }
      }
    } else {
      this._userCache.clear();
    }
  }

  /**
   * Resolves a user identity to a valid SharePoint Site User ID using the supported REST ensureUser API.
   *
   * @param client - The SPFx SPHttpClient instance
   * @param siteUrl - Target SharePoint site collection URL
   * @param identity - Email, UPN, or Directory user object
   * @returns Strongly-typed ISharePointUser containing valid integer Id
   * What: Resolves an email/UPN/directory user to a valid SharePoint Site User ID via `_api/web/ensureUser` with in-flight deduplication and site-scoped caching.
   * Why: Ensures Person/Group fields write valid numeric SharePoint User IDs even for directory users who never visited the site.
   * When: Awaited before saving CER Owner, Initiator, or Role Matrix User lookups.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 23:57 IST
   * Last Modified: 2026-11-24 14:28 IST
   */
  public static async resolveUser(
    client: SPHttpClient,
    siteUrl: string,
    identity: string | Partial<IDirectoryUser>
  ): Promise<ISharePointUser> {
    if (!client) {
      throw new Error("[PersonFieldService] SPHttpClient instance is required to resolve users.");
    }
    if (!siteUrl || !siteUrl.trim()) {
      throw new Error("[PersonFieldService] SharePoint siteUrl is required to resolve users in the correct context.");
    }

    let rawLogon = "";
    if (typeof identity === "string") {
      rawLogon = identity.trim();
    } else if (identity && typeof identity === "object") {
      rawLogon = resolveDirectoryUserEmail(identity) || identity.userPrincipalName || identity.mail || "";
    }

    if (!rawLogon) {
      throw new Error("[PersonFieldService] Cannot resolve user: No valid email or userPrincipalName provided.");
    }

    const normLogon = this.normalizeLogon(rawLogon);
    const cacheKey = `${siteUrl.toLowerCase()}::${normLogon}`;
    const now = Date.now();

    const cached = this._userCache.get(cacheKey);
    if (cached && (now - cached.timestamp < this.CACHE_TTL_MS)) {
      return cached.user;
    }

    const inFlight = this._inFlightUserResolutions.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const resolutionPromise = (async () => {
      try {
        const endpoint = `${siteUrl.replace(/\/+$/, "")}/_api/web/ensureUser`;
        const response: SPHttpClientResponse = await client.post(
          endpoint,
          SPHttpClient.configurations.v1,
          {
            headers: {
              Accept: "application/json;odata=nometadata",
              "Content-Type": "application/json;odata=verbose",
            },
            body: JSON.stringify({ logonName: rawLogon }),
          }
        );

        if (!response.ok) {
          const errText = await response.text().catch(() => "");
          throw new Error(
            `[PersonFieldService] Failed to resolve user '${rawLogon}' in SharePoint site (${response.status}): ${errText || response.statusText}`
          );
        }

        const data = await response.json();
        const id = Number(data.Id || data.id);
        if (!id || isNaN(id) || id <= 0) {
          throw new Error(`[PersonFieldService] ensureUser returned invalid or non-positive User ID for '${rawLogon}'.`);
        }

        const resolvedUser: ISharePointUser = {
          Id: id,
          Title: String(data.Title || data.title || (typeof identity === "object" ? identity.displayName : "") || rawLogon),
          Email: String(data.Email || data.email || data.EMail || (typeof identity === "object" ? identity.mail : "") || rawLogon),
          LoginName: String(data.LoginName || data.loginName || rawLogon),
          IsSiteAdmin: !!data.IsSiteAdmin,
        };

        const resolvedTimestamp = Date.now();
        this._userCache.set(cacheKey, { user: resolvedUser, timestamp: resolvedTimestamp });
        this._userCache.set(`${siteUrl.toLowerCase()}::id::${id}`, { user: resolvedUser, timestamp: resolvedTimestamp });
        if (resolvedUser.Email) {
          this._userCache.set(`${siteUrl.toLowerCase()}::${this.normalizeLogon(resolvedUser.Email)}`, { user: resolvedUser, timestamp: resolvedTimestamp });
        }
        return resolvedUser;
      } finally {
        this._inFlightUserResolutions.delete(cacheKey);
      }
    })();

    this._inFlightUserResolutions.set(cacheKey, resolutionPromise);
    return resolutionPromise;
  }

  /**
   * Resolves a SharePoint user by their integer User ID via /_api/web/getUserById.
   * Caches results in memory to avoid repeated network round-trips.
   *
   * @param client - SPHttpClient instance
   * @param siteUrl - Absolute site URL
   * @param userId - Integer user ID in site collection User Information List
   * What: Resolves an existing SharePoint numeric User ID into full `ISharePointUser` metadata via `getuserbyid`.
   * When: Called when Role Matrix or list items expose only a numeric `UserId` without expanded `$select` properties.
   * Created: 2026-10-27 23:57 IST
   * Last Modified: 2026-11-24 14:28 IST
   */
  public static async resolveUserById(
    client: SPHttpClient,
    siteUrl: string,
    userId: number
  ): Promise<ISharePointUser | null> {
    if (!client || !siteUrl || !userId || isNaN(userId) || userId <= 0) return null;

    const cacheKey = `${siteUrl.toLowerCase()}::id::${userId}`;
    const now = Date.now();
    const cached = this._userCache.get(cacheKey);
    if (cached && (now - cached.timestamp < this.CACHE_TTL_MS)) {
      return cached.user;
    }

    try {
      const endpoint = `${siteUrl.replace(/\/+$/, "")}/_api/web/getUserById(${userId})?$select=Id,Title,Email,LoginName,IsSiteAdmin`;
      let response: SPHttpClientResponse = await client.get(
        endpoint,
        SPHttpClient.configurations.v1,
        {
          headers: {
            Accept: "application/json;odata=nometadata",
          },
        }
      );
      if (!response.ok) {
        // Fallback to odata=verbose which is universally supported by SharePoint User endpoints
        response = await client.get(
          endpoint,
          SPHttpClient.configurations.v1,
          {
            headers: {
              Accept: "application/json;odata=verbose",
            },
          }
        );
      }
      if (!response.ok) {
        return null;
      }
      const rawData = await response.json();
      const data = rawData?.d || rawData;
      let email = String(data.Email || data.email || data.EMail || "").trim();
      const loginName = String(data.LoginName || data.loginName || "").trim();
      const title = String(data.Title || data.title || "").trim();

      // If email is empty (common for federated/vendor guest accounts), extract email from LoginName
      if (!email && loginName) {
        const claimsStripped = loginName.replace(/^i:0#\.f\|membership\|/i, "");
        if (claimsStripped.indexOf("#ext#") !== -1) {
          const upnPart = claimsStripped.split("#ext#")[0];
          const lastUnderscore = upnPart.lastIndexOf("_");
          if (lastUnderscore > 0) {
            email = `${upnPart.substring(0, lastUnderscore)}@${upnPart.substring(lastUnderscore + 1)}`;
          }
        } else if (claimsStripped.indexOf("@") !== -1) {
          email = claimsStripped;
        }
      }

      const resolved: ISharePointUser = {
        Id: Number(data.Id || userId),
        Title: title,
        Email: email,
        LoginName: loginName,
        IsSiteAdmin: !!data.IsSiteAdmin,
      };
      this._userCache.set(cacheKey, { user: resolved, timestamp: now });
      return resolved;
    } catch {
      return null;
    }
  }

  /**
   * Formats a single-person field payload for SharePoint REST POST or MERGE operations.
   *
   * In SharePoint REST API, single-person fields with internal name `FieldName` MUST be saved
   * as `FieldNameId: <number>` (or `FieldNameId: null` to clear optional fields).
   *
   * @param internalFieldName - Internal name of the Person column (e.g. "User")
   * @param user - Resolved SharePoint user object, integer ID, or null
   * What: Builds the `<FieldName>Id` payload property expected by SharePoint REST `POST`/`MERGE` calls for single-person columns.
   * When: Called when constructing Role Matrix or CER proposal write payloads.
   * Created: 2026-10-27 23:57 IST
   * Last Modified: 2026-11-24 14:28 IST
   */
  public static formatPersonFieldPayload(
    internalFieldName: string,
    user: ISharePointUser | number | null | undefined
  ): Record<string, any> {
    if (!internalFieldName || !internalFieldName.trim()) {
      throw new Error("[PersonFieldService] Internal field name must be specified.");
    }
    const cleanName = internalFieldName.trim();
    const targetKey = cleanName.endsWith("Id") ? cleanName : `${cleanName}Id`;

    if (user === null || user === undefined) {
      return { [targetKey]: null };
    }

    const userId = typeof user === "number" ? user : user.Id;
    if (typeof userId !== "number" || isNaN(userId) || userId <= 0) {
      throw new Error(`[PersonFieldService] Invalid user ID provided for Person column '${cleanName}': ${userId}`);
    }

    return { [targetKey]: userId };
  }

  /**
   * Formats a multi-person field payload for SharePoint REST POST or MERGE operations.
   *
   * Multi-selection Person columns with internal name `FieldName` in SharePoint REST API
   * (both in odata=nometadata and odata=verbose) strictly expect:
   *   `FieldNameId: { results: [<number>] }` (or `FieldNameId: { results: [] }` to clear).
   *
   * Passing a flat array or null to SharePoint causes:
   *   - ODataJsonLightPropertyAndValueDeserializer_ReadPropertyValue (when flat array is sent)
   *   - A null value was found for the property named '...Id', which has expected type Collection(Edm.Int32)[Nullable=False] (when null is sent)
   *
   * @param internalFieldName - Internal name of the multi-person column
   * @param users - Array of resolved SharePoint user objects or integer IDs
   * @param format - Payload format: "results" (default, { results: [...] }) or "flat" ([...])
   * What: Formats a multi-person column payload supporting both `odata=verbose` `{ results: [...] }` and flat arrays.
   * When: Used when writing multi-user SharePoint fields.
   * Created: 2026-10-27 23:57 IST
   * Last Modified: 2026-11-24 14:28 IST
   */
  public static formatMultiPersonFieldPayload(
    internalFieldName: string,
    users: Array<ISharePointUser | number> | null | undefined,
    format: "results" | "verbose" | "nometadata" | "flat" = "results"
  ): Record<string, any> {
    if (!internalFieldName || !internalFieldName.trim()) {
      throw new Error("[PersonFieldService] Internal field name must be specified.");
    }
    const cleanName = internalFieldName.trim();
    const targetKey = cleanName.endsWith("Id") ? cleanName : `${cleanName}Id`;

    if (!users || !Array.isArray(users) || users.length === 0) {
      return format === "flat" ? { [targetKey]: [] } : { [targetKey]: { results: [] } };
    }

    const validIds: number[] = [];
    for (const u of users) {
      const id = typeof u === "number" ? u : u?.Id;
      if (typeof id === "number" && !isNaN(id) && id > 0) {
        validIds.push(id);
      }
    }

    return format === "flat" ? { [targetKey]: validIds } : { [targetKey]: { results: validIds } };
  }

  /**
   * Safely extracts and normalizes a Person field from a raw SharePoint list item.
   *
   * Handles:
   * 1. Expanded object: `item.User` containing `{ Id, Title, EMail, Name }`
   * 2. Flat lookup ID: `item.UserId`
   * 3. Fallback string fields: `item.Title`, `item.user_email`, `item.login_name`
   *
   * @param rawItem - Raw item object returned from SharePoint REST API
   * @param internalFieldName - Column internal name (e.g. "User")
   * What: Extracts and normalizes a single SharePoint Person column from expanded objects, numeric IDs, or fallback text fields.
   * When: Called while mapping SharePoint `CERProposals` and `CERRoleMatrix` items into app models.
   * Created: 2026-10-27 23:57 IST
   * Last Modified: 2026-11-24 14:28 IST
   */
  public static extractPersonField(
    rawItem: any,
    internalFieldName: string
  ): INormalizedPersonValue | null {
    if (!rawItem || typeof rawItem !== "object") return null;

    const personObj = rawItem[internalFieldName];
    const idKey = internalFieldName.endsWith("Id") ? internalFieldName : `${internalFieldName}Id`;
    const flatId = rawItem[idKey];

    if (personObj && typeof personObj === "object") {
      const targetObj = Array.isArray(personObj) ? personObj[0] : personObj;
      if (!targetObj) return null;
      const id = Number(targetObj.Id !== undefined ? targetObj.Id : targetObj.id);
      const name = String(targetObj.Title || targetObj.title || targetObj.LookupValue || "");
      let email = String(targetObj.EMail || targetObj.Email || targetObj.email || targetObj.Mail || "");
      let loginName = String(targetObj.LoginName || targetObj.loginName || targetObj.Name || targetObj.name || targetObj.UserName || email);

      // If email is empty (common for vendor/contractor accounts like 70007144@cairnindia.com), extract email from LoginName
      if (!email && loginName) {
        const claimsStripped = loginName.replace(/^i:0#\.f\|membership\|/i, "");
        if (claimsStripped.indexOf("@") !== -1) {
          email = claimsStripped;
        }
      }

      return {
        id: !isNaN(id) && id > 0 ? id : undefined,
        name: name.trim(),
        email: email.trim(),
        loginName: loginName.trim(),
      };
    }

    if (flatId !== undefined && flatId !== null && !isNaN(Number(flatId))) {
      const rawTitle = String(rawItem.Title || "").trim();
      const isCerPrNo = rawTitle.startsWith("CER-") || (rawItem.cerPrId && rawTitle === String(rawItem.cerPrId).trim()) || (rawItem.cerPrNo && rawTitle === String(rawItem.cerPrNo).trim());
      const fallbackName = isCerPrNo ? String(rawItem.user_name || "").trim() : String(rawItem.Title || rawItem.user_name || "").trim();
      return {
        id: Number(flatId),
        name: fallbackName,
        email: String(rawItem.user_email || "").trim(),
        loginName: String(rawItem.login_name || rawItem.user_email || "").trim(),
      };
    }

    return null;
  }

  /**
   * What: Extracts and normalizes an array of `INormalizedPersonValue` entries from a multi-person SharePoint field.
   * Why: Handles both `odata=nometadata` arrays and `odata=verbose` `.results` envelopes uniformly.
   * When: Called when reading multi-person SharePoint list columns.
   * Created: 2026-10-27 23:57 IST
   * Last Modified: 2026-11-24 14:28 IST
   */
  public static extractMultiPersonField(
    rawItem: any,
    internalFieldName: string
  ): INormalizedPersonValue[] {
    if (!rawItem || typeof rawItem !== "object") return [];

    const personField = rawItem[internalFieldName];
    const candidateList: any[] | null = Array.isArray(personField)
      ? personField
      : (personField && typeof personField === "object" && Array.isArray((personField as any).results))
      ? (personField as any).results
      : null;

    if (candidateList && Array.isArray(candidateList)) {
      const result: INormalizedPersonValue[] = [];
      for (const u of candidateList) {
        if (!u || typeof u !== "object") continue;
        const id = Number(u.Id !== undefined ? u.Id : u.id);
        const validId = !isNaN(id) && id > 0 ? id : undefined;
        const name = String(u.Title || u.title || u.LookupValue || "").trim();
        let email = String(u.EMail || u.Email || u.email || "").trim();
        const rawLogin = String(u.Name || u.name || u.LoginName || u.loginName || "").trim();

        // If EMail is empty (common for vendor/contractor accounts), extract UPN from LoginName after removing claims prefix
        if (!email && rawLogin) {
          const claimsStripped = rawLogin.replace(/^i:0#\.f\|membership\|/i, "").replace(/^membership\|/i, "");
          if (claimsStripped.indexOf("@") !== -1) {
            email = claimsStripped;
          }
        }

        // Validate extracted values without inventing missing identities; retain valid user even if email is blank
        if (!validId && !name && !email && !rawLogin) continue;

        result.push({
          id: validId,
          name,
          email,
          loginName: rawLogin,
        });
      }
      return result;
    }

    const single = this.extractPersonField(rawItem, internalFieldName);
    return single ? [single] : [];
  }
}
