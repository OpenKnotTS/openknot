import { productName } from "../product.ts";

export const en = {
  studio: {
    targetKind: { app: "App", flow: "Flow", behavior: "Behavior" },
    previousGraph: " — showing the last successful graph.",
  },
  changes: {
    title: "Change review",
    refresh: "Refresh preview",
    idle: "No change is proposed.",
    unavailable: "The change review is not available from this server.",
    target: (label: string) => `Target: ${label}`,
    conflicts: "Confirmed conflicts",
    pending: "Pending checks",
    flows: "Affected flows",
    nodeUnavailable: "The baseline node is unavailable in the current graph.",
    location: (side: "before" | "after", path: string, line: number) =>
      `${side === "before" ? "Baseline" : "Proposed"} ${path}:${line}`,
    request: "Change for the shown target",
    placeholder: "Write the change that you want.",
    send: "Send",
    sent: "The change was sent. The proposal appears here once it is made.",
    noTarget: "The target is not shown yet.",
    /** What goes with the user's change: the shown target, and the tool of this server that takes the cards of its architecture. */
    message: (note: string, label: string, selection: string) =>
      `${note}\n\nTarget: ${label}\nPropose the architecture of this change with the \`blueprint_propose_architecture\` tool, selection ${selection}: a card for each node to add, modify or remove, with its kind, its name in code, what it does and its links. Write no code yet.`,
    /** What goes with the approval of an architecture: the tool of this server that takes its patch. */
    implementMessage: (label: string, selection: string, architecture: string) =>
      `The architecture is approved.\n\nTarget: ${label}\nPropose its patch with the \`blueprint_propose\` tool, selection ${selection}, architecture ${architecture}.`,
    implementSent: "The request to implement was sent. The patch appears here once it is proposed.",
    cards: "Proposed cards",
    card: (action: string, kind: string, name: string) => `${action} · ${kind} ${name}`,
    actions: { add: "Add", modify: "Modify", remove: "Remove" } as Record<string, string>,
    linkTo: (relation: string, to: string) => `${relation} → ${to}`,
    approveArchitecture: "Approve architecture",
    implement: "Implement",
    realised: "Realised",
    cardMissing: (part: string) => `Missing: ${part}`,
    unexpected: "Unexpected change",
    context: (label: string, selection: string) =>
      `The user is changing the target ${label}. Its selection for the Studio tools is ${selection}.`,
    contextRejected: (reason: string) => `The host did not take the selection as context: ${reason}`,
    approval: "Approve each guard change",
    approve: (id: string, label: string) => `${id} · ${label}`,
    apply: "Apply",
  },
  /** What the Blueprint writes of the graph, its cards and its source preview. */
  engine: {
    layer: {
      of: (kind: string) => `${kind.toUpperCase()} LAYER`,
      flow: "FLOW LAYER",
      behavior: "BEHAVIOR LAYER",
      flowDetails: "FLOW DETAILS",
      unitDetails: "UNIT DETAILS",
    },
    /** The one card that stands for the cards of a kind that would not be readable in the view. */
    group: {
      name: (plural: string, count: number) => `${plural} (${count})`,
      summary: (plural: string, count: number) =>
        `${count} ${plural.toLowerCase()} are too many to read in the view. Open the group to scroll through them.`,
      members: (count: number) => `${count} members · Click to open`,
      panel: (name: string) => `Members of ${name}`,
      close: "Close group",
    },
    connectedUnitsLabel: "CONNECTED UNITS",
    connectedUnits: (count: number) => `${count} connected ${count === 1 ? "unit" : "units"}`,
    changeReview: "CHANGE REVIEW",
    overview: "Architecture overview",
    errorsTitle: "Known typed errors; select to inspect",
    mayReturn: "May return",
    openImplementation: "Open implementation (Alt+Enter)",
    openReference: "Open component · reference",
    clickToExplore: " · Click to explore",
    leaf: "Leaf unit",
    publishes: "Publishes",
    publishedTitle: "Published through its publishers · Open in Flow",
    cardLabel: (name: string, type: string, summary: string) => `${name} — ${type}. ${summary}`,
    contains: "contains",
    guards: "GUARDS",
    pipeline: "EXPOSURE PIPELINE",
    onPass: "on pass",
    implements: "implements",
    implementationFrame: "  /  IMPLEMENTATION",
    portBinding: "PORT BINDING",
    components: "Components",
    searchPlaceholder: "Search components...",
    searchLabel: "Search all components",
    clearSearch: "Clear search",
    componentCount: (count: number, more: boolean) =>
      `${count} ${count === 1 ? "component" : "components"}${more ? " · first 40" : ""}`,
    noMatches: "No matching components",
    view: {
      title: "View",
      text: "App → Flow → Behavior. Sub-cards sit behind their own parent. The matching Unit of Work stays in the Flow layer and fades out at the Behavior layer.",
    },
    proposedChanges: "Proposed changes",
    noSourceChanges: "No source changes",
    hideDiff: "Hide diff",
    showUnchanged: "Show unchanged code",
    showDiff: "Show diff",
    hideCode: "Hide code",
    showCode: "Show code",
    proposedState: "PROPOSED",
    declarationState: "DECLARATION",
    proposedTitle: "The proposed patch of the dry run; no files have been edited",
    declarationTitle: "The declaration as it is in the workspace",
    analyzeRequest:
      "Analyze this unit in the context of the application. Identify its responsibilities, dependencies, potential issues, and any relevant architecture or execution concerns.",
    explainRequest:
      "Explain what this unit does, how its execution works, and how it relates to the surrounding architecture.",
    reviewReason: (status: "ok" | "change" | "new", reason: string) =>
      `${{ ok: "✓", change: "!", new: "+" }[status]} ${reason}`,
    reviewState: { ok: "✓ OK · unchanged", change: "! Change needed", new: "+ Proposed unit" },
  },
  blueprint: {
    /** What a card says that it is, by the kind of its node. The Blueprint recognizes the exposures and handlers by it. */
    kinds: {
      expose: "Exposure",
      listener: "Listener",
      scheduler: "Scheduler",
      topic: "Topic",
      broadcast: "Broadcast",
      command: "Command",
      query: "Query",
      guard: "Guard",
      hook: "Hook",
      publisher: "Publisher",
      reader: "Reader",
      writer: "Writer",
      "unit-of-work": "Unit of Work",
      operation: "Operation",
      model: "Model",
      error: "Error",
      event: "Event",
      group: "Group",
      plug: "Plug",
      resource: "Resource",
      unit: "Unit",
      config: "Config",
      capability: "Capability",
    } as Record<string, string>,
    binding: "Binding",
    bindingDetail: (kind: string) => `${kind} port`,
    binds: (plug: string, port: string) => `${plug} binds ${port}`,
    /** The labels that name the columns and the bays of the overview. */
    columns: {
      inputPorts: "INPUT PORTS",
      units: "UNITS",
      unitOfWork: "UNIT OF WORK",
      listeners: "LISTENERS",
      inputPlugs: "INPUT PLUGS",
      outputPlugs: "OUTPUT PLUGS",
    },
    /** The groups of the navigator. */
    groups: {
      exposures: "Exposures",
      realtime: "Realtime",
      listeners: "Listeners",
      schedulers: "Schedulers",
      unitOfWork: "Unit of Work",
      plugs: "Plugs",
      other: "Other",
    },
    /** What a group of cards of a kind is called, by the kind of node. */
    plural: {
      expose: "Exposures",
      listener: "Listeners",
      scheduler: "Schedulers",
      topic: "Topics",
      broadcast: "Broadcasts",
      command: "Commands",
      query: "Queries",
      guard: "Guards",
      hook: "Hooks",
      publisher: "Publishers",
      reader: "Readers",
      writer: "Writers",
      "unit-of-work": "Units of Work",
      operation: "Operations",
      model: "Models",
      error: "Errors",
      event: "Events",
      plug: "Plugs",
      resource: "Resources",
      unit: "Units",
      config: "Configs",
      capability: "Capabilities",
      group: "Groups",
    } as Record<string, string>,
    /** The categories of the graph: what each is called, what labels its roots, and what it shows. */
    categories: {
      container: {
        title: "Container",
        label: "CONTAINER",
        description: "Inspect the application definition, its modules and inputs.",
      },
      application: {
        title: "Application",
        label: "APPLICATION",
        description: "Explore units, ports, plugs and wiring.",
      },
      flow: {
        title: "Flow",
        label: "FLOW",
        description: "Explore exposures, commands, queries, listeners, schedulers, publishers and guards.",
      },
      behavior: {
        title: "Behavior",
        label: "BEHAVIOR",
        description: "Inspect models, operations, events and errors.",
      },
      infrastructure: {
        title: "Infrastructure",
        label: "INFRASTRUCTURE",
        description: "Inspect plugs, resources, configuration and hooks.",
      },
    },
    /** The picker of the kinds of a category. */
    picker: {
      category: "Category",
      categoryTitle: "Switch the category of the graph",
      label: "Kind",
      title: "Show one kind of the category",
      all: "All",
    },
    /** What a category is called when one kind of it is shown. */
    kindLayer: (category: string, kind: string) => `${category} · ${kind}`,
    /** The operations that no model is declared for. */
    noModel: "No model",
    noModelDetail: "Operations that use no model",
    noOperation: "No operation",
    noOperationDetail: "Errors that no operation raises",
    /** The sections of a card, which every card has the same way: a title, and the rows under it. */
    sections: {
      publishes: "Publishes",
      raises: "Raises",
      model: "Model",
      expected: "Expected",
      unexpected: "Unexpected",
      unclassified: "Unclassified",
    },
    /** What links a card to the one below it in a category. */
    relations: { operation: "operation", publishes: "publishes", raises: "raises" },
    emptyLayer: (description: string) => `${description} This target has none.`,
    openFailed: "The host could not open this source location.",
    openFailedBecause: (reason: string) => `The link did not open: ${reason}`,
  },
  /** What the user attaches to the next message, through the menu of a card or of a piece of code. */
  attachments: {
    comment: "Comment",
    explain: "Explain",
    analyze: "Analyze",
    unavailable: "The host does not take context from the page.",
    menuCard: "Card actions",
    menuCode: "Code actions",
    commentLabel: "Comment",
    commentPlaceholder: "Write a comment",
    add: "Add",
    badge: (count: number) => `${count} ${count === 1 ? "attachment" : "attachments"}`,
    listLabel: "Pending attachments",
    remove: (summary: string) => `Remove ${summary}`,
    clear: "Clear all",
    header: (count: number) => `Attachments pending in Studio (${count}), for the next message:`,
    card: (type: string, name: string, place?: string) => `${type} ${name}${place ? ` (${place})` : ""}`,
    code: (path: string, line: number, endLine: number) =>
      `code in ${path}:${line === endLine ? line : `${line}-${endLine}`}`,
    commentOn: (subject: string, comment: string) => `Comment on ${subject}: ${comment}`,
    entry: (action: string, subject: string) => `${action} · ${subject}`,
    asked: (action: string, subject: string, request: string) => `${action} ${subject}\n${request}`,
    snippet: (code: string) => `\`\`\`\n${code}\n\`\`\``,
    explainCode: "Explain what this code does and how it relates to the surrounding architecture.",
    notTold: (reason: string) => `The host did not take the attachments as context: ${reason}`,
  },
  graph: {
    reference: "reference",
    decoration: "decoration",
    adapter: "adapter",
    implementedBy: "implemented by",
    usedBy: (relation: string) => `used by · ${relation}`,
  },
  sendStatus: {
    continueInChat: "Continue in the chat",
  },
  message: {
    /** The card of a message, for a host that takes no link to it. */
    card: (name: string, uri: string) => `Card: ${name} (${uri})`,
  },
  settings: {
    graphLight: "Graph light theme",
    graphDark: "Graph dark theme",
    codeLight: "Code light theme",
    codeDark: "Code dark theme",
    syncWithHost: "Sync with host",
    mode: "Mode",
  },
  problems: {
    settingsNotRead: (reason: string) => `The settings could not be read: ${reason}`,
    settingsNotSaved: (reason: string) => `The settings are not saved: ${reason}`,
    messageTooLong: (limit: number) => `The message is over ${limit} characters.`,
    messageUnsupported: "The host does not take this message.",
    noServerTools:
      "The host does not call the tools of the server for the page, so the page cannot read the graph again.",
    displayModeNotChanged: (reason: string) => `The host did not change the display mode: ${reason}`,
    messageDeclined: "The chat did not accept the message.",
    messageNotSent: (reason: string) => `The message could not be sent: ${reason}`,
    noCard: "The graph tool returned no card.",
    noApplications: "No OpenKnot applications found.",
    notConnected: (reason: string) => `${productName} could not connect to the chat: ${reason}`,
  },
  /** What the static analysis could not settle. */
  analysis: {
    runtimeBinding: (at: string, source: string) => `Runtime binding cannot be resolved statically: ${at} (${source})`,
    controlFlow: "Runtime control flow cannot be resolved statically.",
    wrapperControlFlow: "Runtime wrapper control flow cannot be resolved statically.",
    wrapperRecursion: "Runtime wrapper recursion cannot be resolved statically.",
  },
  dryRun: {
    noCheckout: "A dry run needs a Git checkout, and this directory is not in one.",
    notRoot: "A dry run needs the root of a Git checkout, and this directory is not the root of one.",
    noCommit: "A dry run needs a checkout with a commit, and this one has none.",
    changesNothing: "The patch changes nothing.",
    addsIgnored: (path: string) =>
      `The patch adds a file that Git ignores: ${path} (the checkout does not track it, and Git ignores it, so the user's Git would not see a change of it)`,
    outsideCheckout: (path: string) =>
      `The patch changes a file that the checkout does not have on disk, since its index skips it (a sparse checkout, or skip-worktree): ${path}`,
    changesMode: (path: string) =>
      `The patch changes the executable bit of a file (it makes it executable, or takes that away), and the checkout does not track modes (core.fileMode is false), so its Git would not record it: ${path}`,
    unresolved: (path: string) => `The checkout has unresolved conflicts, which a dry run does not work on: ${path}`,
    changesSubmodule: (path: string) => `The patch changes a submodule, which a dry run does not apply: ${path}`,
    leavesMarkers: (path: string) => `The patch leaves conflict markers in ${path}.`,
    unknownProposal: "No such proposal: it was replaced by another one, or applied.",
    hasConflicts: "This proposal has conflicts, and cannot be applied.",
    approveGuards: (guards: string[]) =>
      `Approve each guard change of the proposal, and only those: ${guards.length ? guards.join(", ") : "there are none"}.`,
    baseChanged: "The base changed since the dry run: the checkout is not as it was. Dry-run the proposal again.",
    treeDiffers:
      "The working tree is not what the dry run made after the patch was applied. Review the working tree: the patch was applied to it.",
    applied: (count: number) => `Applied the proposal to the working tree: ${count} files.`,
    proposed: (files: number, guards: number, conflicts: number) =>
      `Dry run: ${files} files changed, ${guards} guard changes to approve, ${conflicts} conflicts.`,
    none: "No proposal.",
    unknownArchitecture: "No such architecture: it was replaced by another one, or it is of another target.",
    lockUnsupported: (platform: string) =>
      `A checkout is not worked on from ${platform}: the system has no lock there that is released when a process ends, and a lock that is not could be held by two processes. Linux and Windows are supported.`,
    architectureStale:
      "The architecture no longer means what it meant when it was proposed: the nodes that its cards name are not those of the graph now. Propose it again.",
    architectureChanged:
      "The architecture of this proposal is no longer the approved one of its target. Propose its patch again.",
    architectureNotApproved: "The architecture of this target is not approved. Approve it before proposing its patch.",
    notConforming: (missing: string[], unexpected: string[]) =>
      `The patch does not conform to the approved architecture. Missing: ${missing.length ? missing.join("; ") : "none"}. Unexpected: ${unexpected.length ? unexpected.join("; ") : "none"}.`,
    architectureProposed: (cards: number) => `Architecture proposed: ${cards} cards. Approve it to implement it.`,
    architectureApproved: "Architecture approved. Propose its patch with the architecture ID.",
  },
  /** What the comparison of the graphs of two snapshots says. */
  diff: {
    multipleBindings: (port: string, plugs: string[]) => `Multiple selected plugs bind ${port}: ${plugs.join(", ")}`,
    attachmentChanged: "Guard attachment changed",
    definitionChanged: "Guard definition changed",
    noBaselineTarget: "The selected target does not exist in the captured baseline",
    unverified: "Runtime behavior, data-dependent behavior, and project tests still need verification.",
    noProposedTarget: "The selected target could not be resolved in the proposed snapshot.",
  },
  architecture: {
    needsReference: "Name the node by its identity, or by its kind and name.",
    unknownNode: "No such node in the graph of the target.",
    ambiguousNode: (count: number) => `${count} nodes in the graph of the target match: name it by its identity.`,
    referenceDiffers: "The kind or the name is not that of the node that the identity names.",
    unknownKind: (kind: string, allowed: string[]) => `Unknown kind ${kind}. Kinds: ${allowed.join(", ")}.`,
    unknownRelation: (relation: string, allowed: string[]) =>
      `Unknown relation ${relation}. Relations that this graph links by: ${allowed.join(", ")}.`,
    badName: "A name is the name of a declaration in code.",
    duplicate: (name: string) => `Another card is named ${name}.`,
    noTargetToAdd: "A card that adds a node has no target.",
    exists: (kind: string, name: string) => `The graph already has ${kind} ${name}.`,
    referenced: (name: string) =>
      `Code that is of no card refers to the name ${name} (a global, an import or another declaration), which a node added with it would take. Name the node otherwise.`,
    needsTarget: (action: string) => `A card that ${action}s a node has the existing node as its target.`,
    kindDiffers: (kind: string) => `The target is of kind ${kind}.`,
    nameDiffers: (name: string) => `The target is named ${name}.`,
    noLinksToRemove: "A card that removes a node has no links.",
    unknownCard: (name: string) => `No other card is named ${name}.`,
    removedCard: (name: string) => `The card ${name} removes its node.`,
    invalid: (errors: { field: string; message: string }[]) =>
      `The architecture is invalid, and nothing was stored:\n${errors.map(({ field, message }) => `${field}: ${message}`).join("\n")}`,
    missingNode: "the node",
    missingLink: (relation: string, to: string) => `${relation} ${to}`,
    missing: (action: string, kind: string, name: string, part: string) => `${action} ${kind} ${name}: ${part}`,
    unexpected: (status: string, kind: string, name: string, path?: string) =>
      `${status} ${kind} ${name}${path === undefined ? "" : ` (${path})`}`,
    unexpectedLines: (path: string, from: number, to: number, removed: boolean) =>
      `${path}:${from === to ? from : `${from}-${to}`}${removed ? " (removed)" : ""}`,
    unexpectedFile: (path: string) => `${path} (a change that is no line: its mode or its name)`,
    ambiguousNodes: (count: number) => `${count} added nodes have this kind and name`,
    missingRemoval: "the removal of the node",
    removedInstead: "the node is removed",
    missingChange: "a change of the node",
    noIdentity: "This node has no identity in the graph, and cards cannot name it.",
    noAppToAdd: "An App is not a node that a patch adds.",
    targetedTwice: "Another card has this node as its target.",
    notBetween: (relation: string, from: string, to: string) =>
      `The graph does not link a ${from} to a ${to} by ${relation}.`,
    removedNode: "A card removes this node.",
    patchSections: "The patch has other sections than its files.",
  },
  server: {
    graphTitle: productName,
    graphDescription: `Open ${productName}: show the architecture of this repository's OpenKnot application.`,
    proposeTitle: "Dry-run a patch",
    proposeDescription:
      "Dry-runs a unified diff on an isolated snapshot of the workspace, for the approved architecture whose ID is given, and reports graph and file changes and whether they agree with the cards of the architecture.",
    statusTitle: "Dry-run status",
    statusDescription:
      "Reports what is proposed for a target: the cards of its architecture, or the patch that was last dry-run, or that there is none.",
    applyTitle: "Apply a proposal",
    applyDescription:
      "Applies a dry-run proposal to the working tree, when its architecture is approved and the patch conforms to it, each guard change that it reports is approved and the workspace is as it was when the proposal was dry-run. The user approves in the page: the page calls it.",
    architectureTitle: "Propose an architecture",
    architectureDescription:
      "Proposes the cards of a change: the nodes to add, modify or remove in the graph of a target, with what each is for and how they link. Nothing is written. The user approves it before its patch is proposed.",
    approveTitle: "Approve an architecture",
    approveDescription:
      "Approves the architecture that was proposed for a target, so that its patch can be proposed. The user approves in the page: the page calls it.",
    settingsGetTitle: "Read the settings",
    settingsGetDescription:
      "Reads the settings of the user of the page, which are kept in a file of the configuration of the user.",
    settingsSetTitle: "Change the settings",
    settingsSetDescription:
      "Changes the rows of the settings that are given, and keeps them in the file of the configuration of the user. The user changes them in the page: the page calls it.",
    applicationComposition: "Application composition",
    unknownApplication: "Unknown application",
    selectApplication: "Select an application to inspect it.",
    noBuild: (buildCommand: string) =>
      `${productName} has no UI build. Run \`${buildCommand}\` and start the server again.`,
  },
};

/** The tokens every language must have. */
export type Texts = typeof en;
