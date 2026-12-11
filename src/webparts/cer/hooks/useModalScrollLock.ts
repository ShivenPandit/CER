import { useEffect } from "react";

/**
 * Global reference count for open modals to properly support nested / stacked modals
 * (e.g. RemarksDiffModal open on top of AuditTrailModal, or child dialogs).
 */
let activeModalCount = 0;

interface ISavedContainerStyle {
  el: HTMLElement;
  overflowY: string;
  overflowYPriority: string;
  overflowX: string;
  overflowXPriority: string;
  touchAction: string;
  touchActionPriority: string;
}

let savedContainerStyles: ISavedContainerStyle[] = [];

/**
 * What: Gathers all browser and SharePoint-specific scroll viewports for scroll-locking.
 * Why: Modern SharePoint places the active scrollbar on contentScrollRegion / #spPageChromeAppDiv rather than window/body.
 * When: Invoked internally by lockScroll() when a modal transitions to open.
 * Created: 2026-11-04 16:56 IST | Last Modified: 2026-12-11 12:30 IST
 */
function getScrollContainers(): HTMLElement[] {
  if (typeof document === "undefined") return [];

  const candidates: (HTMLElement | null)[] = [
    document.documentElement,
    document.body,
    document.querySelector('div[data-automation-id="contentScrollRegion"]') as HTMLElement,
    document.querySelector("#spPageChromeAppDiv") as HTMLElement,
    document.querySelector("#workbenchPageContent") as HTMLElement,
    document.querySelector(".cer-sp-root") as HTMLElement,
  ];

  return candidates.filter((el): el is HTMLElement => !!el);
}

/**
 * What: Locks scroll across all resolved SharePoint/document scroll containers and adds modal CSS classes.
 * Why: Saves prior inline `overflow` styles per element so background scrolling cannot bleed behind open dialogs.
 * When: Invoked by `useModalScrollLock` when the active modal count rises from 0 to 1.
 * Created: 2026-11-04 16:56 IST
 * Last Modified: 2026-11-04 16:56 IST
 */
function lockScroll(): void {
  const containers = getScrollContainers();

  savedContainerStyles = containers.map((el) => ({
    el,
    overflowY: el.style.getPropertyValue("overflow-y"),
    overflowYPriority: el.style.getPropertyPriority("overflow-y"),
    overflowX: el.style.getPropertyValue("overflow-x"),
    overflowXPriority: el.style.getPropertyPriority("overflow-x"),
    touchAction: el.style.getPropertyValue("touch-action"),
    touchActionPriority: el.style.getPropertyPriority("touch-action"),
  }));

  if (document.documentElement) {
    document.documentElement.classList.add("cer-modal-open");
  }
  if (document.body) {
    document.body.classList.add("cer-modal-open");
  }

  containers.forEach((el) => {
    el.style.setProperty("overflow-y", "hidden", "important");
    el.style.setProperty("overflow-x", "hidden", "important");
    el.style.setProperty("touch-action", "none", "important");
  });
}

/**
 * What: Restores saved container `overflow` styles and removes modal scroll-lock helper classes.
 * Why: Re-enables normal page and SharePoint canvas scrolling cleanly without leaving stale inline styles.
 * When: Invoked by `useModalScrollLock` cleanup when the active modal count returns to 0.
 * Created: 2026-11-04 16:56 IST
 * Last Modified: 2026-11-04 16:56 IST
 */
function unlockScroll(): void {
  if (document.documentElement) {
    document.documentElement.classList.remove("cer-modal-open");
  }
  if (document.body) {
    document.body.classList.remove("cer-modal-open");
  }

  savedContainerStyles.forEach(
    ({
      el,
      overflowY,
      overflowYPriority,
      overflowX,
      overflowXPriority,
      touchAction,
      touchActionPriority,
    }) => {
      try {
        if (overflowY) {
          el.style.setProperty("overflow-y", overflowY, overflowYPriority);
        } else {
          el.style.removeProperty("overflow-y");
        }

        if (overflowX) {
          el.style.setProperty("overflow-x", overflowX, overflowXPriority);
        } else {
          el.style.removeProperty("overflow-x");
        }

        if (touchAction) {
          el.style.setProperty("touch-action", touchAction, touchActionPriority);
        } else {
          el.style.removeProperty("touch-action");
        }
      } catch {
        // Safe fallback in case elements were detached
      }
    }
  );

  savedContainerStyles = [];
}

/**
 * What: React hook that locks background page scrolling while a modal or dialog is open.
 * Why: Uses a reference counter so nested modals only restore page scroll when the last modal closes.
 * When: Called inside modal components (`StatusHistoryModal`, `ApprovalDecisionModal`, `BulkApprovalModal`, etc.).
 * Created: 2026-11-04 16:56 IST
 * Last Modified: 2026-11-04 16:56 IST
 */
export function useModalScrollLock(isOpen: boolean): void {
  useEffect(() => {
    if (!isOpen || typeof document === "undefined") return;

    activeModalCount++;
    if (activeModalCount === 1) {
      lockScroll();
    }

    return () => {
      activeModalCount = Math.max(0, activeModalCount - 1);
      if (activeModalCount === 0) {
        unlockScroll();
      }
    };
  }, [isOpen]);
}

