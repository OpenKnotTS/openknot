/**
 * What Escape closes, from the top of the page down: the first that is open is what the user is looking at, whatever has the focus.
 * Back is the last, so that Escape goes back in the graph when nothing lies over it.
 */
const layers = ["popover", "settings", "menu", "picker", "search", "file", "narration", "back"] as const;
type Dismissal = { isOpen: () => boolean; close: () => void };

const popover = () => document.querySelector<HTMLElement>(":popover-open");
const dismissals = new Map<(typeof layers)[number], Dismissal>([
  ["popover", { isOpen: () => !!popover(), close: () => popover()!.hidePopover() }],
]);

/** Escape closes a layer of the page when it is open and none of those above it is. */
export function closedByEscape(layer: Exclude<(typeof layers)[number], "popover">, dismissal: Dismissal) {
  dismissals.set(layer, dismissal);
}

const ownKeys = "textarea, input, select, dialog, [role=menu], #kind-picker, #file-view";
/** Whether what has the focus has its own keys, which are not the graph's then: a field, a list, a menu, or what lies over the graph. */
export const hasOwnKeys = (element: Element | null) => !!element?.closest(ownKeys);
/** The same for the arrows, which what divides two panels has too. */
export const hasOwnArrows = (element: Element | null) => hasOwnKeys(element) || !!element?.closest("[role=separator]");

/** A key that is held with one of these is a shortcut of the browser or of the system, and none of the page. Shift only writes another key. */
export const isShortcut = ({ altKey, ctrlKey, metaKey }: KeyboardEvent) => altKey || ctrlKey || metaKey;

/** Escape is heard once for the whole page, before what has the focus hears it: it closes one thing at a time. */
export function mountEscape() {
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape") {
        return;
      }
      const top = layers.map((layer) => dismissals.get(layer)).find((dismissal) => dismissal?.isOpen());
      if (top) {
        event.preventDefault();
        event.stopPropagation();
        top.close();
      }
    },
    true,
  );
}
