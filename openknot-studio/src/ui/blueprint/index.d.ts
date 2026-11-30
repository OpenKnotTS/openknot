import type { BlueprintData } from "../blueprint-data.ts";

/** What the Blueprint asks of the page that hosts it. */
type BlueprintHost = {
  /** Open a source location (`file:` URI with `#L…`) in the IDE. */
  openLink(uri: string): void;
  /** Whether the host opens links, which a source location is when it is one. */
  canOpen(): boolean;
  /** Whether a request can be sent to the chat now. */
  canSend(): boolean;
  /** Send the prompt about a card to the chat. */
  send(id: string, prompt: string): Promise<boolean>;
  /** The Changes panel of the navigator is ready to be filled. */
  mountChanges(panel: HTMLElement): void;
  /** The Changes review was opened or closed. */
  reviewing(on: boolean): void;
  /** Ask the host for the full screen, or for the page inline again when it has the full screen. */
  toggleFullscreen(): void;
};

export type ReviewPlan = {
  /** What the dry run says of a card of the graph. */
  items: Record<string, { status: "ok" | "change" | "new"; reason: string }>;
  /** The files of the proposed patch, with the rows of their hunks. */
  files: {
    path: string;
    status: string;
    added: number;
    removed: number;
    text: string;
    line: number;
    rows: { kind: "context" | "added" | "removed"; old: number | null; next: number | null; line: string }[];
  }[];
  version: string;
};

export type Blueprint = {
  /** Draw a graph, keeping the selected card when it still exists. */
  load(data: BlueprintData, keep?: string): void;
  select(id: string): void;
  /** Show the proposed change of a file of the patch. */
  diff(path: string): void;
  selected(): string | null;
  review(plan: ReviewPlan | null): void;
  /** Show the button of the full screen when the host has one. */
  offerFullscreen(offered: boolean): void;
  /** Show the button of the Changes when the host calls the tools of the server for the page. */
  offerChanges(offered: boolean): void;
  reviewing(): boolean;
  redraw(): void;
};

export function mountBlueprint(host: BlueprintHost): Blueprint;
