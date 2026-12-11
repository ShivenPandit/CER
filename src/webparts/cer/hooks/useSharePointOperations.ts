/**
 * SharePoint REST API Operations Utility Layer
 *
 * A type-safe, class-based utility for common SharePoint REST operations.
 * Extracted and improved from fetchHooks.tsx patterns, designed to be used
 * internally by SharePointCERDataService to eliminate boilerplate.
 *
 * Key improvements over fetchHooks.tsx:
 * - Proper HTTP 204 (no-body) handling for MERGE/DELETE operations
 * - Consistent odata=nometadata format (modern SPFx standard)
 * - Strong TypeScript typing instead of `any` everywhere
 * - URL-safe encoding for list names and filter values
 * - Pagination support for lists with >5000 items
 * - 3-step file upload pattern with metadata tagging
 *
 * @module useSharePointOperations
 */

import { useCallback, useMemo } from "react";
import { SPHttpClient, SPHttpClientResponse } from "@microsoft/sp-http";
import { WebPartContext } from "@microsoft/sp-webpart-base";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Standard OData response envelope from SharePoint REST API (nometadata format) */
export interface ISPListResponse<T = Record<string, unknown>> {
  value: T[];
  "odata.nextLink"?: string;
}

/** Result of a create operation — includes the new item ID */
export interface ISPCreateResult {
  Id: number;
  [key: string]: unknown;
}

/** Result of a file upload operation */
export interface ISPFileUploadResult {
  itemId: number;
  serverRelativeUrl: string;
}

/** Strongly-typed SharePoint User representation returned by ensureUser or site queries */
export interface ISharePointUser {
  Id: number;
  Title: string;
  Email: string;
  LoginName: string;
  IsSiteAdmin?: boolean;
}

/** Options for GET requests */
export interface ISPGetOptions {
  /** OData $select clause (without the $select= prefix) */
  select?: string;
  /** OData $filter clause (without the $filter= prefix) — will be URI-encoded */
  filter?: string;
  /** OData $expand clause */
  expand?: string;
  /** OData $orderby clause */
  orderby?: string;
  /** Maximum items to return (default: 500) */
  top?: number;
}

export interface IPostOperationOptions<T = any> {
  isIdempotent?: boolean;
  reconcileFn?: () => Promise<T | null>;
}

// ---------------------------------------------------------------------------
// SharePoint Operations Utility Class
// ---------------------------------------------------------------------------

export class SharePointOperations {
  private _client: SPHttpClient;
  private _siteUrl: string;
  private static _ensureUserCache = new Map<string, { user: ISharePointUser; timestamp: number }>();
  private static readonly _ENSURE_USER_CACHE_TTL = 600000; // 10 minutes

  constructor(client: SPHttpClient, siteUrl: string) {
    this._client = client;
    this._siteUrl = siteUrl;
  }

  // -----------------------------------------------------------------------
  // Core HTTP Helpers
  // -----------------------------------------------------------------------

  /**
   * Execute an HTTP request with retry logic for rate limiting (HTTP 429)
   * and transient server unavailability (HTTP 503).
   *
   * Hardened (Phase 4 Issue 2):
   * - HTTP 429 (rate limiting / throttling): Throttled before execution by reverse proxy;
   *   safe to back off with Retry-After / exponential jitter and retry.
   * - HTTP 503 / Network connection drops:
   *   - For idempotent operations (GET, MERGE with ETag, DELETE): safe to retry.
   *   - For non-idempotent operations (POST without reconciliation): DO NOT BLINDLY RETRY.
   *     The server may have already committed the write. Instead, execute reconcileFn (if supplied)
   *     or fail safely with an explicit uncertain outcome error to prevent duplicate records.
   * When: Wraps every REST call executed through `SharePointOperations`.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  private async _executeWithRetry(
    requestFn: () => Promise<SPHttpClientResponse>,
    actionName: string = "Request",
    maxRetries: number = 3,
    isIdempotent: boolean = true,
    reconcileFn?: () => Promise<any>,
  ): Promise<SPHttpClientResponse> {
    let attempt = 0;
    while (true) {
      attempt++;
      let response: SPHttpClientResponse;
      try {
        response = await requestFn();
      } catch (networkErr: any) {
        if (!isIdempotent) {
          if (reconcileFn) {
            try {
              const reconciled = await reconcileFn();
              if (reconciled) {
                console.info(`[SPOperations] ${actionName} reconciled successfully after network error.`);
                return {
                  ok: true,
                  status: 200,
                  json: async () => reconciled,
                  text: async () => JSON.stringify(reconciled),
                  headers: new Headers(),
                } as unknown as SPHttpClientResponse;
              }
            } catch (reconErr) {
              console.warn(`[SPOperations] Reconciliation check failed for ${actionName}:`, reconErr);
            }
          }
          throw new Error(
            `[SPOperations] Uncertain write outcome: Network error during non-idempotent operation '${actionName}'. The server may have persisted the record. Automatic retry was aborted to prevent duplicate records. (Details: ${networkErr?.message || networkErr})`
          );
        }

        if (attempt <= maxRetries) {
          const delayMs = Math.pow(2, attempt - 1) * 1000 + Math.floor(Math.random() * 500);
          console.warn(`[SPOperations] ${actionName} network error. Retrying in ${delayMs}ms (attempt ${attempt}/${maxRetries})...`);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw networkErr;
      }

      if (response.status === 429 || response.status === 503) {
        // Non-idempotent POST receiving 503 (uncertain outcome)
        if (response.status === 503 && !isIdempotent) {
          if (reconcileFn) {
            try {
              const reconciled = await reconcileFn();
              if (reconciled) {
                console.info(`[SPOperations] ${actionName} reconciled successfully after HTTP 503.`);
                return {
                  ok: true,
                  status: 200,
                  json: async () => reconciled,
                  text: async () => JSON.stringify(reconciled),
                  headers: new Headers(),
                } as unknown as SPHttpClientResponse;
              }
            } catch (reconErr) {
              console.warn(`[SPOperations] Reconciliation check failed for ${actionName}:`, reconErr);
            }
          }
          const errText = await response.text().catch(() => "");
          throw new Error(
            `[SPOperations] Uncertain write outcome (HTTP 503 Service Unavailable): The server may have processed '${actionName}', but confirmation could not be verified. Automatic retry was aborted to prevent duplicate records. Please verify before resubmitting. (Details: ${errText || "Service Unavailable"})`
          );
        }

        if (attempt <= maxRetries) {
          const retryAfterHeader =
            response.headers?.get("Retry-After") ||
            response.headers?.get("retry-after");
          let delayMs = 0;
          if (retryAfterHeader) {
            const parsedSeconds = parseInt(retryAfterHeader, 10);
            if (!isNaN(parsedSeconds) && parsedSeconds > 0) {
              delayMs = parsedSeconds * 1000;
            }
          }
          if (delayMs <= 0) {
            // Exponential backoff with jitter: 1s, 2s, 4s + 0-500ms jitter
            delayMs = Math.pow(2, attempt - 1) * 1000 + Math.floor(Math.random() * 500);
          }
          console.warn(
            `[SPOperations] ${actionName} received HTTP ${response.status}. Retrying in ${delayMs}ms (attempt ${attempt}/${maxRetries})...`,
          );
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        } else {
          const errText = await response.text().catch(() => "");
          throw new Error(
            `[SPOperations] ${actionName} throttled (HTTP ${response.status}) after ${maxRetries} retries: ${errText || "Rate limit or service unavailable"}`,
          );
        }
      }

      return response;
    }
  }

  /**
   * What: Executes a SharePoint REST `GET` request with retry protection and parses the JSON body.
   * Why: Standardizes `odata=nometadata` Accept headers and structured HTTP error messages across read queries.
   * When: Invoked by `getListItems`, user/group lookups, and direct REST reads.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async get<T = Record<string, unknown>>(
    endpoint: string,
  ): Promise<T> {
    const response: SPHttpClientResponse = await this._executeWithRetry(
      () =>
        this._client.get(endpoint, SPHttpClient.configurations.v1, {
          headers: {
            Accept: "application/json;odata=nometadata",
          },
        }),
      `GET ${endpoint.split("?")[0]}`,
      3,
      true, // Idempotent
    );

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(
        `[SPOperations] GET failed (${response.status}): ${errText}`,
      );
    }

    return response.json();
  }

  /**
   * What: Executes a SharePoint REST `POST` create request with configurable idempotency/reconciliation safety.
   * Why: Prevents accidental duplicate item creation on transient 503 drops unless a safe reconciliation callback is provided.
   * When: Called by `createListItem` and attachment upload endpoints.
   * Created By / Modified By: Shiven Pandit
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async post<T = ISPCreateResult>(
    endpoint: string,
    body: Record<string, unknown>,
    options?: IPostOperationOptions<T>,
  ): Promise<T> {
    const isIdempotent = options?.isIdempotent ?? false;
    const response: SPHttpClientResponse = await this._executeWithRetry(
      () =>
        this._client.post(endpoint, SPHttpClient.configurations.v1, {
          headers: {
            Accept: "application/json;odata=nometadata",
            "Content-Type": "application/json;odata=nometadata",
          },
          body: JSON.stringify(body),
        }),
      `POST ${endpoint.split("?")[0]}`,
      3,
      isIdempotent,
      options?.reconcileFn,
    );

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(
        `[SPOperations] POST failed (${response.status}): ${errText}`,
      );
    }

    return response.json();
  }

  /**
   * What: Executes a SharePoint REST `MERGE` partial update request and handles HTTP 204 No Content cleanly.
   * Why: Supports optimistic concurrency via optional `etag` (`If-Match`) and prevents JSON parse crashes on empty 204 bodies.
   * When: Called by `updateListItem` and document library metadata tagging.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async merge(
    endpoint: string,
    body: Record<string, unknown>,
    etag?: string,
  ): Promise<void> {
    const ifMatchValue = etag && etag.trim() ? etag.trim() : "*";
    const response: SPHttpClientResponse = await this._executeWithRetry(
      () =>
        this._client.post(endpoint, SPHttpClient.configurations.v1, {
          headers: {
            Accept: "application/json;odata=nometadata",
            "Content-Type": "application/json;odata=nometadata",
            "X-HTTP-Method": "MERGE",
            "If-Match": ifMatchValue,
          },
          body: JSON.stringify(body),
        }),
      `MERGE ${endpoint.split("?")[0]}`,
    );

    if (response.status === 412) {
      throw new Error(
        `[SPOperations] Concurrency conflict (HTTP 412): This item has been modified by another user since it was retrieved. Please reload the latest data before saving changes.`,
      );
    }

    // HTTP 204 = success with no body (expected for MERGE)
    // HTTP 200 = success with body (rare but possible)
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(
        `[SPOperations] MERGE failed (${response.status}): ${errText}`,
      );
    }
    // Do NOT attempt response.json() — 204 has no body
  }

  /**
   * What: Executes a SharePoint REST `DELETE` request with ETag concurrency support.
   * Why: Treats 200, 204, and 404 (already deleted) as non-fatal success while surfacing 412 concurrency conflicts.
   * When: Invoked by `deleteListItem`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async delete(endpoint: string, etag?: string): Promise<void> {
    const ifMatchValue = etag && etag.trim() ? etag.trim() : "*";
    const response: SPHttpClientResponse = await this._executeWithRetry(
      () =>
        this._client.post(endpoint, SPHttpClient.configurations.v1, {
          headers: {
            Accept: "application/json;odata=nometadata",
            "X-HTTP-Method": "DELETE",
            "If-Match": ifMatchValue,
          },
        }),
      `DELETE ${endpoint.split("?")[0]}`,
    );

    if (response.status === 200 || response.status === 204) {
      return; // Success
    }

    if (response.status === 404) {
      console.warn("[SPOperations] Item already deleted (404):", endpoint);
      return; // Treat as success
    }

    if (response.status === 412) {
      throw new Error(
        `[SPOperations] Concurrency conflict (HTTP 412): Item was modified by another user before deletion could occur.`,
      );
    }

    const errText = await response.text().catch(() => "");
    throw new Error(
      `[SPOperations] DELETE failed (${response.status}): ${errText}`,
    );
  }

  // -----------------------------------------------------------------------
  // List Item Operations
  // -----------------------------------------------------------------------

  /**
   * What: Builds the URI-encoded SharePoint REST API endpoint URL for a named list and optional suffix.
   * Why: Safely encodes special characters in list titles (spaces, apostrophes) against single-quote OData syntax errors.
   * When: Used internally by every list CRUD helper in `SharePointOperations`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public buildListEndpoint(listName: string, suffix?: string): string {
    const encoded = encodeURIComponent(listName).replace(/'/g, "''");
    const base = `${this._siteUrl}/_api/web/lists/getByTitle('${encoded}')`;
    return suffix ? `${base}${suffix}` : base;
  }

  /**
   * What: Builds a formatted OData REST query string from `ISPGetOptions`.
   * Why: Centralizes `$select`, `$filter` URI-encoding, `$expand`, `$orderby`, and `$top` assembly consistently.
   * When: Called internally by `getListItems` and `getAllListItems` prior to dispatching requests.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  private _buildQueryString(options: ISPGetOptions): string {
    const parts: string[] = [];

    if (options.select) {
      parts.push(`$select=${options.select}`);
    }
    if (options.filter) {
      parts.push(`$filter=${encodeURIComponent(options.filter)}`);
    }
    if (options.expand) {
      parts.push(`$expand=${options.expand}`);
    }
    if (options.orderby) {
      parts.push(`$orderby=${options.orderby}`);
    }
    if (options.top !== undefined) {
      parts.push(`$top=${options.top}`);
    }

    return parts.length > 0 ? `?${parts.join("&")}` : "";
  }

  /**
   * What: Fetches items from a SharePoint list using optional OData query parameters and unwraps `value`.
   * Why: Applies a safe default `$top: 4800` threshold below SharePoint's 5,000-item list view threshold.
   * When: Used across `SharePointCERDataService` when filtered list queries fit within a single page.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async getListItems<T = Record<string, unknown>>(
    listName: string,
    options: ISPGetOptions = {},
  ): Promise<T[]> {
    const query = this._buildQueryString({
      top: 4800,
      ...options,
    });
    const endpoint = this.buildListEndpoint(listName, `/items${query}`);
    const data = await this.get<ISPListResponse<T>>(endpoint);
    return data.value || [];
  }

  /**
   * What: Fetches all matching items from a SharePoint list by following `@odata.nextLink` / `odata.nextLink` pagination tokens.
   * Why: Avoids silent truncation on lists exceeding 4,800/5,000 items while using `odata=nometadata` for lower payload size.
   * When: Called when retrieving complete list datasets such as `CERRoleMatrix`, full reports, or large audit trails.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async getAllListItems<T = Record<string, unknown>>(
    listName: string,
    options: ISPGetOptions = {},
  ): Promise<T[]> {
    let allItems: T[] = [];
    const query = this._buildQueryString({
      top: 4800,
      ...options,
    });
    let nextUrl: string | null = this.buildListEndpoint(
      listName,
      `/items${query}`,
    );

    while (nextUrl) {
      const currentUrl = nextUrl;
      const response: SPHttpClientResponse = await this._executeWithRetry(
        () =>
          this._client.get(currentUrl, SPHttpClient.configurations.v1, {
            headers: {
              Accept: "application/json;odata=nometadata",
            },
          }),
        `getAllListItems(${listName})`,
      );

      if (!response.ok) {
        const errText = await response.text().catch(() => "");
        throw new Error(
          `[SPOperations] Paginated GET failed (${response.status}): ${errText}`,
        );
      }

      const data: ISPListResponse<T> = await response.json();
      if (data.value) {
        allItems = allItems.concat(data.value);
      }
      const rawData = data as any;
      nextUrl =
        data["odata.nextLink"] ||
        (rawData["@odata.nextLink"] as string) ||
        (rawData?.d?.__next as string) ||
        null;
    }

    return allItems;
  }

  /**
   * What: Creates a new SharePoint list item and returns the created record including its assigned `Id`.
   * Why: Routes list writes through retry-aware `post()` with optional duplicate-reconciliation protection.
   * When: Called whenever saving new proposals, history versions, approval records, SBUs, or role matrix entries.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async createListItem<T = ISPCreateResult>(
    listName: string,
    payload: Record<string, unknown>,
    options?: IPostOperationOptions<T>,
  ): Promise<T> {
    const endpoint = this.buildListEndpoint(listName, "/items");
    return this.post<T>(endpoint, payload, options);
  }

  /**
   * What: Partially updates an existing SharePoint list item by numeric ID via REST `MERGE`.
   * Why: Avoids overwriting unrelated columns while supporting optimistic ETag concurrency verification.
   * When: Invoked during proposal updates, status advances, and Role Matrix edits.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async updateListItem(
    listName: string,
    itemId: number | string,
    payload: Record<string, unknown>,
    etag?: string,
  ): Promise<void> {
    const endpoint = this.buildListEndpoint(listName, `/items(${itemId})`);
    return this.merge(endpoint, payload, etag);
  }

  /**
   * What: Deletes a SharePoint list item by numeric ID via REST `DELETE` with retry handling.
   * Why: Normalizes 200, 204, and 404 responses so repeat or stale-item cleanups do not crash the UI.
   * When: Called when removing obsolete records from SharePoint lists (e.g., Role Matrix cleanup).
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async deleteListItem(
    listName: string,
    itemId: number | string,
    etag?: string,
  ): Promise<void> {
    const endpoint = this.buildListEndpoint(listName, `/items(${itemId})`);
    return this.delete(endpoint, etag);
  }

  // -----------------------------------------------------------------------
  // File / Document Library Operations
  // -----------------------------------------------------------------------

  /**
   * Upload a file to a SharePoint Document Library and tag it with metadata.
   *
   * Implements the 3-step pattern from fetchHooks.tsx uploadFileToDocumentLibrary:
   * 1. Upload the binary file to the library's root folder
   * 2. Retrieve the uploaded file's list item properties (to get the item ID and ETag)
   * 3. MERGE metadata onto the list item
   *
   * @param libraryName - The display name of the Document Library
   * @param fileName - The file name (will be URI-encoded)
   * @param fileContent - The binary content (ArrayBuffer, Blob, or File)
   * @param metadata - Optional key-value metadata fields to tag on the uploaded file
   * @returns The SharePoint item ID and server-relative URL of the uploaded file
   * What: Uploads a binary file to a SharePoint Document Library and attaches CER metadata fields to its list item.
   * When: Executed during proposal submission/revision whenever new file attachments are uploaded.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async uploadFileToLibrary(
    libraryName: string,
    fileName: string,
    fileContent: ArrayBuffer | Blob | File,
    metadata?: Record<string, unknown>,
  ): Promise<ISPFileUploadResult> {
    const encodedFileName = encodeURIComponent(fileName);
    const uploadUrl = `${this._siteUrl}/_api/web/lists/getByTitle('${encodeURIComponent(libraryName)}')/rootfolder/files/add(url='${encodedFileName}',overwrite=true)`;

    // Step 1: Upload the binary (overwrite=true prevents duplicates on retry)
    const uploadResponse: SPHttpClientResponse = await this._client.post(
      uploadUrl,
      SPHttpClient.configurations.v1,
      {
        headers: {
          Accept: "application/json;odata=nometadata",
          "Content-Type": "application/octet-stream",
        },
        body: fileContent,
      },
    );

    if (!uploadResponse.ok) {
      throw new Error(
        `[SPOperations] File upload failed (${uploadResponse.status})`,
      );
    }

    const uploadResult = await uploadResponse.json();
    const serverRelativeUrl: string = uploadResult.ServerRelativeUrl;

    // Step 2: Get the file's list item properties with multi-strategy resolution
    let itemId = -1;
    const safeFileUrl = serverRelativeUrl.replace(/'/g, "''");

    // Strategy 2a: Query by UniqueId (GUID) if returned in SP.File response
    if (uploadResult && uploadResult.UniqueId) {
      try {
        const uniqueIdUrl = `${this._siteUrl}/_api/web/getFileById('${uploadResult.UniqueId}')/ListItemAllFields`;
        const uidResp = await this._client.get(uniqueIdUrl, SPHttpClient.configurations.v1, {
          headers: { Accept: "application/json;odata=nometadata" },
        });
        if (uidResp.ok) {
          const uidJson = await uidResp.json();
          if (uidJson && uidJson.Id) {
            itemId = Number(uidJson.Id);
          }
        }
      } catch { /* continue to 2b */ }
    }

    // Strategy 2b: GetFileByServerRelativeUrl with URI encoding variations
    if (itemId <= 0) {
      const urlCandidates = [
        safeFileUrl,
        decodeURIComponent(safeFileUrl),
        encodeURI(safeFileUrl),
      ];
      for (const cand of urlCandidates) {
        try {
          const fileItemUrl = `${this._siteUrl}/_api/web/GetFileByServerRelativeUrl('${cand.replace(/'/g, "''")}')/ListItemAllFields`;
          const fileItemResponse: SPHttpClientResponse = await this._client.get(
            fileItemUrl,
            SPHttpClient.configurations.v1,
            { headers: { Accept: "application/json;odata=nometadata" } }
          );
          if (fileItemResponse.ok) {
            const fileItemJson = await fileItemResponse.json();
            if (fileItemJson && fileItemJson.Id) {
              itemId = Number(fileItemJson.Id);
              break;
            }
          }
        } catch { /* continue */ }
      }
    }

    // Strategy 2c: Query the Document Library by FileLeafRef
    if (itemId <= 0) {
      try {
        const safeLeaf = fileName.replace(/'/g, "''");
        const listQueryUrl = `${this._siteUrl}/_api/web/lists/getByTitle('${encodeURIComponent(libraryName).replace(/'/g, "''")}')/items?$filter=FileLeafRef eq '${encodeURIComponent(safeLeaf)}'&$select=Id`;
        const listResp = await this._client.get(listQueryUrl, SPHttpClient.configurations.v1, {
          headers: { Accept: "application/json;odata=nometadata" },
        });
        if (listResp.ok) {
          const listJson = await listResp.json();
          if (listJson && Array.isArray(listJson.value) && listJson.value.length > 0 && listJson.value[0].Id) {
            itemId = Number(listJson.value[0].Id);
          }
        }
      } catch { /* continue */ }
    }

    if (itemId <= 0) {
      console.warn("[SPOperations] File uploaded but could not retrieve list item properties for metadata tagging.");
      return { itemId: -1, serverRelativeUrl };
    }


    // Step 3: Tag metadata (if provided) with auto-pruning retry loop
    if (metadata && Object.keys(metadata).length > 0) {
      const updateUrl = this.buildListEndpoint(
        libraryName,
        `/items(${itemId})`,
      );

      let currentMetadata: Record<string, unknown> = { ...metadata };
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const updateResp = await this._client.post(updateUrl, SPHttpClient.configurations.v1, {
            headers: {
              Accept: "application/json;odata=nometadata",
              "Content-Type": "application/json;odata=nometadata",
              "X-HTTP-Method": "MERGE",
              "If-Match": "*",
            },
            body: JSON.stringify(currentMetadata),
          });

          if (updateResp.ok || updateResp.status === 204 || updateResp.status === 200) {
            break;
          }

          const errBody = await updateResp.text().catch(() => "");
          console.warn(`[SPOperations] Metadata tagging attempt ${attempt + 1} failed (${updateResp.status}):`, errBody);

          const fieldMatch = errBody.match(/property '([^']+)' does not exist/i) ||
                             errBody.match(/field '([^']+)' does not exist/i) ||
                             errBody.match(/field or property '([^']+)' does not exist/i);
          if (fieldMatch && fieldMatch[1]) {
            const badProp = fieldMatch[1];
            const matchingKey = Object.keys(currentMetadata).find(
              (k) => k.toLowerCase() === badProp.toLowerCase()
            );
            if (matchingKey) {
              console.warn(`[SPOperations] Auto-pruning unsupported field '${matchingKey}' and retrying...`);
              delete currentMetadata[matchingKey];
              continue;
            }
          }
          break;
        } catch (metaErr) {
          console.warn(`[SPOperations] Metadata tagging attempt ${attempt + 1} error:`, metaErr);
          break;
        }
      }
    }

    return { itemId, serverRelativeUrl };
  }

  /**
   * What: Moves a document library file to the SharePoint Recycle Bin by its server-relative URL.
   * Why: Preserves recoverability instead of permanent deletion and properly checks `response.ok`.
   * When: Called when users remove existing attachments during Change CER revisions.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async recycleFile(serverRelativeUrl: string): Promise<void> {
    // Normalize: extract path from absolute URLs
    let relativeUrl = serverRelativeUrl;
    if (relativeUrl.indexOf("://") !== -1) {
      try {
        const parsed = new URL(relativeUrl);
        relativeUrl = parsed.pathname;
      } catch {
        // use as-is
      }
    }

    const safeRelativeUrl = relativeUrl.replace(/'/g, "''");
    const endpoint = `${this._siteUrl}/_api/web/GetFileByServerRelativeUrl('${safeRelativeUrl}')/recycle`;

    const response: SPHttpClientResponse = await this._client.post(
      endpoint,
      SPHttpClient.configurations.v1,
      {
        headers: {
          Accept: "application/json;odata=nometadata",
          "Content-Type": "application/json;odata=nometadata",
        },
      },
    );

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(
        `[SPOperations] File recycle failed (${response.status}): ${errText}`,
      );
    }
  }

  // -----------------------------------------------------------------------
  // List Schema Operations
  // -----------------------------------------------------------------------

  /**
   * Get the field definitions from a SharePoint list schema.
   * Useful for fetching Choice field options dynamically.
   */
  public async getListFields<T = Record<string, unknown>>(
    listName: string,
    options: ISPGetOptions = {},
  ): Promise<T[]> {
    const query = this._buildQueryString(options);
    const endpoint = this.buildListEndpoint(listName, `/fields${query}`);
    const data = await this.get<ISPListResponse<T>>(endpoint);
    return data.value || [];
  }

  // -----------------------------------------------------------------------
  // Site User Operations
  // -----------------------------------------------------------------------

  /**
   * Get site users with optional OData filters.
   */
  public async getSiteUsers<T = Record<string, unknown>>(
    options: ISPGetOptions = {},
  ): Promise<T[]> {
    const query = this._buildQueryString(options);
    const endpoint = `${this._siteUrl}/_api/web/siteusers${query}`;
    const data = await this.get<ISPListResponse<T>>(endpoint);
    return data.value || [];
  }

  /**
   * What: Queries SharePoint `ClientPeoplePickerSearchUser` (with tenant directory and UserInfoList fallback) for matching users.
   * Why: Resolves directory users across Entra ID/AD and SharePoint site users reliably in people pickers.
   * When: Invoked as users type into `DirectoryPeoplePicker` for CER Owner or Admin Role Matrix selection.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async searchPeoplePicker(
    queryString: string,
    maxSuggestions: number = 30,
  ): Promise<Record<string, unknown>[]> {
    const endpoints = [
      `${this._siteUrl}/_api/SP.UI.ApplicationPages.ClientPeoplePickerWebServiceInterface.clientPeoplePickerSearchUser`,
      `${this._siteUrl}/_api/SP.UI.ApplicationPages.ClientPeoplePickerWebServiceInterface.ClientPeoplePickerSearchUser`,
    ];

    const payload = {
      queryParams: {
        __metadata: {
          type: "SP.UI.ApplicationPages.ClientPeoplePickerQueryParameters",
        },
        AllowEmailAddresses: true,
        AllowMultipleEntities: false,
        AllUrlZones: false,
        MaximumEntitySuggestions: maxSuggestions,
        PrincipalSource: 15, // All sources: SPWeb (1) + UserInfoList (2) + Windows (4) + Directory/Tenant (8)
        PrincipalType: 15,   // All types: Users (1) + DL (2) + SecGroup (4) + SPGroup (8)
        QueryString: queryString,
      },
    };

    let rawResults: any = null;

    for (const endpoint of endpoints) {
      try {
        const response: SPHttpClientResponse = await this._client.post(
          endpoint,
          SPHttpClient.configurations.v1,
          {
            headers: {
              Accept: "application/json;odata=verbose",
              "Content-Type": "application/json;odata=verbose",
            },
            body: JSON.stringify(payload),
          },
        );

        if (response.ok) {
          const json = await response.json();
          rawResults =
            json?.d?.ClientPeoplePickerSearchUser ||
            json?.d?.clientPeoplePickerSearchUser ||
            json?.ClientPeoplePickerSearchUser ||
            json?.clientPeoplePickerSearchUser ||
            (typeof json?.d === "string" ? json.d : undefined) ||
            json?.value;
          if (rawResults) break;
        } else {
          console.warn(`[SPOperations] PeoplePicker endpoint returned status ${response.status}`);
        }
      } catch (err) {
        console.warn(`[SPOperations] PeoplePicker request failed:`, err);
      }
    }

    if (rawResults) {
      let parsed: any = rawResults;
      if (typeof rawResults === "string") {
        try {
          parsed = JSON.parse(rawResults);
        } catch {
          parsed = [];
        }
      }
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }

    // Secondary fallback: SharePoint People Search query across entire tenant
    try {
      const searchUrl = `${this._siteUrl}/_api/search/query?querytext='${encodeURIComponent(queryString)}*'&sourceid='b09a7990-d1ab-4943-ac63-c66848625ba7'&rowlimit=${maxSuggestions}&selectproperties='PreferredName,WorkEmail,AccountName,JobTitle,Department'`;
      const searchResp = await this._client.get(searchUrl, SPHttpClient.configurations.v1, {
        headers: { Accept: "application/json;odata=nometadata" },
      });
      if (searchResp.ok) {
        const searchJson = await searchResp.json();
        const rows = searchJson?.PrimaryQueryResult?.RelevantResults?.Table?.Rows;
        if (Array.isArray(rows) && rows.length > 0) {
          return rows.map((row: any) => {
            const cells = row.Cells || [];
            const getCell = (key: string): string => {
              const c = cells.find((cell: any) => cell.Key === key);
              return c && c.Value ? String(c.Value) : "";
            };
            const name = getCell("PreferredName");
            const email = getCell("WorkEmail");
            const account = getCell("AccountName");
            return {
              DisplayText: name || account || email,
              Key: account || email,
              Description: email,
              EntityData: {
                Email: email,
                Title: getCell("JobTitle"),
                Department: getCell("Department"),
              },
            };
          });
        }
      }
    } catch (searchErr) {
      console.warn("[SPOperations] SharePoint People Search fallback failed:", searchErr);
    }

    return [];
  }

  /**
   * What: Fetches the current SharePoint user profile (`Id`, `Title`, `Email`, `LoginName`, `IsSiteAdmin`) and expanded group memberships.
   * Why: Supplies canonical identity attributes and Site Admin flags used for Role Matrix matching and authorization.
   * When: Called during initial authentication bootstrap in `AuthService.resolveCurrentUser`.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async getCurrentUserGroups(): Promise<{
    id: number;
    title: string;
    email: string;
    loginName: string;
    isSiteAdmin: boolean;
    groups: Array<{ Id: number; Title: string }>;
  }> {
    const endpoint = `${this._siteUrl}/_api/web/currentuser/?$select=Title,Email,LoginName,Id,IsSiteAdmin&$expand=groups`;
    const response: SPHttpClientResponse = await this._client.get(
      endpoint,
      SPHttpClient.configurations.v1,
      {
        headers: {
          Accept: "application/json;odata=verbose",
        },
      },
    );

    if (!response.ok) {
      throw new Error(
        `[SPOperations] getCurrentUserGroups failed (${response.status})`,
      );
    }

    const json = await response.json();
    const user = json?.d;
    return {
      id: user?.Id ?? -1,
      title: user?.Title ?? "",
      email: user?.Email ?? "",
      loginName: user?.LoginName ?? "",
      isSiteAdmin: !!user?.IsSiteAdmin,
      groups: user?.Groups?.results ?? [],
    };
  }

  /**
   * What: Fetches all member user records inside a named SharePoint permission group.
   * Why: Encodes group names safely and extracts the `odata=verbose` `.d.results` array uniformly.
   * When: Used when inspecting SharePoint group membership during auth/role checks.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async getSPGroupUsers(
    groupName: string,
  ): Promise<Array<{ Id: number; Email: string; Title?: string }>> {
    const encodedGroupName = encodeURIComponent(groupName).replace(/'/g, "''");
    const endpoint = `${this._siteUrl}/_api/Web/SiteGroups/GetByName('${encodedGroupName}')/users?$select=Title,Email,Id`;
    const response: SPHttpClientResponse = await this._client.get(
      endpoint,
      SPHttpClient.configurations.v1,
      {
        headers: {
          Accept: "application/json;odata=verbose",
        },
      },
    );

    if (!response.ok) {
      throw new Error(
        `[SPOperations] getSPGroupUsers for '${groupName}' failed (${response.status})`,
      );
    }

    const json = await response.json();
    return json?.d?.results || [];
  }

  /**
   * What: Resolves a user logon/email to a valid SharePoint Site User ID via `_api/web/ensureUser` with in-memory site-scoped caching.
   * Why: Eliminates redundant `ensureUser` round-trips during batch saves while ensuring external/new directory users exist on the site collection.
   * When: Called before writing SharePoint Person/User ID fields on proposals or role matrix rows.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async ensureUser(logonName: string): Promise<ISharePointUser> {
    if (!logonName || !logonName.trim()) {
      throw new Error("[SPOperations] ensureUser called with missing or empty logonName");
    }
    const cleanLogon = logonName.trim();
    const cacheKey = `${this._siteUrl.toLowerCase()}::${cleanLogon.toLowerCase()}`;
    const now = Date.now();

    const cached = SharePointOperations._ensureUserCache.get(cacheKey);
    if (cached && (now - cached.timestamp < SharePointOperations._ENSURE_USER_CACHE_TTL)) {
      return cached.user;
    }

    const endpoint = `${this._siteUrl.replace(/\/+$/, "")}/_api/web/ensureUser`;
    const response: SPHttpClientResponse = await this._client.post(
      endpoint,
      SPHttpClient.configurations.v1,
      {
        headers: {
          Accept: "application/json;odata=nometadata",
          "Content-Type": "application/json;odata=verbose",
        },
        body: JSON.stringify({ logonName: cleanLogon }),
      }
    );

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(
        `[SPOperations] ensureUser failed for '${cleanLogon}' (${response.status}): ${errText || response.statusText}`
      );
    }

    const data = await response.json();
    const id = Number(data.Id || data.id);
    if (!id || isNaN(id) || id <= 0) {
      throw new Error(`[SPOperations] ensureUser returned invalid or non-positive User ID for '${cleanLogon}'.`);
    }

    const resolvedUser: ISharePointUser = {
      Id: id,
      Title: String(data.Title || data.title || cleanLogon),
      Email: String(data.Email || data.email || data.EMail || cleanLogon),
      LoginName: String(data.LoginName || data.loginName || cleanLogon),
      IsSiteAdmin: !!data.IsSiteAdmin,
    };

    SharePointOperations._ensureUserCache.set(cacheKey, { user: resolvedUser, timestamp: now });
    return resolvedUser;
  }

  /**
   * What: Resolves a user email address to a SharePoint numeric Site User ID (`ensureUser` first, falling back to `siteusers`).
   * Why: Person fields in SharePoint list items require numeric `<Field>Id` values, including for users who have not visited the site yet.
   * When: Called when assigning CER Owner, Initiator, or Role Matrix Person columns.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-11 17:11 IST
   */
  public async getUserIdByEmail(email: string): Promise<number | null> {
    if (!email || !email.trim()) return null;
    try {
      const user = await this.ensureUser(email);
      return user.Id;
    } catch {
      const filter = `Email eq '${email.replace(/'/g, "''")}'`;
      const users = await this.getSiteUsers<{ Id: number }>({
        filter,
        select: "Id",
        top: 1,
      });
      return users.length > 0 ? users[0].Id : null;
    }
  }
}

// ---------------------------------------------------------------------------
// Standard React Hooks (fetchHooks.tsx standard replacement)
// ---------------------------------------------------------------------------

/**
 * Hook providing a memoized SharePointOperations instance.
 */
export const useSharePointOperations = (
  client?: SPHttpClient,
  siteUrl?: string,
): SharePointOperations | null => {
  return useMemo(() => {
    if (!client || !siteUrl) return null;
    return new SharePointOperations(client, siteUrl);
  }, [client, siteUrl]);
};

/**
 * Custom hook for UI operations (enhanced with duplicate prevention).
 */
export const useUIOperations = () => {
  const cancel = useCallback((siteUrl: string) => {
    window.location.href = siteUrl;
  }, []);

  const loadCss = useCallback((id: string, url: string) => {
    if (document.getElementById(id)) {
      return; // prevent duplicate stylesheet injection
    }
    const head = document.getElementsByTagName("head")[0];
    const link = document.createElement("link");
    link.id = id;
    link.rel = "stylesheet";
    link.type = "text/css";
    link.href = url;
    head.appendChild(link);
  }, []);

  return {
    cancel,
    loadCss,
  };
};

/**
 * Custom hook for user operations.
 */
export const useUserOperations = () => {
  const getCurrentUserGroups = useCallback(
    async (requester: SPHttpClient, siteUrl: string) => {
      const ops = new SharePointOperations(requester, siteUrl);
      return ops.getCurrentUserGroups();
    },
    [],
  );

  const getCurrentUser = useCallback(async (context: WebPartContext) => {
    try {
      const client = await context.msGraphClientFactory.getClient("3");
      const response = await client
        .api("/me")
        .select(
          "id,displayName,mail,userPrincipalName,jobTitle,employeeId,mobilePhone,department",
        )
        .get();

      return {
        d: {
          Id: response.id,
          Title: response.displayName || "",
          Email: response.mail || "",
          LoginName: response.userPrincipalName || "",
          Department: response.department || "",
          EmployeeId: response.employeeId || "",
          MobilePhone: response.mobilePhone || "",
          JobTitle: response.jobTitle || "",
        },
      };
    } catch (error) {
      console.warn("[useUserOperations] Error in getCurrentUser via Graph:", error);
      throw error;
    }
  }, []);

  const getUserId = useCallback(
    async (requester: SPHttpClient, siteUrl: string, email: string) => {
      const ops = new SharePointOperations(requester, siteUrl);
      return ops.getUserIdByEmail(email);
    },
    [],
  );

  const getSPGroupUsers = useCallback(
    async (requester: SPHttpClient, siteUrl: string, groupName: string) => {
      const ops = new SharePointOperations(requester, siteUrl);
      return ops.getSPGroupUsers(groupName);
    },
    [],
  );

  const checkUserRole = useCallback(
    async (
      requester: SPHttpClient,
      siteUrl: string,
      listName: string,
      select: string,
      filter: string,
    ) => {
      const ops = new SharePointOperations(requester, siteUrl);
      const cleanSelect = select.replace(/^\?\$select=/, "").replace(/^&\$select=/, "");
      const cleanFilter = filter.replace(/^&\$filter=/, "").replace(/^\?\$filter=/, "");
      return ops.getListItems(listName, {
        select: cleanSelect || undefined,
        filter: cleanFilter || undefined,
      });
    },
    [],
  );

  return {
    getCurrentUserGroups,
    getCurrentUser,
    getUserId,
    getSPGroupUsers,
    checkUserRole,
  };
};

/**
 * Custom hook for SharePoint list operations (with bug fixes for 204 handling, error checking, and encoding).
 */
export const useListOperations = () => {
  const createRequest = useCallback(
    async (
      requester: SPHttpClient,
      siteUrl: string,
      data: Record<string, unknown> | string,
      listName: string,
    ) => {
      const ops = new SharePointOperations(requester, siteUrl);
      let payload: any = data;
      if (typeof data === "string") {
        try {
          payload = JSON.parse(data);
        } catch {
          payload = {};
        }
      }
      return ops.createListItem(listName, payload);
    },
    [],
  );

  const updateItems = useCallback(
    async (
      requester: SPHttpClient,
      siteUrl: string,
      listName: string,
      oListItemID: string | number,
      body: Record<string, unknown> | string,
    ): Promise<boolean> => {
      const ops = new SharePointOperations(requester, siteUrl);
      let payload: any = body;
      if (typeof body === "string") {
        try {
          payload = JSON.parse(body);
        } catch {
          payload = {};
        }
      }
      await ops.updateListItem(listName, oListItemID, payload);
      return true;
    },
    [],
  );

  const deleteItem = useCallback(
    async (
      spHttpClient: SPHttpClient,
      siteUrl: string,
      listName: string,
      itemId: string | number,
    ): Promise<boolean> => {
      const ops = new SharePointOperations(spHttpClient, siteUrl);
      await ops.deleteListItem(listName, itemId);
      return true;
    },
    [],
  );

  const getLookUpItems = useCallback(
    async (requester: SPHttpClient, siteUrl: string, listName: string) => {
      const ops = new SharePointOperations(requester, siteUrl);
      return ops.getListItems(listName);
    },
    [],
  );

  const getListItems = useCallback(
    async (
      requester: SPHttpClient,
      siteUrl: string,
      listName: string,
      select?: string,
    ) => {
      const ops = new SharePointOperations(requester, siteUrl);
      const cleanSelect = select ? select.replace(/^\?\$select=/, "") : undefined;
      return ops.getListItems(listName, { select: cleanSelect });
    },
    [],
  );

  const getAllListItems = useCallback(
    async (
      requester: SPHttpClient,
      siteUrl: string,
      listName: string,
      select?: string,
    ) => {
      const ops = new SharePointOperations(requester, siteUrl);
      const cleanSelect = select ? select.replace(/^\?\$select=/, "") : undefined;
      return ops.getAllListItems(listName, { select: cleanSelect });
    },
    [],
  );

  const getAttachments = useCallback(
    async (
      requester: SPHttpClient,
      siteUrl: string,
      query: string,
      documentName: string,
    ) => {
      const ops = new SharePointOperations(requester, siteUrl);
      const endpoint = ops.buildListEndpoint(documentName, `/items${query}`);
      const data = await ops.get<ISPListResponse<{
        FileLeafRef?: string;
        FileRef?: string;
        File?: { Length?: number };
      }>>(endpoint);
      return (data.value || []).map((item) => ({
        name: item.FileLeafRef || "",
        url: item.FileRef || "",
        size: item.File?.Length || 0,
      }));
    },
    [],
  );

  const getListItemsWithFilter = useCallback(
    async (
      requester: SPHttpClient,
      siteUrl: string,
      listName: string,
      select?: string,
      filter?: string,
    ) => {
      const ops = new SharePointOperations(requester, siteUrl);
      const cleanSelect = select ? select.replace(/^\?\$select=/, "").replace(/^&\$select=/, "") : undefined;
      const cleanFilter = filter ? filter.replace(/^&\$filter=/, "").replace(/^\?\$filter=/, "") : undefined;
      return ops.getListItems(listName, { select: cleanSelect, filter: cleanFilter });
    },
    [],
  );

  const getListItemsFilter = getListItemsWithFilter;
  const getListTimeLineFilter = getListItemsWithFilter;

  const getApprovalListItems = useCallback(
    async (requester: SPHttpClient, siteUrl: string, listName: string) => {
      const ops = new SharePointOperations(requester, siteUrl);
      return ops.getListItems(listName, { select: "*" });
    },
    [],
  );

  const getDropDownListItems = getApprovalListItems;

  const uploadFileToDocumentLibrary = useCallback(
    async (
      file: File,
      libraryName: string,
      spHttpClient: SPHttpClient,
      siteUrl: string,
      metadata?: Record<string, unknown>,
    ): Promise<number> => {
      const ops = new SharePointOperations(spHttpClient, siteUrl);
      const res = await ops.uploadFileToLibrary(libraryName, file.name, file, metadata);
      return res.itemId;
    },
    [],
  );

  const deleteFileFromLibrary = useCallback(
    async (
      spHttpClient: SPHttpClient,
      siteUrl: string,
      serverRelativeUrl: string,
    ): Promise<void> => {
      const ops = new SharePointOperations(spHttpClient, siteUrl);
      await ops.recycleFile(serverRelativeUrl);
    },
    [],
  );

  return {
    createRequest,
    updateItems,
    deleteItem,
    getLookUpItems,
    getListItems,
    getAllListItems,
    getAttachments,
    getListItemsWithFilter,
    getListItemsFilter,
    getListTimeLineFilter,
    getApprovalListItems,
    getDropDownListItems,
    uploadFileToDocumentLibrary,
    deleteFileFromLibrary,
  };
};

