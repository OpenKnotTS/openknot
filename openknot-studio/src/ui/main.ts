import packageJson from "../../package.json" with { type: "json" };
import type { Selection } from "../application-graph.ts";
import { selectionKey } from "../graph.ts";
import type { ContainerEntry, Graph, TargetKind } from "../graph.ts";
import type { Progress } from "../making.ts";
import type { KeptSelection } from "../plan-analysis.ts";
import type { PlanKnot } from "../plan-knot.ts";
import type { Place, PlanRecord } from "../plans.ts";
import type { Project } from "../projects.ts";
import { reasonOf } from "../reason.ts";
import { pathText } from "../short-path.ts";
import type { Hunk } from "../snapshots.ts";
import type { Opened } from "../studio.ts";
import { texts } from "../texts/index.ts";
import { blueprintData, drawnOf, planIdentity, proposedGraph, settled } from "./blueprint-data.ts";
import type { BlueprintData } from "./blueprint-data.ts";
import { mountBlueprint } from "./blueprint/index.js";
import type { FileRead, PlanItems } from "./blueprint/index.js";
import { askOf, hostChat } from "./chat.ts";
import { mountEscape } from "./keys.ts";
import { knotIndex } from "./knot-index.ts";
import { planMarks, planPanel } from "./plan-panel.ts";
import { followPlan } from "./presentation.ts";
import type { Presented } from "./presentation.ts";
import { settingsView } from "./settings.ts";
import { toolError } from "./tool-error.ts";
import { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

const element = <E extends Element>(selector: string) => document.querySelector<E>(selector)!;
const select = element<HTMLSelectElement>("#application");
const containers = element<HTMLSelectElement>("#containers");
const containerControl = element<HTMLElement>("#containers-control");
element("#containers-label").textContent = texts.studio.containersLabel;
const refresh = element<HTMLButtonElement>("#refresh");
/** The folder that the page is of, among those of the projects that it may go to. */
const project = element<HTMLSelectElement>("#project");
/** The page tells of the graph and of the settings each in a line of its own, the settings first: neither clears the other. */
const lineOf =
  (line: HTMLElement) =>
  (message: string, error = false) => {
    line.textContent = message;
    line.hidden = !message;
    line.classList.toggle("error", error);
  };
const tellGraph = lineOf(element("#notice"));
/** Tell something of the graph. When there is nothing more to tell, the line says again what the graph failed with, until it is read. */
const report = (message: string, error = false) =>
  message || !page.failure ? tellGraph(message, error) : tellGraph(page.failure, true);
const reportSettings = lineOf(element("#settings-notice"));
const app = new App({ name: "openknot-studio", version: packageJson.version });
/** Whether the host calls the tools of the server for the page. */
const tools = () => !!app.getHostCapabilities()?.serverTools;

type Entry = {
  id: string;
  kind: TargetKind;
  name: string;
  file: string;
  line: number;
};
type ResultData = {
  applications: Entry[];
  selectedApplicationId?: string;
  descriptionGraph?: Graph;
  selectionMissing?: true;
};

/** The target of the picker and the graph that its Flow, or its Behavior, has. */
type Target = { entry: Entry; graph: Graph };
/** What is drawn: the target, the graph that is drawn of it, and the selection that the graph is of. */
type Shown = Target & { selection: Selection };
/** A graph read that is outstanding: what it is doing and since when, how it is cancelled, and `done`, which settles when it ends. */
type Read = {
  phase: string;
  since: number;
  controller: AbortController;
  /** Whether it reads the workspace again, so that a selection made meanwhile is drawn from the graph that it brings. */
  refreshing: boolean;
  done: Promise<void>;
  end: () => void;
};
const newRead = (phase: string, refreshing: boolean): Read => {
  const completion = Promise.withResolvers<void>();
  return {
    phase,
    since: Date.now(),
    controller: new AbortController(),
    refreshing,
    done: completion.promise,
    end: completion.resolve,
  };
};
/** The containers that the Flow of the picker lists, which `studio_containers` tells, and whether they are known yet. */
type ContainerList = { status: "loading" | "ready" | "failed"; entries: ContainerEntry[] };
/** What the page knows of its target: the selection that is asked for, the graph of the Flow, what is drawn, and what is being read. */
const page: {
  /** The folder that is read, once a chat has said where it works. */
  directory: string | undefined;
  /** The entries that the picker lists. */
  catalogue: Entry[];
  selection: Selection | undefined;
  flow: Target | undefined;
  shown: Shown | undefined;
  containers: ContainerList;
  read: Read | undefined;
  /** The cancellation of the request of the containers that goes on, which only the next request of them ends: none when it ended. */
  listing: AbortController | undefined;
  /** Why there is no graph of the selection, or it is an older one, as the line says it. */
  failure: string | undefined;
} = {
  directory: undefined,
  catalogue: [],
  selection: undefined,
  flow: undefined,
  shown: undefined,
  containers: { status: "ready", entries: [] },
  read: undefined,
  listing: undefined,
  failure: undefined,
};
/** The page is reading from the start: until it has asked for the graph itself, it has only the replay of the host. */
const startup = newRead(texts.studio.readingWorkspace, true);
page.read = startup;
/** The knots of the Blueprint, by the ID that it knows them by. */
let knots: BlueprintData["N"] = {};
/** The plan of the chat, with the flow that it shows, as it was told last. */
let plan: PlanRecord | undefined;
/** How far its implementation is, while there is one. */
let progress: Progress | undefined;
/**
 * The knots of the plan (`from`), each with the one that is drawn for it on the graph (`knots`), and what they are of, by which it is
 * known whether they are drawn already.
 */
let planned: ({ of: string; from: PlanKnot[] } & Pick<PlanRecord, "knots" | "coded">) | undefined;
/** Whether the panel of the plan is open: the graph is as it is when it is not. */
let planOpen = false;

/** What a folder is called: its last part. */
const folderName = (path: string) => path.split(/[\\/]/).findLast(Boolean) ?? path;
/** What names an entry for people. */
const labelOf = (item: Entry, shown = (place: string) => place) =>
  `${item.name} — ${shown(`${item.file}:${item.line}`)}`;
/** The target that is shown, once its graph has been read: what the menu of a knot acts on, and nothing before it. */
const shown = () =>
  !page.read && !page.failure && page.shown && page.selection?.applicationId === page.shown.entry.id
    ? page.shown
    : undefined;

/** Whether the host opens links, which a source location is one of. */
const opensLinks = () => !!app.getHostCapabilities()?.openLinks;

/** Why the host cannot be asked to open a link now, or nothing when it can: it must open them, and the page must have read the graph. */
const unopenable = () => (!opensLinks() ? texts.fileView.noOpenLinks : !shown() ? texts.studio.notReady : "");

/** Ask the host to open a link; why it is not opened is told in the status line. */
async function open(uri: string) {
  const unopened = unopenable();
  if (unopened) {
    report(unopened, true);
    return;
  }
  try {
    const result = await app.openLink({ url: uri });
    report(result.isError ? texts.blueprint.openFailed : "", !!result.isError);
  } catch (error) {
    report(texts.blueprint.openFailedBecause(reasonOf(error)), true);
  }
}

/**
 * Read a file of the workspace by the tool of the server that is for this page. The status line is not touched here: the answer may be
 * to a request that is not wanted any more, and whoever asked decides whether it is told.
 */
async function readFile(path: string): Promise<FileRead> {
  if (!tools()) {
    return { error: texts.problems.noServerTools };
  }
  try {
    const result = await app.callServerTool({
      name: "studio_source_file",
      arguments: ofProject({ path, ...(plan?.work ? { planId: plan.id } : {}) }),
    });
    if (result.isError) {
      throw toolError(result);
    }
    const file = result.structuredContent as
      | { path?: unknown; uri?: unknown; text?: unknown; changes?: Hunk[] }
      | undefined;
    if (typeof file?.path !== "string" || typeof file.uri !== "string" || typeof file.text !== "string") {
      throw new Error(texts.fileView.unreadable);
    }
    return { file: { path: file.path, uri: file.uri, text: file.text, changes: file.changes ?? [] } };
  } catch (error) {
    return { error: texts.fileView.notRead(reasonOf(error)) };
  }
}

/** Ask the host for a display mode. The mode that the page has is the host's to say, in its context. */
async function setDisplayMode(mode: "inline" | "fullscreen") {
  try {
    await app.requestDisplayMode({ mode });
  } catch (error) {
    report(texts.problems.displayModeNotChanged(reasonOf(error)), true);
  }
}

/** The display mode that the button asks for: the other one than the host has, when the host offers it. */
function otherMode() {
  const context = app.getHostContext();
  const other = context?.displayMode === "fullscreen" ? "inline" : "fullscreen";
  return context?.availableDisplayModes?.includes(other) ? other : undefined;
}

/**
 * The knots that an identity is in the shown graph: the identity that the knots have from what the graph says of their nodes, which
 * is a declaration, or what a node that has none is and whom it is of. Knots that share a declaration are one subject, and all of
 * them are the knots of it; a knot that is the same as another with no declaration, in the same place, is the knot of none.
 */
let idsOf = knotIndex(knots);
const knotsOf = (identity: string) => idsOf(identity);

/** What the page says of the graph of the target: that it is being read, since when, or why it could not be. */
let graphTick: ReturnType<typeof setInterval> | undefined;
const phaseText = () => (page.read ? `${page.read.phase} ${Math.floor((Date.now() - page.read.since) / 1000)} s` : "");

const chat = hostChat(app, report);
/** Why nothing can be said in the chat now, or nothing when it can: the graph must be the one that the page has read. */
const unsendable = () => (!chat.listens() ? texts.problems.noMessages : !shown() ? texts.studio.notReady : "");

const panel = planPanel({
  focus: (knot) => void focusPlanned(knot),
  open: (place) => void openPlace(place),
  plan: () => blueprint.endNarration(),
  flow: () => void showFlow(),
});

const blueprint = mountBlueprint({
  toggleFullscreen: () => {
    const mode = otherMode();
    if (mode) {
      void setDisplayMode(mode);
    }
  },
  openLink: (uri) => void open(uri),
  opensLinks,
  unopenable,
  readFile,
  report,
  unsendable,
  say: (said) => {
    const ask = askOf(said, knots);
    if (!ask) {
      report(texts.attachments.gone, true);
      return;
    }
    void chat.say(ask);
  },
  knotsOf,
  selected: (id) => chat.select(id === null ? undefined : knots[id]),
  mountPlan: panel.mount,
  narrating: (on) => panel.narrating(on),
  planOpened: (on) => {
    planOpen = on;
    drawPlan();
  },
});

/** Whether the picker lists the target that a selection is of. */
const lists = ({ applicationId }: Selection) => page.catalogue.some(({ id }) => id === applicationId);
/** Wait until no graph is read: a read that another one replaced has ended, and its graph is still to come. */
async function settledRead() {
  while (page.read) {
    await page.read.done;
  }
}
/**
 * Go to the graph that the plan is of, or its flow, and tell whether it is there to find a knot in. A target that the folder has not is
 * told, and the graph that is shown stays; a read that failed has told why, and leaves the graph that was read before it.
 */
async function reach(selection: Selection): Promise<boolean> {
  if (page.catalogue.length && !lists(selection)) {
    report(texts.attachments.gone, true);
    return false;
  }
  await choose(selection);
  await settledRead();
  return page.shown?.entry.id === selection.applicationId;
}

/** Whether a graph is the one that is drawn. */
const isShown = (selection: Selection) =>
  !!page.shown && selectionKey(selection) === selectionKey(page.shown.selection);

/**
 * The plan as it is drawn on a graph, while its panel is open: nothing when it is of another graph. Once it is implemented its knots
 * are those of the code, as far as the code has them.
 */
function plannedOn({ graph, selection }: Shown): typeof planned {
  if (!planOpen || !plan?.knots.length || selectionKey(plan.selection) !== selectionKey(selection)) {
    return undefined;
  }
  // Until then what the code gets or loses is not of the plan, and from then on all of it is what the plan is compared with.
  const wanted = plan.work ? { knots: settled(graph, plan.knots) } : { knots: plan.knots, coded: plan.coded };
  return { of: JSON.stringify([selectionKey(selection), isWritten(graph), wanted]), from: plan.knots, ...wanted };
}
/** Whether the graph is that of the code that the plan was done in: there is nothing of the plan to draw over it. */
const isWritten = (graph: Graph) => !!plan?.done && plan.work?.directory === graph.root;

/** Mark the plan on the graph that is drawn, which is drawn again when the plan has changed it, or take it away. */
function drawPlan() {
  if (!page.shown) {
    return;
  }
  const next = plannedOn(page.shown);
  const data = next?.of === planned?.of ? undefined : projectGraph(page.shown);
  blueprint.plan(planItems(), data);
}
/** What the plan that is drawn says of the knots of the graph: nothing when none is. */
function planItems(): PlanItems | null {
  if (!planned) {
    return null;
  }
  const items: PlanItems = {};
  for (const { identity, item } of planMarks(planned.knots, progress, !!plan?.done)) {
    for (const id of knotsOf(identity)) {
      items[id] = item;
    }
  }
  return items;
}

/** What the plan calls a knot, by which its links, its comparison and its flow name it: its identity, or the name of one that it adds. */
const calledIn = ({ identity, name }: PlanKnot) => identity ?? name;
/** The knots that are drawn for what the plan calls one, which the code may have by another identity by now. */
function drawnFor(called: string) {
  const drawn = planned?.knots[planned.from.findIndex((knot) => calledIn(knot) === called)];
  return knotsOf(drawn ? planIdentity(drawn) : called);
}

/** Open a knot of the plan on the graph that the plan is of. */
async function focusPlanned(knot: PlanKnot) {
  if (!plan || !(await reach(plan.selection))) {
    return;
  }
  const ids = drawnFor(calledIn(knot));
  if (ids.length) {
    blueprint.select(ids);
  } else {
    report(texts.attachments.gone, true);
  }
}

/**
 * Go to what an entry of the comparison is of, on the graph that the plan is of: its knot, with its code shown, and else its file at
 * its line.
 */
async function openPlace({ knot, path, line = 1 }: Place) {
  if (!plan) {
    return;
  }
  const reached = await reach(plan.selection);
  if (reached && blueprint.select(knot === undefined ? [] : drawnFor(knot), true)) {
    return;
  }
  if (path !== undefined) {
    blueprint.openFile(path, line);
  } else if (reached) {
    report(texts.attachments.gone, true);
  }
}

/** Go to the graph that the flow of the chat is of, and tell the flow there. */
async function showFlow() {
  if (plan?.flow && (await reach(plan.flow.selection ?? plan.selection))) {
    tellFlow();
  }
}
/** Tell the flow that the chat shows, when the graph that it is of is the one that is drawn. */
function tellFlow() {
  if (!plan?.flow || !isShown(plan.flow.selection ?? plan.selection)) {
    return;
  }
  const steps = plan.flow.steps.flatMap(({ knot, text }) => {
    const [id] = drawnFor(knot);
    return id === undefined ? [] : [{ id, text }];
  });
  const told = blueprint.narrate(plan.flow.title, steps);
  if (!told) {
    report(texts.narration.notDrawn, true);
  }
}

/** The last thing that the page was told to show: what still goes to the one before it ends there. */
let presenting: Presented | undefined;
/** The showings of flows that were told: one is not told again by itself when the user comes back to its folder. */
const toldFlows = new Set<string>();

/**
 * What the chat has on the graph has changed, or the page goes to another folder: it goes to the graph that it is of, and shows it,
 * except when the code was only compared with the plan, which leaves the page where the user has it. The panel opens for a plan that
 * was not there and for a flow, and stays as the user left it for what changes in a plan.
 */
async function present(shownNow: Presented) {
  const { directory, projects, selection, plan: next, progress: far } = shownNow;
  presenting = shownNow;
  listProjects(projects, directory);
  // What a chat decides after its plan is done is another plan, under the same ID.
  const before = plan?.id === next?.id && (next?.done || !plan?.done) ? plan : undefined;
  plan = next;
  progress = far;
  panel.show(next);
  panel.progress(next, far);
  const compared = JSON.stringify(next?.comparison) !== JSON.stringify(before?.comparison);
  const flows = !!next?.flow && !toldFlows.has(next.flow.shown);
  planToggle.hidden = !next;
  // The panel does not wait for the graph, which takes the plan when it is drawn.
  if (!next) {
    blueprint.openPlan(false);
  } else if (!planOpen && (flows || (next.knots.length > 0 && !before?.knots.length))) {
    blueprint.openPlan(true);
  }
  // A graph that the page does not know may have been written since it read the folder.
  if (directory !== page.directory || (selection && !lists(selection))) {
    await openProject(directory, selection);
  } else if (selection && !(before && compared)) {
    await choose(selection);
  }
  if (presenting !== shownNow) {
    return;
  }
  if (!next) {
    return;
  }
  // The code was compared with the plan, so there is code that the page has not read.
  if (before && compared) {
    await update();
    if (presenting !== shownNow) {
      return;
    }
  }
  drawPlan();
  if (flows) {
    // The user may have had the graph read again meanwhile, which would end the flow.
    await settledRead();
    if (presenting !== shownNow) {
      return;
    }
    toldFlows.add(next.flow!.shown);
    tellFlow();
  }
}

// The host takes the page away: what it reads is cancelled.
app.onteardown = async () => {
  planFollower?.stop();
  page.listing?.abort();
  if (page.read) {
    page.read.controller.abort();
    finish(page.read);
  }
  return {};
};
let planFollower: ReturnType<typeof followPlan> | undefined;

const planToggle = element<HTMLButtonElement>("#plan-toggle");
planToggle.onclick = () => blueprint.openPlan(!planOpen);

/** While the graph is read the page says so, as long as it takes; whatever ends it says what it ended in. */
function tellRead() {
  if (page.read) {
    report(phaseText());
  }
}

/** Whether the server is reading for the page: the graph, a container, or the containers of the Flow. */
const reading = () => !!page.read || page.listing !== undefined;

function syncGraphState() {
  clearInterval(graphTick);
  graphTick = page.read ? setInterval(tellRead, 1000) : undefined;
  element("#stage").setAttribute("aria-busy", String(!!page.read));
  planToggle.disabled = app.getHostCapabilities() !== undefined && !tools();
  // Refresh is there while the workspace is read too: a read that does not end is left by reading from the start.
  refresh.disabled = !tools() || !page.directory;
  refresh.title = reading() ? texts.studio.restartRead : texts.studio.readAgain;
  // The picker is for choosing what the page then reads through the host's tools.
  select.disabled = !select.options.length || !tools();
  project.disabled = !project.options.length;
  containers.disabled =
    !!page.failure ||
    !page.shown ||
    page.shown.entry.id !== page.selection?.applicationId ||
    !page.containers.entries.length;
  tellRead();
}
syncGraphState();

const settings = settingsView(app, {
  redraw: () => blueprint.redraw(),
  report: reportSettings,
  tools: () => tools(),
});
mountEscape();
// The page has its themes from the first moment, and again when the settings or the host's theme say otherwise.
settings.apply();

function updatePicker(data: ResultData, wanted?: string) {
  page.catalogue = data.applications;
  select.replaceChildren();
  const groups = new Map<string, HTMLOptGroupElement>();
  for (const item of data.applications) {
    const label = texts.studio.targetKind[item.kind];
    let group = groups.get(label);
    if (!group) {
      group = document.createElement("optgroup");
      group.label = label;
      groups.set(label, group);
      select.append(group);
    }
    const display = pathText((shown) => labelOf(item, shown));
    const option = new Option(display.text, item.id);
    option.title = display.title;
    group.append(option);
  }
  if (wanted) {
    select.value = wanted;
  } else {
    select.selectedIndex = -1;
  }
}
function dataOf(result: CallToolResult): ResultData {
  if (result.isError) {
    throw toolError(result);
  }
  const data = result.structuredContent as ResultData | undefined;
  if (!data || !Array.isArray(data.applications)) {
    throw new Error(texts.problems.noKnot);
  }
  return data;
}
/** A frame has been painted: the callback of the first runs before its paint, so the one that it asks for runs after it. */
const painted = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
/** The graph of a result, which must carry one. */
function graphOf(data: ResultData): Graph {
  if (!data.descriptionGraph || !Array.isArray(data.descriptionGraph.definitions)) {
    throw new Error(texts.problems.noKnot);
  }
  return data.descriptionGraph;
}

/** The knot that is open, and the selection that it is drawn for, before the graph is replaced. */
function snapshot() {
  const knot = knots[blueprint.selected() ?? ""];
  return page.shown && knot ? { key: selectionKey(page.shown.selection), identity: knot.identity } : undefined;
}

/** The chooser of containers: what is being found, or the containers of the Flow and the one that is selected. */
function renderContainers() {
  containerControl.hidden = page.containers.status !== "loading" && !page.containers.entries.length;
  if (page.containers.status === "loading") {
    containers.replaceChildren(new Option(texts.studio.findingContainers, ""));
    return;
  }
  containers.replaceChildren(new Option(texts.blueprint.picker.all, ""));
  for (const container of page.containers.entries) {
    containers.add(
      new Option(`${container.name}${container.ambiguous ? texts.studio.containerAmbiguous : ""}`, container.id),
    );
  }
  containers.value = page.containers.entries.find((item) => item.id === page.selection?.container)?.id ?? "";
}

function projectGraph({ graph, entry, selection }: Shown) {
  planned = plannedOn({ graph, entry, selection });
  // The nodes of the knots of a plan are drawn with the graph of the target that they are of.
  const view =
    planned && !isWritten(graph)
      ? proposedGraph(graph, planned.knots, planned.coded)
      : { graph, descriptions: undefined, removed: undefined };
  const data = blueprintData(view.graph, entry, view.descriptions, view.removed);
  knots = data.N;
  idsOf = knotIndex(knots);
  return data;
}

/** Draw the graph of a selection, keeping the knot that was selected when the same selection is drawn again. */
function show(next: Shown, previous?: ReturnType<typeof snapshot>) {
  const { entry, selection } = next;
  renderContainers();
  select.value = entry.id;
  select.title = select.selectedOptions[0]?.title || entry.name;
  const data = projectGraph(next);
  const [kept] = previous?.key === selectionKey(selection) ? knotsOf(previous.identity) : [];
  blueprint.load(data, planItems(), kept);
}

/** Draw nothing: what was drawn is of another folder than the one that the page says that it is of. */
function clearDrawing() {
  planned = undefined;
  const data = {
    ...drawnOf({ definitions: [], problems: [] }),
    target: { kind: "", name: "", summary: "", title: "" },
  };
  knots = data.N;
  idsOf = knotIndex(knots);
  blueprint.load(data, null);
}

/** What a tool that reads the project is asked with. */
const ofProject = (asked: Record<string, unknown>) => ({ directory: page.directory, ...asked });

/** The containers that a Flow lists, as the server tells them. */
async function readContainers(applicationId: string, signal: AbortSignal): Promise<ContainerEntry[]> {
  const result = await app.callServerTool(
    { name: "studio_containers", arguments: ofProject({ applicationId }) },
    { signal },
  );
  if (result.isError) {
    throw toolError(result);
  }
  return (result.structuredContent as { containers: ContainerEntry[] }).containers;
}

/** The graph of a container of a Flow, or nothing when the Flow does not list it. */
async function readContainer(read: Read, applicationId: string, containerId: string): Promise<Graph | undefined> {
  const result = await app.callServerTool(
    { name: "studio_container", arguments: ofProject({ applicationId, containerId }) },
    { signal: read.controller.signal },
  );
  if (result.isError) {
    throw toolError(result);
  }
  const answer = result.structuredContent as Graph | { missing: true } | undefined;
  if (answer && "missing" in answer) {
    return undefined;
  }
  if (!answer || !Array.isArray(answer.definitions)) {
    throw new Error(texts.problems.noKnot);
  }
  return answer;
}

/**
 * The containers that the Flow lists are asked for after its graph is drawn, and fill the chooser when they come. The Flow is usable
 * meanwhile, and a list that fails is told in the line without taking the drawing from it. The list belongs to the Flow that it was
 * asked for: the page replacing that Flow ends it (see `replaceFlow`), and what it ended is not for the chooser.
 */
async function findContainers(applicationId: string) {
  const listing = new AbortController();
  page.listing = listing;
  let next: ContainerList = { status: "ready", entries: [] };
  let reason: string | undefined;
  try {
    next = { status: "ready", entries: await readContainers(applicationId, listing.signal) };
  } catch (error) {
    next = { status: "failed", entries: [] };
    reason = reasonOf(error);
  }
  if (page.listing !== listing) {
    return;
  }
  page.listing = undefined;
  page.containers = next;
  renderContainers();
  syncGraphState();
  if (reason !== undefined) {
    report(reason, true);
  }
}

/** The graph could not be read, or there is none to read: the page says why, in the line and where Plan is. */
function failGraph(why: string) {
  page.failure = why;
  syncGraphState();
  report("");
}

/** What a read says while it draws a selection: the container that it opens, which the list may not have yet, or the drawing. */
const phaseOf = (wanted: Selection) => {
  const container = page.containers.entries.find((item) => item.id === wanted.container);
  return wanted.container ? texts.studio.openingContainer(container?.name ?? wanted.container) : texts.studio.drawing;
};

/** The Flow of the page is another graph, or none: the request of the containers of the one that it was is of nothing now. */
function replaceFlow(flow: Target | undefined) {
  page.listing?.abort();
  page.listing = undefined;
  page.flow = flow;
}

/** There is no target: what was read of it, and the request of its containers, are of nothing now. */
function clearTarget() {
  replaceFlow(undefined);
  page.shown = undefined;
  containerControl.hidden = true;
}

/** A read of the graph begins: the one that it replaces is cancelled, so that no answer of it is drawn. */
function begin(phase: string, refreshing = false) {
  page.read?.controller.abort();
  const read = newRead(phase, refreshing);
  page.read = read;
  page.failure = undefined;
  return read;
}

/** A read of the graph ends, whatever it ended in: what it replaced does not hold the page. */
function finish(read: Read) {
  if (read === page.read) {
    page.read = undefined;
    syncGraphState();
  }
  read.end();
}

/**
 * Draw what a selection names: the graph of the Flow, or of its container. A container that the Flow does not list, whichever way
 * that is found, is All, and the line says so. A selection that was asked for while this one was read is drawn instead.
 */
async function drawSelection(read: Read, wanted: Selection, flow: Target, previous?: ReturnType<typeof snapshot>) {
  read.phase = phaseOf(wanted);
  syncGraphState();
  const graph = wanted.container ? await readContainer(read, wanted.applicationId, wanted.container) : flow.graph;
  if (read !== page.read) {
    return;
  }
  read.phase = texts.studio.drawing;
  tellRead();
  await painted();
  if (read !== page.read) {
    return;
  }
  if (page.selection && selectionKey(page.selection) !== selectionKey(wanted)) {
    await drawSelection(read, page.selection, flow, previous);
    return;
  }
  const selection = graph ? wanted : { applicationId: wanted.applicationId };
  page.selection = selection;
  page.shown = { entry: flow.entry, graph: graph ?? flow.graph, selection };
  show(page.shown, previous);
  report(graph ? "" : texts.server.unknownContainer);
}

/**
 * Draw the selection as the workspace was read last, so that nobody waits for a graph that Studio has: it is there while the workspace
 * is read, and is what is read when the workspace is still what it was. It answers whether it is, and there is nothing to read.
 */
async function drawKept(read: Read, wanted: { [Name in keyof Selection]?: string | undefined }): Promise<boolean> {
  const result = await app.callServerTool(
    { name: "studio_kept", arguments: ofProject(wanted) },
    { signal: read.controller.signal },
  );
  // Another container that was chosen meanwhile is drawn from the graph that is read.
  if (read !== page.read || page.selection?.container !== wanted.container) {
    return false;
  }
  if (result.isError) {
    throw toolError(result);
  }
  const kept = result.structuredContent as (Omit<KeptSelection, "graph"> & { graph?: ResultData }) | undefined;
  const id = kept?.graph?.selectedApplicationId;
  if (!kept?.graph || id === undefined) {
    return false;
  }
  updatePicker(kept.graph, id);
  const flow = { entry: page.catalogue.find((item) => item.id === id)!, graph: graphOf(kept.graph) };
  replaceFlow(flow);
  page.containers = kept.containers
    ? { status: "ready", entries: kept.containers }
    : { status: "loading", entries: [] };
  // A container that was not kept is drawn when it is read, and its Flow until then.
  page.selection = { applicationId: id, ...(wanted.container ? { container: wanted.container } : {}) };
  page.shown = {
    entry: flow.entry,
    graph: kept.container ?? flow.graph,
    selection: kept.container ? page.selection : { applicationId: id },
  };
  show(page.shown);
  if (kept.current) {
    report("");
  }
  return kept.current;
}

/** Read the workspace and draw the selection; `restart` has the read that goes on stopped, and the workspace read from the start. */
async function update(restart = false) {
  if (!tools()) {
    page.read = undefined;
    failGraph(texts.problems.noServerTools);
    return;
  }
  const applicationId = page.selection?.applicationId;
  const entry = page.catalogue.find((item) => item.id === applicationId);
  const read = begin(entry ? texts.studio.analysingTarget(entry.name) : texts.studio.readingWorkspace, true);
  if (restart) {
    // The containers that were being found are of the read that is stopped: the graph that comes finds them again.
    page.listing?.abort();
    page.listing = undefined;
  }
  // What the menu was opened on is of the graph that is replaced.
  blueprint.closeMenu();
  // The graph is being read: for the page that has been waiting for it since it started, it is as long as it has waited.
  syncGraphState();
  try {
    if (!page.shown) {
      const current = await drawKept(read, { applicationId, container: page.selection?.container });
      if (read !== page.read) {
        return;
      }
      if (current) {
        if (page.containers.status === "loading") {
          void findContainers(page.shown!.entry.id);
        }
        return;
      }
      if (page.shown) {
        read.phase = texts.studio.updating;
        syncGraphState();
      }
    }
    const data = dataOf(
      await app.callServerTool(
        {
          name: "studio_graph",
          arguments: ofProject({
            ...(applicationId === undefined ? {} : { applicationId }),
            ...(restart ? { restart } : {}),
          }),
        },
        { signal: read.controller.signal },
      ),
    );
    if (read !== page.read) {
      return;
    }
    if (data.selectionMissing || !data.selectedApplicationId) {
      clearTarget();
      page.selection = undefined;
      updatePicker(data);
      failGraph(data.selectionMissing ? texts.server.unknownApplication : texts.problems.noApplications);
      return;
    }
    const id = data.selectedApplicationId;
    updatePicker(data, id);
    const flow = { entry: page.catalogue.find((item) => item.id === id)!, graph: graphOf(data) };
    const previous = snapshot();
    replaceFlow(flow);
    // What is drawn is what is asked for when the graph is here, and not what was asked for when it was read again.
    const wanted = page.selection ?? { applicationId: id };
    // A container that is asked for is drawn once the list says it is there; a Flow is drawn without waiting for its containers.
    if (wanted.container) {
      const entries = await readContainers(id, read.controller.signal);
      if (read !== page.read) {
        return;
      }
      page.containers = { status: "ready", entries };
    } else {
      page.containers = { status: "loading", entries: [] };
    }
    await drawSelection(read, wanted, flow, previous);
    if (read !== page.read) {
      return;
    }
    if (page.containers.status === "loading") {
      void findContainers(id);
    }
  } catch (error) {
    if (read === page.read) {
      failGraph(`${reasonOf(error)}${page.shown ? texts.studio.previousGraph : ""}`);
    }
  } finally {
    finish(read);
  }
}
async function choose(wanted: Selection) {
  const asked = page.selection;
  // What is shown, or is being read, is not read again.
  if (asked && selectionKey(asked) === selectionKey(wanted) && (page.read || shown())) {
    await page.read?.done;
    return;
  }
  page.selection = wanted;
  select.value = wanted.applicationId;
  if (asked?.applicationId !== wanted.applicationId) {
    clearTarget();
  } else if (page.read?.refreshing) {
    // The graph that is read again is the one that the selection is drawn from: it takes the selection when it comes.
    renderContainers();
    await page.read.done;
    return;
  }
  if (!page.flow || !page.shown || page.failure) {
    await update();
    return;
  }
  const read = begin(phaseOf(wanted));
  try {
    await drawSelection(read, wanted, page.flow);
  } catch (error) {
    if (read === page.read) {
      failGraph(reasonOf(error));
    }
  } finally {
    finish(read);
  }
}
/** The user chose a target or a container: the page is there until its chat shows something else. */
select.onchange = () => void choose({ applicationId: select.value });
containers.onchange = () => {
  if (page.selection) {
    void choose({
      applicationId: page.selection.applicationId,
      ...(containers.value ? { container: containers.value } : {}),
    });
  }
};
/** The folders that the page may go to, those of each project together under the name of the first, and the one that it is of. */
function listProjects(projects: Project[], directory: string) {
  project.replaceChildren(
    ...projects.map((folders) => {
      const group = document.createElement("optgroup");
      group.label = folderName(folders[0]!);
      group.append(
        ...folders.map((folder) => {
          const option = new Option(folderName(folder), folder);
          option.title = folder;
          return option;
        }),
      );
      return group;
    }),
  );
  project.value = directory;
  project.title = directory;
}
/** The user has the page go to a folder, with what was shown of it last. */
project.onchange = async () => {
  try {
    await planFollower?.goTo(project.value);
  } catch (error) {
    project.value = page.directory ?? "";
    report(reasonOf(error), true);
  }
};
refresh.onclick = () => void update(reading());
/** The page reads a folder from the start: nothing that it had is of it, and the graph that is asked for may be gone from it. */
async function openProject(directory: string, selection: Selection | undefined) {
  page.directory = directory;
  page.catalogue = [];
  select.replaceChildren();
  clearTarget();
  clearDrawing();
  page.selection = selection;
  await update();
  if (page.directory !== directory) {
    return;
  }
  // The graph that a plan was made on is gone, which leaves the plan: it is shown on what there is. One that was asked for is told.
  if (plan && selection && !page.selection && page.catalogue.length) {
    await update();
  }
}

/** Follow the plan that the page was opened for: the first answer says what it opens at, or that no chat has said where it works. */
async function follow(opened: Opened) {
  planFollower = followPlan(app, opened, {
    // What the graph is doing is told first: what the chat shows is asked for again soon.
    report: (message, error) => {
      finish(startup);
      if (!page.read) {
        report(message, error);
      }
    },
    progressed(next) {
      if (JSON.stringify(next) === JSON.stringify(progress)) {
        return;
      }
      progress = next;
      panel.progress(plan, next);
      if (planned) {
        blueprint.plan(planItems());
      }
    },
    async changed(shown) {
      if (shown) {
        await present(shown);
      } else {
        finish(startup);
        report(texts.studio.noProject);
      }
    },
  });
  await planFollower.now();
}
const toolResult = new Promise<CallToolResult>((resolve) => {
  app.addEventListener("toolresult", resolve);
});
// What the host offers and the mode that it has change: the button is for the mode that it can ask for now.
app.addEventListener("hostcontextchanged", () => {
  blueprint.offerFullscreen(otherMode() !== undefined);
  settings.apply();
  syncGraphState();
});
app.connect().then(
  async () => {
    try {
      // The host says what it offers: the page has the controls of what it does not offer hidden or closed.
      blueprint.offerFullscreen(otherMode() !== undefined);
      settings.apply();
      // The settings are the user's own, whatever the graph is, when it comes, or whether it does.
      void settings.load();
      const result = await toolResult;
      if (result.isError) {
        throw toolError(result);
      }
      // Without the tools of the server there is nothing more to read, whatever the result holds.
      if (!tools()) {
        page.read = undefined;
        failGraph(texts.problems.noServerTools);
        return;
      }
      const { directory, planId } = (result.structuredContent ?? {}) as Opened;
      await follow({ directory, planId });
    } catch (error) {
      page.read = undefined;
      failGraph(reasonOf(error));
    } finally {
      startup.end();
    }
  },
  (error) => {
    page.read = undefined;
    failGraph(texts.problems.notConnected(reasonOf(error)));
    startup.end();
  },
);
