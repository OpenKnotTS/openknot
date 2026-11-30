import type { Architecture, ArchitectureCard, Conformance } from "../architecture.ts";
import { selectionArguments, selectionKey } from "../graph.ts";
import type { Launch } from "../graph.ts";
import { texts } from "../texts/index.ts";
import { proposedIdentity } from "./blueprint-data.ts";
import type { ReviewPlan } from "./blueprint/index.js";
import type { App } from "@modelcontextprotocol/ext-apps";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";

type Selection = { id: string; launch?: Launch | undefined };
/** The selection and the label that names it for people. */
type Selected = Selection & { label: string };
/** A place in a snapshot of the workspace, and the declaration that is there, when a declaration names it. */
type Place = { path: string; line: number; uri: string; identity?: string };
type Entry = { label: string; before?: Place; after?: Place };
type Report = {
  status: "none" | "proposed" | "approved" | "ready" | "conflict";
  /** What is proposed: the cards of an architecture, or the patch that implements a change. */
  phase?: "architecture" | "implementation";
  architecture?: Architecture;
  conformance?: Conformance;
  selection?: { applicationId: string; launch?: Launch };
  summary?: string;
  id?: string;
  patch?: string;
  files?: { status: string; path: string; from?: string }[];
  changes?: (Entry & { kind: string; status: string; details: string[] })[];
  flows?: Entry[];
  conflicts?: Entry[];
  guards?: (Entry & { id: string; description: string })[];
  pending?: string[];
};
type Host = {
  /** The selected target of the page, when its graph is current. */
  target(): Selected | undefined;
  /** The card of the graph that is shown which a declaration is; nothing when no card, or more than one, is. */
  card(identity: string): string | undefined;
  /** What the dry run says of the graph that is shown, for the Blueprint to show; nothing when there is none. */
  plan(plan: ReviewPlan | null, report: Report | undefined): void;
  /** Focus the card that a declaration is; whether there is one. */
  focus(identity: string): boolean;
  /** Draw the nodes that the cards of an architecture add to the graph that is shown, or none. */
  cards(cards: ArchitectureCard[] | undefined): void;
  /** Show the proposed change of a file. */
  diff(path: string): void;
  /** Open a source location in the IDE. */
  open(uri: string): void;
  /** A message with a note, and the selected card of the graph that is shown, as the host takes it. */
  compose(note: string): ContentBlock[];
  /** Whether the host takes the message that it is sent. */
  canPost(): boolean;
  /** Post a message to the conversation of the host as the user's own; whether the host took it. */
  post(content: ContentBlock[]): Promise<boolean>;
  /** Read the graph of the selected target again. */
  refreshGraph(): Promise<void>;
};
const text = texts.changes;
/** How often a proposal that is awaited is looked for, in milliseconds. */
const interval = 3000;

const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** A path as Git writes it in a header: quoted in C style where it has a quote, a backslash or a byte that is not text. */
function unquotePath(token: string): string | undefined {
  if (!token.startsWith('"')) {
    return token;
  }
  const bytes: number[] = [];
  const body = token.slice(1);
  for (let index = 0; index < body.length; index++) {
    const character = body[index]!;
    if (character === '"') {
      return index === body.length - 1 ? new TextDecoder().decode(new Uint8Array(bytes)) : undefined;
    }
    if (character !== "\\") {
      bytes.push(...new TextEncoder().encode(character));
      continue;
    }
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(index + 1, index + 4))?.[0];
    const escape = escapes[body[index + 1] ?? ""];
    if (octal) {
      bytes.push(parseInt(octal, 8));
      index += 3;
    } else if (escape !== undefined) {
      bytes.push(escape);
      index++;
    } else {
      return undefined;
    }
  }
  return undefined;
}

/** The pairs of paths that a `diff --git` header can name: the two paths are told apart where the second one begins. */
function headerPaths(header: string): [string, string][] {
  const names = header.slice("diff --git ".length);
  return [...names.matchAll(/ (?="?b\/)/g)].flatMap(({ index }) => {
    const before = unquotePath(names.slice(0, index));
    const after = unquotePath(names.slice(index + 1));
    return before?.startsWith("a/") && after?.startsWith("b/")
      ? [[before.slice(2), after.slice(2)] as [string, string]]
      : [];
  });
}

/**
 * The rows of the hunks of a patch, by file in the order that `files` names them. A file owns the sections of the patch
 * that are headed with its paths: a change of its type is two of them.
 */
function patchFiles(report: Report): ReviewPlan["files"] {
  const sections = (report.patch ?? "")
    .trimEnd()
    .split(/^(?=diff --git )/m)
    .filter(Boolean);
  return (report.files ?? []).map((file) => {
    const own = sections.filter((section) =>
      headerPaths(section.split("\n", 1)[0]!).some(
        ([from, path]) => from === (file.from ?? file.path) && path === file.path,
      ),
    );
    const rows: ReviewPlan["files"][number]["rows"] = [];
    for (const section of own) {
      let before = 0;
      let after = 0;
      for (const line of section.split("\n")) {
        const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        if (range) {
          before = Number(range[1]);
          after = Number(range[2]);
        } else if ((before || after) && line.startsWith("+")) {
          rows.push({ kind: "added", old: null, next: after++, line: line.slice(1) });
        } else if ((before || after) && line.startsWith("-")) {
          rows.push({ kind: "removed", old: before++, next: null, line: line.slice(1) });
        } else if ((before || after) && line.startsWith(" ")) {
          rows.push({ kind: "context", old: before++, next: after++, line: line.slice(1) });
        }
      }
    }
    return {
      path: file.path,
      status: file.status,
      added: rows.filter(({ kind }) => kind === "added").length,
      removed: rows.filter(({ kind }) => kind === "removed").length,
      text: own.join("\n"),
      line: rows.find(({ kind }) => kind !== "context")?.next ?? 1,
      rows,
    };
  });
}

export function changesView(app: App, host: Host) {
  let panel: HTMLElement;
  let refresh: HTMLButtonElement;
  let message: HTMLElement;
  let items: HTMLElement;
  let count: HTMLElement;
  let input: HTMLTextAreaElement;
  let send: HTMLButtonElement;
  let decision: HTMLElement;
  let approveCards: HTMLButtonElement;
  let implement: HTMLButtonElement;
  let approval: HTMLElement;
  let guards: HTMLElement;
  let apply: HTMLButtonElement;
  let comparison = "";
  /** What the last report says of the graph: the review, and the marks of the cards by the declaration that each is. */
  let proposal:
    | { review: Omit<ReviewPlan, "items"> | null; marks: Record<string, ReviewPlan["items"][string]>; report: Report }
    | undefined;
  let fetching: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  /** The proposal that a revision is awaited for: the one that was shown when the change was sent. */
  let revising: { id: string | undefined } | undefined;
  /** What was told of the last Send or Apply, until another proposal than the one it was told at is shown. */
  let note: { text: string; id: string | undefined } | undefined;
  const write = <K extends keyof HTMLElementTagNameMap>(value: string, name: K) => {
    const node = document.createElement(name);
    node.textContent = value;
    return node;
  };

  /** A proposal is of one target: the Blueprint shows it only while it shows that target. */
  function present() {
    const shown = host.target();
    if (!proposal || !shown) {
      return;
    }
    const { selection } = proposal.report;
    const same =
      !!selection && selectionKey({ id: selection.applicationId, launch: selection.launch }) === selectionKey(shown);
    // The nodes that the cards add are drawn while the shown target is the one that the cards are of.
    host.cards(same && !panel.hidden ? proposal.report.architecture?.cards : undefined);
    // A declaration that is no card of the shown graph marks none, and stays in the list of the changes.
    const marked: ReviewPlan["items"] = {};
    for (const [identity, mark] of Object.entries(proposal.marks)) {
      const id = host.card(identity);
      if (id !== undefined) {
        marked[id] = mark;
      }
    }
    host.plan(same && proposal.review ? { ...proposal.review, items: marked } : null, proposal.report);
  }

  function stop() {
    clearInterval(timer);
    timer = undefined;
  }

  /** Look for a proposal, and for a revision of the one that is shown, until there is one while the panel is open. */
  function watch() {
    if (!panel.hidden && timer === undefined) {
      timer = setInterval(() => void load(), interval);
    }
  }

  /** The proposal that is awaited is shown: there is nothing more to look for. */
  function settle(report: Report) {
    if (report.status !== "none" && (!revising || report.id !== revising.id)) {
      revising = undefined;
      stop();
    }
  }

  async function load(force = false) {
    while (fetching && force) {
      await fetching;
    }
    const selected = host.target();
    if (fetching || panel.hidden || !selected) {
      return;
    }
    refresh.disabled = true;
    fetching = read(selected, force).finally(() => {
      fetching = undefined;
      refresh.disabled = false;
    });
    await fetching;
  }

  async function read(selected: NonNullable<ReturnType<Host["target"]>>, force: boolean) {
    try {
      const result = await app.callServerTool({ name: "blueprint_status", arguments: selectionArguments(selected) });
      const report = result.structuredContent as Report | undefined;
      if (result.isError || !report || typeof report.status !== "string") {
        throw new Error(text.unavailable);
      }
      const snapshot = JSON.stringify(report);
      if (force || snapshot !== comparison) {
        comparison = snapshot;
        render(report, selected.label);
      }
      settle(report);
    } catch (error) {
      stop();
      comparison = "";
      message.textContent = error instanceof Error ? error.message : text.unavailable;
      items.replaceChildren();
      approval.hidden = true;
      decision.hidden = true;
      proposal = undefined;
      host.cards(undefined);
      host.plan(null, undefined);
    }
  }

  /** A row of the review: a mark, what it is about, and where it is in the baseline and in the proposed patch. */
  function row(
    mark: string,
    status: "ok" | "change" | "new",
    title: string,
    detail: string,
    entry?: Entry,
    lines: string[] = [],
  ) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "change-row";
    const symbol = write(mark, "span");
    symbol.className = `review-mark review-${status}`;
    const body = document.createElement("div");
    body.append(write(title, "strong"));
    if (detail) {
      body.append(write(detail, "small"));
    }
    for (const line of lines) {
      body.append(write(line, "small"));
    }
    for (const place of [entry?.before, entry?.after]) {
      if (place) {
        body.append(
          write(text.location(place === entry?.before ? "before" : "after", place.path, place.line), "small"),
        );
      }
    }
    button.append(symbol, body);
    button.onclick = () => {
      if (entry?.before?.identity !== undefined && host.focus(entry.before.identity)) {
        return;
      }
      if (entry?.after) {
        host.diff(entry.after.path);
      } else if (entry?.before) {
        host.open(entry.before.uri);
        message.textContent = text.nodeUnavailable;
      }
    };
    return button;
  }

  /** Apply is open when the proposal is ready and each of its guard changes is approved. */
  function approved() {
    const boxes = [...guards.querySelectorAll<HTMLInputElement>("input")];
    const agreement = proposal?.report.conformance;
    apply.disabled =
      proposal?.report.status !== "ready" ||
      !!agreement?.missing.length ||
      !!agreement?.unexpected.length ||
      !boxes.every((box) => box.checked);
  }

  /** A guard change that is approved is one that the user checked: no box is checked at first. */
  function listGuards(report: Report) {
    approval.hidden = report.phase === "architecture" || !report.id;
    guards.replaceChildren(
      ...(report.guards ?? []).map((guard) => {
        const label = document.createElement("label");
        const box = document.createElement("input");
        box.type = "checkbox";
        box.value = guard.id;
        box.onchange = approved;
        label.append(box, ` ${text.approve(guard.id, guard.label)}`);
        return label;
      }),
    );
  }

  function render(report: Report, label: string) {
    const mark = { ok: "✓", change: "!", new: "+" } as const;
    const files = patchFiles(report);
    const marks: NonNullable<typeof proposal>["marks"] = {};
    const rows: HTMLElement[] = [];
    const changed = (entry: Entry, reason: string) => {
      if (entry.before?.identity !== undefined) {
        marks[entry.before.identity] = { status: "change", reason };
      }
    };
    for (const entry of report.conflicts ?? []) {
      rows.push(row(mark.change, "change", text.conflicts, entry.label, entry));
    }
    for (const pending of report.pending ?? []) {
      rows.push(row(mark.new, "new", text.pending, pending));
    }
    for (const entry of report.flows ?? []) {
      rows.push(row(mark.ok, "ok", text.flows, entry.label, entry));
    }
    for (const guard of report.guards ?? []) {
      changed(guard, `${guard.id} · ${guard.description}`);
      rows.push(row(mark.change, "change", `${guard.id} · ${guard.label}`, guard.description, guard));
    }
    for (const item of report.changes ?? []) {
      changed(item, item.details.join(", ") || item.status);
      rows.push(
        row(
          item.status === "added" ? mark.new : mark.change,
          item.status === "added" ? "new" : "change",
          `${item.label} (${item.kind})`,
          [item.status, ...item.details].join(" · "),
          item,
        ),
      );
    }
    for (const card of report.architecture?.cards ?? []) {
      // A node that a card adds has the identity that the Blueprint gives the node that it draws for the card.
      const identity = card.action === "add" ? proposedIdentity(card) : card.target?.identity;
      const added = card.action === "add";
      const links = card.links.map(({ relation, to }) => text.linkTo(relation, "card" in to ? to.card : to.name));
      const button = row(
        added ? mark.new : mark.change,
        added ? "new" : "change",
        text.card(text.actions[card.action] ?? card.action, card.kind, card.name),
        card.description,
        undefined,
        links,
      );
      if (identity !== undefined) {
        marks[identity] = { status: added ? "new" : "change", reason: card.description };
        button.onclick = () => {
          if (!host.focus(identity)) {
            message.textContent = text.nodeUnavailable;
          }
        };
      }
      rows.push(button);
    }
    for (const card of report.conformance?.cards ?? []) {
      const realised = card.status === "realised";
      rows.push(
        row(
          realised ? mark.ok : mark.change,
          realised ? "ok" : "change",
          text.card(text.actions[card.action] ?? card.action, card.kind, card.name),
          realised ? text.realised : "",
          undefined,
          card.missing.map(text.cardMissing),
        ),
      );
    }
    for (const unexpected of report.conformance?.unexpected ?? []) {
      rows.push(row(mark.change, "change", text.unexpected, unexpected));
    }
    for (const file of files) {
      const button = row(mark.new, "new", `${file.status} · ${file.path}`, `+${file.added} −${file.removed}`);
      button.onclick = () => host.diff(file.path);
      rows.push(button);
    }
    if (note && report.id !== note.id) {
      note = undefined;
    }
    message.textContent = note?.text ?? report.summary ?? text.idle;
    count.textContent = report.status.toUpperCase();
    items.replaceChildren(
      ...(report.status === "none" ? [] : [write(text.target(label), "h3")]),
      ...(report.architecture ? [write(text.cards, "p")] : []),
      ...rows,
    );
    // A patch has files to show whatever the status says of the graph.
    proposal = {
      review:
        report.status === "ready" || report.status === "conflict" || report.phase === "architecture" || files.length
          ? { files, version: report.id ?? "" }
          : null,
      marks,
      report,
    };
    decision.hidden = report.phase !== "architecture";
    approveCards.hidden = report.status !== "proposed";
    implement.hidden = report.status !== "approved";
    implement.disabled = !host.canPost();
    listGuards(report);
    approved();
    present();
  }

  /**
   * A message goes to the conversation of the host as the user's own, with the selection told to the host as context
   * when it takes any, and then the proposal that it asks for is awaited.
   */
  async function tell(write: (selected: Selected, selection: string) => string, sent: string) {
    const selected = host.target();
    if (!selected) {
      message.textContent = text.noTarget;
      return false;
    }
    send.disabled = true;
    implement.disabled = true;
    try {
      const selection = JSON.stringify(selectionArguments(selected));
      // The selection is told as the kinds of content that the host takes for context, and is not what the message needs.
      const taken = app.getHostCapabilities()?.updateModelContext;
      let unheard = "";
      if (taken?.text || taken?.structuredContent) {
        try {
          await app.updateModelContext({
            ...(taken.text
              ? { content: [{ type: "text" as const, text: text.context(selected.label, selection) }] }
              : {}),
            ...(taken.structuredContent ? { structuredContent: { selection: selectionArguments(selected) } } : {}),
          });
        } catch (error) {
          unheard = text.contextRejected(error instanceof Error ? error.message : String(error));
          message.textContent = unheard;
        }
      }
      if (!(await host.post(host.compose(write(selected, selection))))) {
        return false;
      }
      const said = unheard ? `${sent} ${unheard}` : sent;
      note = { text: said, id: proposal?.report.id };
      message.textContent = said;
      revising = { id: proposal?.report.id };
      watch();
      await load(true);
      return true;
    } catch (error) {
      message.textContent = error instanceof Error ? error.message : String(error);
      return false;
    } finally {
      send.disabled = !input.value.trim() || !host.canPost();
      implement.disabled = !host.canPost();
    }
  }

  /** The change that the user wrote is sent, to be proposed as the cards of an architecture. */
  async function submit() {
    const request = input.value.trim();
    if (request && (await tell((selected, selection) => text.message(request, selected.label, selection), text.sent))) {
      input.value = "";
    }
  }

  /** The architecture is approved, which lets its patch be proposed. */
  async function approveArchitecture() {
    const id = proposal?.report.architecture?.id;
    if (!id) {
      return;
    }
    approveCards.disabled = true;
    try {
      const result = await app.callServerTool({ name: "blueprint_approve_architecture", arguments: { id } });
      if (result.isError) {
        message.textContent = result.content.find((block) => block.type === "text")?.text ?? text.unavailable;
      } else {
        await load(true);
      }
    } catch (error) {
      message.textContent = error instanceof Error ? error.message : String(error);
    } finally {
      approveCards.disabled = false;
    }
  }

  /** What is approved is sent to be implemented: its patch is proposed with the ID of the architecture. */
  async function implementArchitecture() {
    const id = proposal?.report.architecture?.id;
    if (id) {
      await tell((selected, selection) => text.implementMessage(selected.label, selection, id), text.implementSent);
    }
  }

  /** The proposal goes into the checkout with the guard changes that were checked; the tool says what came of it. */
  async function commit() {
    const id = proposal?.report.id;
    if (!id) {
      return;
    }
    apply.disabled = true;
    try {
      const result = await app.callServerTool({
        name: "blueprint_apply",
        arguments: {
          id,
          approvedGuards: [...guards.querySelectorAll<HTMLInputElement>("input:checked")].map((box) => box.value),
        },
      });
      const said = result.content.find((block) => block.type === "text")?.text ?? "";
      if (result.isError) {
        message.textContent = said || text.unavailable;
        approved();
        return;
      }
      // The checkout changed: its graph is read again, and nothing of the review outlives it.
      note = { text: said, id: undefined };
      proposal = undefined;
      host.cards(undefined);
      host.plan(null, undefined);
      await host.refreshGraph();
      await load(true);
    } catch (error) {
      message.textContent = error instanceof Error ? error.message : String(error);
      approved();
    }
  }

  app.addEventListener("toolresult", () => void load(true));

  return {
    mount(root: HTMLElement) {
      panel = root;
      panel.innerHTML = `<h2>${text.title} <span id="review-count"></span></h2><button class="btn clear-change" id="changes-refresh" type="button"></button><label for="change-request"></label><textarea id="change-request"></textarea><button class="btn primary-change" id="change-send" type="button"></button><div id="review-message" class="change-note" aria-live="polite"></div><div id="review-items" class="change-list"></div><div id="review-architecture" class="decision" hidden><button class="btn primary-change" id="change-approve-cards" type="button"></button><button class="btn primary-change" id="change-implement" type="button"></button></div><div id="review-approval" class="decision" hidden><div class="count"></div><div id="review-guards"></div><button class="btn primary-change" id="change-apply" type="button"></button></div>`;
      refresh = panel.querySelector("#changes-refresh")!;
      message = panel.querySelector("#review-message")!;
      items = panel.querySelector("#review-items")!;
      count = panel.querySelector("#review-count")!;
      input = panel.querySelector("#change-request")!;
      send = panel.querySelector("#change-send")!;
      decision = panel.querySelector("#review-architecture")!;
      approveCards = panel.querySelector("#change-approve-cards")!;
      implement = panel.querySelector("#change-implement")!;
      approval = panel.querySelector("#review-approval")!;
      guards = panel.querySelector("#review-guards")!;
      apply = panel.querySelector("#change-apply")!;
      refresh.textContent = text.refresh;
      panel.querySelector("label")!.textContent = text.request;
      input.placeholder = text.placeholder;
      send.textContent = text.send;
      send.disabled = true;
      approval.querySelector(".count")!.textContent = text.approval;
      apply.textContent = text.apply;
      apply.disabled = true;
      message.textContent = text.idle;
      input.oninput = () => {
        send.disabled = !input.value.trim() || !host.canPost();
      };
      approveCards.textContent = text.approveArchitecture;
      implement.textContent = text.implement;
      send.onclick = () => void submit();
      approveCards.onclick = () => void approveArchitecture();
      implement.onclick = () => void implementArchitecture();
      apply.onclick = () => void commit();
      refresh.onclick = () => void load(true);
    },
    /** The review was opened or closed: the proposal is read while it is open, and awaited until there is one. */
    open(on: boolean) {
      stop();
      revising = undefined;
      if (on) {
        watch();
        void load(true);
      } else {
        host.cards(undefined);
      }
    },
    targetChanged() {
      if (!panel) {
        return;
      }
      present();
      if (!panel.hidden) {
        revising = undefined;
        watch();
        void load(true);
      }
    },
  };
}
