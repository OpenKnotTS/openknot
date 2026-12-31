import type { Making } from "../../making.ts";
import type { PlanKnot } from "../../plan-knot.ts";
import type { Hunk } from "../../snapshots.ts";
import type { BlueprintData } from "../blueprint-data.ts";
import type { Said } from "../chat.ts";

/**
 * The whole text of a file of the workspace, its absolute path, the `file:` URL that the host opens it by and what the plan changed in
 * it, or what is to be told of why it is not read.
 */
export type FileRead =
  | { file: { path: string; uri: string; text: string; changes: Hunk[] }; error?: never }
  | { error: string; file?: never };

/** What the Blueprint asks of the page that hosts it. */
type BlueprintHost = {
  /** Ask the host to open a link, as the `file:` URL of a source location with its line: why it is not opened is told in the status line. */
  openLink(uri: string): void;
  /** Whether the host opens links, whatever the page is doing now. */
  opensLinks(): boolean;
  /** Why the host cannot be asked to open a link now, or nothing when it can, said as the menu says what it cannot send. */
  unopenable(): string;
  /** Read a file of the workspace; the status line is not touched. */
  readFile(path: string): Promise<FileRead>;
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
  /** A flow is told on the graph, or is not any more. */
  narrating(on: boolean): void;
  /** Ask the host for the full screen, or for the page inline again when it has the full screen. */
  toggleFullscreen(): void;
};

/** What a plan says of the knots of the graph that is drawn, by their ids, and how far each is while the plan is implemented. */
export type PlanItems = Record<
  string,
  {
    status: PlanKnot["status"];
    /** The name that the knot has in the code and the one that the plan gives it, whatever else of it changes. */
    renamed: { from: string; to: string } | null;
    reason: string;
    making: Making | null;
    /** The plan is done: what it says of the knot is in the code. */
    done: boolean;
  }
>;

export type Blueprint = {
  /** Draw the graph of a target with the plan that is of it (see `plan`), in the view that is shown, with the knot `keep` open when that view has it. */
  load(data: BlueprintData, items: PlanItems | null, keep?: string): void;
  /**
   * Set the plan, whose knots are marked on the graph as new, modified, renamed and removed while its panel is open, or take it away. It is
   * shown in the view that the user chose last for a plan, which is the Focused view until they choose another; the view that was shown before is
   * given back when the plan is taken away, or the panel is closed. `data` is the graph with the plan in it, when that is another.
   */
  plan(items: PlanItems | null, data?: BlueprintData): void;
  /** Open the panel of the plan, in the view that is shown, or close it. */
  openPlan(on: boolean): void;
  /** Tell a flow on the graph, step by step, over what is shown. Whether any of its knots is one that is drawn by itself. */
  narrate(title: string, steps: { id: string; text: string }[]): boolean;
  /** End the flow that is told, if one is: the graph shows what it showed before it. */
  endNarration(): void;
  /**
   * Select a knot, which may be several knots that are one subject, where the user is: the one that the view that is shown has,
   * else the first that the Application has, else the first that another view has. With `code`, its code is shown too, for as long
   * as the knot is open. A file that is open over the graph is closed. Whether a view has any of them.
   */
  select(ids: string[], code?: boolean): boolean;
  /** Show a whole file of the workspace over the graph, at a line of it. */
  openFile(path: string, line: number): void;
  /** The knot that the user has open, which is the one that was open before a flow that is being told. */
  selected(): string | null;
  /** Close the menu of a knot, with what it was opened on: the graph that it was opened on is not the one that is shown. */
  closeMenu(): void;
  /** Show the button of the full screen when the host has one. */
  offerFullscreen(offered: boolean): void;
  /** The settings were applied or the host's theme changed: the colours are read again. */
  redraw(): void;
};

export function mountBlueprint(host: BlueprintHost): Blueprint;
