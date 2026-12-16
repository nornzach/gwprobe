import { useEffect, useRef } from "react";

let openDialogCount = 0;
let savedOverflow = "";

/**
 * Shared modal/drawer UX behavior:
 * - Closes on Escape key
 * - Ref-counted body scroll lock (safe for nested modals/drawers)
 */
export function useDialogBehavior(open: boolean, onClose: () => void): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;

    if (openDialogCount === 0) {
      savedOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    openDialogCount += 1;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      openDialogCount = Math.max(0, openDialogCount - 1);
      if (openDialogCount === 0) {
        document.body.style.overflow = savedOverflow;
      }
    };
  }, [open]);
}
