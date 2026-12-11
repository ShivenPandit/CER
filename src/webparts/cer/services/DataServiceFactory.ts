import { ICERDataService } from "./ICERDataService";
import { SharePointCERDataService } from "./SharePointCERDataService";
import { LocalMockCERDataService } from "./LocalMockCERDataService";
import { ICERProps } from "../components/ICERProps";

let cachedService: ICERDataService | null = null;

/**
 * What: Factory class returning the singleton `ICERDataService` implementation (`SharePointCERDataService` or `LocalMockCERDataService`).
 * Why: Auto-switches cleanly between live SharePoint REST integration and local mock storage depending on SPFx HTTP/site context availability.
 * When: Invoked across views and services via `DataServiceFactory.getService(props)`.
 * Created: 2026-10-27 15:43 IST
 * Last Modified: 2026-11-26 13:24 IST
 */
export class DataServiceFactory {
  /**
   * What: Returns the cached `ICERDataService` instance, upgrading to `SharePointCERDataService` once SPFx HTTP context is active.
   * Why: Prevents unnecessary re-instantiation while ensuring mock instances do not persist after SharePoint WebPart initialization.
   * When: Called on component mounts, data loads, and service operations.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-26 13:24 IST
   */
  public static getService(props?: ICERProps): ICERDataService {
    // If live SharePoint context is active, always ensure live SharePointCERDataService is used
    if (
      props &&
      props.newspHttpClient &&
      props.newsiteUrl &&
      props.newsiteUrl.indexOf("http") === 0
    ) {
      if (!cachedService || !(cachedService instanceof SharePointCERDataService)) {
        cachedService = new SharePointCERDataService(
          props.newspHttpClient,
          props.newsiteUrl,
          props.newcontext
        );
      }
      return cachedService!;
    }

    if (!cachedService) {
      cachedService = new LocalMockCERDataService();
    }

    return cachedService!;
  }

  /**
   * What: Clears the singleton cached `ICERDataService` reference.
   * Why: Supports clean isolation between unit tests or forced environment resets.
   * When: Called during test teardown or explicit session cleanup.
   * Created: 2026-10-27 15:43 IST
   * Last Modified: 2026-11-26 13:24 IST
   */
  public static resetService(): void {
    cachedService = null;
  }
}
