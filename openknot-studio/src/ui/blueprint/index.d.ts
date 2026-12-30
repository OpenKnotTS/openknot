import type { Making } from "../../making.ts";
import type { BlueprintData } from "../blueprint-data.ts";
import type { Said } from "../chat.ts";

/** What the Blueprint asks of the page that hosts it. */
type BlueprintHost = {
  /** Open a source location (`file:` URI with `#L…`) in the IDE. */
  openLink(uri: string): void;
  /** Whether the host opens links, which a source location is when it is one. */
  canOpen(): boolean;
  /** Why the host cannot be asked to open a file now, or nothing when it can: the same as for a link, said as the menu says what it cannot send. */
  unopenable(): string;
  /** Ask the host to open the file at the `file:` URL, which may name a line: a refusal is told in the status line. */
  openFile(url: string): Promise<void>;
  /** The whole text of a file of the workspace and its absolute path, or what is to be told of why it is not read: the status line is not touched. */
  readFile(
    path: string,
  ): Promise<{ file: { path: string; text: string }; error?: never } | { error: string; file?: never }>;
  /** Tell something in the status line, as an error or not; an empty message clears it. */
  report(message: string, error?: boolean): void;
  /** Why nothing can be said in the chat now, or nothing when it can. */
  unsendable(): string;
  /** Say in the chat what was chosen of the menu. */
  say(said: Said): void;
  /** The ids of the knots that an identity is in the graph that is drawn: none when it is not, or when it is of knots that cannot be told apart. */
  knotsOf(identity: string): string[];
  /** The knot that is open, whenever it may have changed: nothing when none is. */
  selected(id: string | null): void;
  /** The panel of the plan is ready to be filled. */
  mountPlan(panel: HTMLElement): void;
  /** The panel of the plan was opened or closed. */
  planOpened(on: boolean): void;
  /** Ask the host for the full screen, or for the page inline again when it has the full screen. */
  toggleFullscreen(): void;
};

/** What a plan says of the knots of the graph that is drawn, by their ids, and how far each is while the plan is implemented. */
export type PlanItems = Record<
  string,
  {
    status: "change" | "rename" | "new" | "remove";
    /** The name that the knot has in the code and the one that the plan gives it, whatever else of it changes. */
    renamed: { from: string; to: string } | null;
    reason: string;
    making: Making | null;
    /** The plan is done: what it says of the knot is in the code. */
    done: boolean;
  }
>;

/** The two views of a plan: the changes on the graph of the application, or only its knots and the links between them. */
export type PlanView = "normal" | "focused";

export type Blueprint = {
  /** Draw the graph of a target, keeping the selected knot when it still exists. */
  load(data: BlueprintData, keep?: string): void;
  /**
   * Set the plan, whose knots are marked on the graph as new, modified, renamed and removed while its panel is open, or take it away. It is
   * shown in the view that `view` says, which is the Focused view until the user chooses another; the view that was shown before is
   * given back when the plan is taken away, or the panel is closed. `data` is the graph with the plan in it, when that is another.
   */
  plan(items: PlanItems | null, data?: BlueprintData): void;
  /** Open the panel of the plan, in the view that is shown, or close it. */
  openPlan(on: boolean): void;
  /** Tell a flow on the graph, step by step, over what is shown. Whether any of its knots is one that is drawn by itself. */
  narrate(title: string, steps: { id: string; text: string }[]): boolean;
  /**
   * Select a knot, which may be several knots that are one subject, where the user is: the one that the view that is shown has,
   * else the first that the Application has, else the first that another view has.
   */
  select(ids: string[]): void;
  selected(): string | null;
  /** Close the menu of a knot, with what it was opened on: the graph that it was opened on is not the one that is shown. */
  closeMenu(): void;
  /**
   * Choose how a plan is looked at, as the switch does: the choice holds for every plan that comes after, and for the graph being
   * drawn again. A narration has no other view than Focused, so that nothing changes while one is shown.
   */
  view(view: PlanView): void;
  /** Show the button of the full screen when the host has one. */
  offerFullscreen(offered: boolean): void;
  /** The settings were applied or the host's theme changed: the colours are read again. */
  redraw(): void;
};

export function mountBlueprint(host: BlueprintHost): Blueprint;
