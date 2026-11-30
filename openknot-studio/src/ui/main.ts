import packageJson from "../../package.json" with { type: "json" };
import type { ArchitectureCard } from "../architecture.ts";
import { nodesByIdentity, refreshedDeclaration, selectionArguments, selectionKey } from "../graph.ts";
import type { Graph, GraphNode, Launch, TargetKind } from "../graph.ts";
import { composeMessage, messageLength, messageLimit } from "../message.ts";
import { texts } from "../texts/index.ts";
import { blueprintData, proposedGraph } from "./blueprint-data.ts";
import type { BlueprintData } from "./blueprint-data.ts";
import { mountBlueprint } from "./blueprint/index.js";
import { changesView } from "./changes.ts";
import { settingsView } from "./settings.ts";
import { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult, ContentBlock } from "@modelcontextprotocol/sdk/types.js";

const element = <E extends Element>(selector: string) => document.querySelector<E>(selector)!;
const select = element<HTMLSelectElement>("#application");
const refresh = element<HTMLButtonElement>("#refresh");
/** The page tells of the graph and of the settings each in a line of its own, the settings first: neither clears the other. */
const lineOf =
  (line: HTMLElement) =>
  (message: string, error = false) => {
    line.textContent = message;
    line.hidden = !message;
    line.classList.toggle("error", error);
  };
const report = lineOf(element("#notice"));
const reportSettings = lineOf(element("#settings-notice"));
const app = new App({ name: "openknot-studio", version: packageJson.version });

type Entry = {
  id: string;
  kind: TargetKind;
  name: string;
  file: string;
  line: number;
  ambiguous?: true;
  launch?: Launch;
};
type ResultData = {
  applications: Entry[];
  selectedApplicationId?: string;
  descriptionGraph?: Graph;
  selectionMissing?: true;
};

/** The entries that the picker lists, the one whose graph the Blueprint shows, and that graph. */
let catalogue: Entry[] = [];
let visible: Entry | undefined;
let graph: Graph | undefined;
/** The graph nodes and the cards of the Blueprint, by the ID that it knows them by, and the nodes by their identity. */
let nodes = new Map<string, GraphNode>();
let identities = new Map<string, GraphNode>();
let cards: BlueprintData["N"] = {};
/** The cards of an architecture that are drawn on the graph of a target, and the target that they are of. */
let proposed: { key: string; cards: ArchitectureCard[] } | undefined;
let request = 0;
/** Whether the graph on the page is what the server said of the selection after this page connected. */
let fresh = false;
let sending = false;

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** What names an entry for people, in the picker and in the chat. */
const labelOf = (item: Entry) => `${item.name} — ${item.file}:${item.line}`;

/** The selected card of the graph that is shown, as a link to its declaration. */
const selectedSource = () => {
  const card = cards[blueprint.selected() ?? ""];
  return card?.source && { name: card.name, uri: card.source.uri };
};

/** The message about a card, with the link to it only when the host takes links in a message. */
const compose = (card: Parameters<typeof composeMessage>[0], note: string) =>
  composeMessage(card, note, !!app.getHostCapabilities()?.message?.resourceLink);

/** Whether the host takes a message of these blocks: it says which it takes. */
const takes = (content: ContentBlock[]) => {
  const message = app.getHostCapabilities()?.message;
  return content.every((block) =>
    block.type === "text" ? !!message?.text : block.type === "resource_link" ? !!message?.resourceLink : false,
  );
};

async function open(uri: string) {
  if (!fresh || !app.getHostCapabilities()?.openLinks) {
    return;
  }
  try {
    const result = await app.openLink({ url: uri });
    report(result.isError ? texts.blueprint.openFailed : "", !!result.isError);
  } catch (error) {
    report(texts.blueprint.openFailedBecause(reason(error)), true);
  }
}

/** The message goes to the conversation of the host as the user's own, when it is not too long. */
async function post(content: ContentBlock[]) {
  if (sending) {
    return false;
  }
  if (!takes(content)) {
    report(texts.problems.messageUnsupported, true);
    return false;
  }
  if (messageLength(content) > messageLimit) {
    report(texts.problems.messageTooLong(messageLimit), true);
    return false;
  }
  sending = true;
  try {
    const sent = await app.sendMessage({ role: "user", content });
    report(sent.isError ? texts.problems.messageDeclined : texts.sendStatus.continueInChat, !!sent.isError);
    return !sent.isError;
  } catch (error) {
    report(texts.problems.messageNotSent(reason(error)), true);
    return false;
  } finally {
    sending = false;
  }
}

/** Ask the host for a display mode. The mode that the page has is the host's to say, in its context. */
async function setDisplayMode(mode: "inline" | "fullscreen") {
  try {
    await app.requestDisplayMode({ mode });
  } catch (error) {
    report(texts.problems.displayModeNotChanged(reason(error)), true);
  }
}

/** The display mode that the button asks for: the other one than the host has, when the host offers it. */
function otherMode() {
  const context = app.getHostContext();
  const other = context?.displayMode === "fullscreen" ? "inline" : "fullscreen";
  return context?.availableDisplayModes?.includes(other) ? other : undefined;
}

/** The prompt about a card goes to the conversation with a link to the declaration it is about. */
async function send(id: string, prompt: string) {
  const card = cards[id];
  if (!fresh || !card?.source) {
    report(texts.studio.noLocation, true);
    return false;
  }
  return post(compose({ name: card.name, uri: card.source.uri }, prompt));
}

/** The card that a declaration is in the shown graph. */
const cardOf = (identity: string) => {
  const node = identities.get(identity);
  return node && `n${node.id}`;
};

const changes = changesView(app, {
  target: () => (fresh && visible ? { id: visible.id, launch: visible.launch, label: labelOf(visible) } : undefined),
  card: cardOf,
  plan: (plan) => blueprint.review(plan),
  focus: (identity) => {
    const id = cardOf(identity);
    if (id === undefined) {
      return false;
    }
    blueprint.select(id);
    return true;
  },
  cards: (cards) => {
    const next = cards && visible ? { key: selectionKey(visible), cards } : undefined;
    if (JSON.stringify(next) !== JSON.stringify(proposed)) {
      proposed = next;
      if (visible && graph) {
        show(visible, graph);
      }
    }
  },
  diff: (path) => blueprint.diff(path),
  open,
  canPost: () => takes(compose(selectedSource(), "")),
  compose: (note) => compose(selectedSource(), note),
  post,
  refreshGraph: update,
});
const blueprint = mountBlueprint({
  toggleFullscreen: () => {
    const mode = otherMode();
    if (mode) {
      void setDisplayMode(mode);
    }
  },
  openLink: (uri) => void open(uri),
  canOpen: () => !!app.getHostCapabilities()?.openLinks,
  canSend: () => fresh && !sending && takes(compose(selectedSource(), "")),
  send,
  mountChanges: changes.mount,
  reviewing: changes.open,
});

const settings = settingsView(app, { redraw: () => blueprint.redraw(), report: reportSettings, tools: () => tools() });
// The page has its themes from the first moment, and again when the settings or the host's theme say otherwise.
settings.apply();

function updatePicker(data: ResultData, wanted?: string) {
  catalogue = data.applications;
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
    group.append(new Option(labelOf(item), item.id));
  }
  // The picker is for choosing what the page then reads through the host's tools.
  select.disabled = !select.options.length || !tools();
  if (wanted) {
    select.value = wanted;
  } else {
    select.selectedIndex = -1;
  }
}
function dataOf(result: CallToolResult): ResultData {
  if (result.isError) {
    throw new Error(result.content.find((block) => block.type === "text")?.text ?? texts.problems.noCard);
  }
  const data = result.structuredContent as ResultData | undefined;
  if (!data || !Array.isArray(data.applications)) {
    throw new Error(texts.problems.noCard);
  }
  return data;
}
/** The graph of a result, which must carry one. */
function graphOf(data: ResultData): Graph {
  if (!data.descriptionGraph || !Array.isArray(data.descriptionGraph.definitions)) {
    throw new Error(texts.problems.noCard);
  }
  return data.descriptionGraph;
}

/** Draw the graph of an entry, keeping the card that was selected when the same target is drawn again. */
function show(entry: Entry, next: Graph) {
  const previous = nodes.get(blueprint.selected() ?? "");
  const same = visible && selectionKey(visible) === selectionKey(entry);
  const kept = same && previous && graph ? refreshedDeclaration(previous, next, graph) : undefined;
  visible = entry;
  graph = next;
  // The nodes of the cards of an architecture are drawn with the graph of the target that they are of.
  const drawn =
    proposed?.key === selectionKey(entry)
      ? proposedGraph(next, proposed.cards)
      : { graph: next, descriptions: undefined };
  nodes = new Map(
    [...drawn.graph.definitions, ...(drawn.graph.app ? [drawn.graph.app] : [])].map((node) => [`n${node.id}`, node]),
  );
  identities = nodesByIdentity(drawn.graph);
  select.value = entry.id;
  element("#target-name").textContent = entry.name;
  const data = blueprintData(drawn.graph, entry, drawn.descriptions);
  cards = data.N;
  blueprint.load(data, kept ? `n${kept.id}` : undefined);
}

async function update() {
  if (!tools()) {
    report(texts.problems.noServerTools, true);
    return;
  }
  const id = select.value;
  const entry = catalogue.find((item) => item.id === id);
  const current = ++request;
  fresh = false;
  changes.targetChanged();
  refresh.disabled = true;
  try {
    const data = dataOf(await app.callServerTool({ name: "graph", arguments: entry ? selectionArguments(entry) : {} }));
    if (current !== request) {
      return;
    }
    if (data.selectionMissing || !data.selectedApplicationId) {
      graph = undefined;
      visible = undefined;
      updatePicker(data);
      report(data.selectionMissing ? texts.server.unknownApplication : texts.problems.noApplications, true);
      return;
    }
    updatePicker(data, data.selectedApplicationId);
    show(
      catalogue.find((item) => item.id === data.selectedApplicationId)!,
      graphOf(data),
    );
    fresh = true;
    report("");
  } catch (error) {
    if (current !== request) {
      return;
    }
    report(`${reason(error)}${graph ? texts.studio.previousGraph : ""}`, true);
  } finally {
    if (current === request) {
      refresh.disabled = false;
      changes.targetChanged();
    }
  }
}
select.onchange = update;
refresh.onclick = update;
/** Whether the host calls the tools of the server for the page. */
const tools = () => !!app.getHostCapabilities()?.serverTools;
const toolResult = new Promise<CallToolResult>((resolve) => {
  app.addEventListener("toolresult", resolve);
});
// What the host offers, and the mode that it has, change: the button is for the mode that it can ask for now.
app.addEventListener("hostcontextchanged", () => {
  blueprint.offerFullscreen(otherMode() !== undefined);
  settings.apply();
});
app.connect().then(
  async () => {
    try {
      // The host says what it offers: the page has the controls of what it does not offer hidden or closed.
      blueprint.offerFullscreen(otherMode() !== undefined);
      blueprint.offerChanges(tools());
      settings.apply();
      // The settings are the user's own, whatever the graph is, when it comes, or whether it does.
      void settings.load();
      const data = dataOf(await toolResult);
      updatePicker(data, data.selectedApplicationId);
      if (data.selectedApplicationId && select.options.length) {
        show(
          catalogue.find((item) => item.id === select.value)!,
          graphOf(data),
        );
      }
      // Without the tools of the server there is nothing more to read, whatever the result holds.
      if (!tools()) {
        report(texts.problems.noServerTools, true);
        return;
      }
      if (!select.options.length) {
        report(texts.problems.noApplications);
        return;
      }
      if (!data.selectedApplicationId) {
        report(texts.server.selectApplication);
        return;
      }
      // The result is the host's replay of an earlier call, so it is current only once this page has asked itself.
      await update();
    } catch (error) {
      report(reason(error), true);
    } finally {
      refresh.disabled = !tools();
      changes.targetChanged();
    }
  },
  (error) => report(texts.problems.notConnected(reason(error)), true),
);
