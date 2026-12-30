import { productName } from "../product.ts";

const requirement = (name: string) => name === "requirements" || name === "requires";

/** What each layer of a plan is called, in the order that they are built. */
const layerNames: Record<string, string> = {
  behavior: "Behavior",
  flow: "Flow",
  plugs: "Plugs",
  container: "Composition",
};

/** Where a plan stands, on one line, as the chat tells it. */
function toldLayers(layers: readonly { layer: string; state: string; missing: readonly string[] }[]) {
  const open = layers.find(({ state }) => state === "open");
  return layers
    .map(({ layer, state, missing }) => {
      const name = layerNames[layer] ?? layer;
      return state === "done"
        ? `${name} ✓`
        : state === "none"
          ? `${name} —`
          : state === "waiting" && open
            ? `${name}: waits for ${layerNames[open.layer] ?? open.layer}`
            : `${name}: ${missing.join("; ")}`;
    })
    .join(" · ");
}

const placeholder = "Not implemented: ";

/** What every tool that reads a folder says of it. */
const theFolder =
  "`directory` is the absolute path of the folder that this chat works in: the root of the project, or of its worktree.";

export const en = {
  studio: {
    containersLabel: "Containers",
    containerAmbiguous: " (ambiguous)",
    targetKind: { app: "App", flow: "Flow", behavior: "Behavior" },
    /** What a container is called: what it starts, the declaration that holds its launch, and its rank among its twins. */
    containerName: (start: string, anchor: string, rank: number) =>
      `${start} · ${anchor}${rank > 1 ? ` #${rank}` : ""}`,
    /** What the page says until a chat has used Studio, which is what tells it where the chat works. */
    noProject: "Ask your chat for the graph, and its project opens here.",
    previousGraph: " — showing the last successful graph.",
    /** What the page says while the server reads the workspace, with how long it has taken: Plan is open, and cannot send meanwhile. */
    readingWorkspace: "Reading the workspace…",
    /** What the page says meanwhile when it shows the graph that was read last. */
    updating: "Updating the graph…",
    /** What Refresh does: it reads the workspace again, and while a read goes on it stops it and reads from the start. */
    readAgain: "Refresh workspace",
    restartRead: "Restart refresh",
    findingContainers: "Finding containers…",
    analysingTarget: (name: string) => `Analysing «${name}»…`,
    openingContainer: (name: string) => `Opening container «${name}»…`,
    drawing: "Drawing…",
    notReady: "The graph isn’t ready yet.",
  },
  /** The panel of the plan of the chat. */
  planPanel: {
    title: "Plan",
    empty: "This chat has not planned anything yet. What it plans is shown here and on the graph.",
    close: "Close the plan",
    /** The name of the resize handle of the panel, which sits at its right edge. */
    resizeLabel: "Resize plan panel",
    renames: (from: string, to: string) => `${from} → ${to}`,
    /** The button that tells again the flow that the chat showed. */
    flow: (title: string) => `▶ ${title}`,
    groups: {
      new: (count: number) => `New ${count}`,
      modify: (count: number) => `Modified ${count}`,
      rename: (count: number) => `Renamed ${count}`,
      remove: (count: number) => `Removed ${count}`,
    },
    layerStates: { none: "", done: "Ready", open: "Open", waiting: "Waiting" },
    done: "✓ Completed: the changes are in the code, as agreed.",
    implementing: (through: string) => `Implementing, through ${through}.`,
    agreedThrough: (through: string, pending: readonly string[]) =>
      `As agreed through ${through}.${pending.length ? ` Still to do: ${pending.join(", ")}.` : ""}`,
    /** The steps of the implementation: the one that it is in has the count of its knots beside its name. */
    implementation: "Implementation",
    steps: { wire: "Wire", code: "Code", test: "Test", review: "Review" },
    wired: "Every knot is wired. The comparison with the plan is next.",
    /** The knots that are being written, and how many when more than one is at the same time. */
    writing: (names: readonly string[]) =>
      `Writing ${names.length > 1 ? `${names.length} in parallel: ` : ""}${names.join(", ")}`,
    /** What a knot says of itself while the plan is implemented. */
    making: { waiting: "○ Waiting", writing: "● Writing…", made: "✓ Made" },
    different: (step: "wire" | "end") =>
      step === "wire" ? "The wiring is not as agreed yet." : "The code is not as agreed yet.",
    differences: {
      missing: "Missing",
      unexpected: "Not in the plan",
      conflicts: "Conflicts",
      guards: "Guards that changed",
      outside: "Changed outside the knots",
      tests: "Tests",
    },
  },
  plan: {
    /** What a body that is not written yet throws, before the name of its knot: it tells the knots that are left. */
    placeholder,
    /** The graph as the chat reads it. */
    graph: ({
      planId,
      layers,
      open = [],
      selection,
      digest,
      started,
      problems,
      lines,
      rules,
    }: {
      planId?: string;
      layers?: readonly { layer: string; state: string; missing: readonly string[] }[];
      /** The plans of the folder that a chat without one may go on with. */
      open?: readonly { id: string; title: string; updated: string }[];
      selection: { applicationId: string; container?: string | undefined };
      digest: string;
      started: boolean;
      problems: readonly string[];
      lines: readonly string[];
      rules: readonly { relation: string; from: readonly string[]; to: readonly string[] }[];
    }) =>
      [
        `applicationId: ${selection.applicationId}${selection.container === undefined ? "" : `\ncontainer: ${selection.container}`}`,
        `graph: ${digest}`,
        ...(planId === undefined ? [] : [`planId: ${planId}`]),
        ...(layers ? [toldLayers(layers)] : []),
        ...(open.length
          ? [
              `\nPlans that are not done. To go on with one, call graph with its planId, and pass that from now on:\n${open.map(({ id, title, updated }) => `- ${id} (${title}, ${updated})`).join("\n")}`,
            ]
          : []),
        ...(started ? ["The plan is being implemented: this is the graph as it was before, with the plan in it."] : []),
        ...(problems.length ? [`\nNot read from the source:\n${problems.map((one) => `- ${one}`).join("\n")}`] : []),
        `\nGraph:\n${lines.join("\n")}`,
        ...(rules.length
          ? [
              `\nAllowed links (relation: from -> to):\n${rules.map(({ relation, from, to }) => `${relation}: ${from.join(",")} -> ${to.join(",")}`).join("\n")}`,
            ]
          : []),
      ].join("\n"),
    /** A finding is told by the knot that it is of, and its reason. */
    finding: (knot: string, reason: string) => `${knot} · ${reason}`,
    refused: "Nothing was changed. Correct the findings and submit the same decisions again.",
    graphChanged:
      "The graph is not the one that these decisions are of: the code or the selection changed. Read it again with blueprint_read.",
    unknownTarget: (relation: string, to: string) =>
      `The link ${relation} → ${to} goes to no knot: no node of the graph has this reference, and the plan has no new knot with this name.`,
    unknownIdentity: (id: string) => `No knot is called ${id}.`,
    severalNodes: (name: string) => `Several knots are called ${name}. Name the one that is meant by its reference.`,
    unknownPart: (kind: string, part: string, parts: readonly string[]) =>
      `A ${kind} has no ${part} in its contract. ${parts.length ? `It has ${parts.join(", ")}.` : "It has none."}`,
    /** What a link goes to when the graph no longer has it, and no knot of the plan names it. */
    unknownNode: "a node that is not in the graph",
    stale:
      "The graph no longer has the node of this knot. Remove the knot by its name, or give it again as a new knot or against the node that it means.",
    staleDeclaration: (identity: string) =>
      `The internal declaration is gone. To remove its stale knot, give {"status":"remove","identities":[${JSON.stringify(identity)}],"does":"What changes and why."}.`,
    renameOfNode:
      'Only a node of the graph is renamed. To rename a knot that the plan adds, remove it and give it again as a "new" knot by its new name.',
    emptyDescription: "Give a precise, non-empty description of this change.",
    /** What Studio adds to the description of a knot that loses a link, since the plan removes what it went to. */
    lostLink: (relation: string, to: string, why: string) => `- ${relation} → ${to}:\n${why}`,
    nothingToDrop: (relation: string, to: string) =>
      `No knot of the entry has the link ${relation} → ${to}, so there is nothing to drop.`,
    emptyComposition:
      "A composition must have at least one member. Remove it when its last member is removed, and change every declaration that uses it.",
    stillUsed: (name: string, relation: string) => `${name} still uses this knot through ${relation}.`,
    eventOwner: "An event change needs a corresponding operation or listener change.",
    /** What came of the comparison of the code with the plan: how it stands, and then each difference. */
    compared: ({
      agreed,
      done,
      step,
      pending,
      missing,
      unexpected,
      conflicts,
      outside,
      guards,
    }: {
      agreed: boolean;
      done: boolean;
      step: string;
      pending: readonly string[];
      missing: readonly string[];
      unexpected: readonly string[];
      conflicts: readonly string[];
      outside: readonly string[];
      guards: readonly string[];
    }) =>
      [
        !agreed
          ? "The code is not as the plan says yet. Correct each difference and compare again; where the plan is what is wrong, say so to the user."
          : done
            ? "The graph and the contracts are as agreed. The plan is done."
            : step === "wire"
              ? "The wiring and the contracts are as agreed. Write the bodies and their tests."
              : `What was started is as agreed. The plan is not finished: ${pending.map((layer) => layerNames[layer] ?? layer).join(", ")} is still to do.`,
        ...[
          { title: "Missing", entries: missing },
          { title: "Not in the plan", entries: unexpected },
          { title: "Conflicts", entries: conflicts },
          { title: "Changed outside the knots", entries: outside },
          { title: "Guards that changed", entries: guards },
        ].flatMap(({ title, entries }) =>
          entries.length ? [`\n${title}:\n${entries.map((one) => `- ${one}`).join("\n")}`] : [],
        ),
      ].join("\n"),
    analysisFailed: (reason: string) => `Reading the workspace failed: ${reason}`,
    /** How the process that reads the workspace ended without an answer. */
    analysisEnded: (code: number | null, signal: string | null) =>
      signal === null ? `it exited with code ${code}` : `it was ended by ${signal}`,
    /** What the request that a read of the workspace worked on fails with when the user had the workspace read from the start. */
    analysisRestarted: "Workspace refresh restarted.",
    cancelled: "Cancelled.",
    /** What a graph that was read says when nothing can be planned from it: the problem is one of `graphProblems`. */
    graphUnusable: (problem: string) => `Cannot plan changes for this graph: ${problem}`,
    graphProblems: {
      noNodes: "it has no list of nodes.",
      empty: "the graph is empty.",
      notNode: "a node of it has no number, kind, names or links.",
      repeated: (id: number) => `two nodes have the number ${id}.`,
    },
  },
  /** What the Blueprint writes of the graph, its knots and its source preview. */
  engine: {
    leafInfo: "No connected knots.",
    sourceKnotLabel: "Source of the selected knot",
    /** The pages of the knots of a frame that has more than a page of them. */
    pager: {
      label: (group: string) => `${group} · Pages`,
      previous: "Previous page",
      next: "Next page",
      page: (index: number, count: number) => `${index} / ${count}`,
    },
    connectedUnitsLabel: "Connected knots",
    connectedUnits: (count: number) => `${count} connected ${count === 1 ? "knot" : "knots"}`,
    mayReturn: "May return",
    openImplementation: "Open implementation (Alt+Enter)",
    knotLabel: (name: string, type: string, output?: string) =>
      `${name} — ${type}${output ? ` · Returns ${output}` : ""}`,
    contains: "contains",
    /** What labels the frame of the knots of a kind: the kind, and how many knots it holds. */
    frameLabel: (plural: string, count: number) => `${plural.toUpperCase()} ${count}`,
    /** What a knot that has decorations says of it: the open knot lists them. */
    decorated: "decorated",
    /** What a knot that several guards wrap says of them, and what it is called with their names. */
    guards: (count: number) => `${count} guards`,
    guardedBy: (guards: string[]) => `Guarded by ${guards.join(", ")}`,
    pipeline: "EXPOSURE PIPELINE",
    stages: (count: number) => `${String(count).padStart(2, "0")} STAGES`,
    implements: "implements",
    implementationFrame: "  /  IMPLEMENTATION",
    portBinding: "PORT BINDING",
    searchPlaceholder: "Search knots…",
    searchLabel: "Search all knots",
    clearSearch: "Clear search",
    knotCount: (count: number) => `${count} ${count === 1 ? "knot" : "knots"}`,
    noMatches: "No matching knots",
    moreMatches: "Show more results",
    hideCode: "Hide code",
    showCode: "Show code",
    reviewReason: (status: "change" | "rename" | "new" | "remove" | "done", reason: string) =>
      `${{ change: "!", rename: "→", new: "+", remove: "−", done: "✓" }[status]} ${reason}`,
    reviewState: { change: "! Modified", rename: "→ Renamed", new: "+ New", remove: "− Removed" },
    /** The same once the plan is done, and its changes are in the code. */
    reviewDone: { change: "✓ Modified", rename: "✓ Renamed", new: "✓ Added", remove: "✓ Removed" },
    /** What a composition says when the plan changes knots that it holds, and not the composition itself. */
    reviewInside: "! Modified inside",
    reviewInsideDone: "✓ Modified inside",
    reviewInsideReason: (names: string[]) => `Changes inside: ${names.join(", ")}`,
    reviewFilter: { ok: "Unchanged", change: "Modified", rename: "Renamed", new: "New", remove: "Removed" },
  },
  blueprint: {
    /** What a knot says that it is, by the kind of its node. The Blueprint recognizes the exposures and handlers by it. */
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
      "flow-hook": "Flow hook",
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
      decoration: "Decoration",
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
      units: "Knots",
      unitOfWork: "UNIT OF WORK",
      inputPlugs: "INPUT PLUGS",
      outputPlugs: "OUTPUT PLUGS",
    },
    /** What a group of knots of a kind is called, by the kind of node. */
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
      "flow-hook": "Flow hooks",
      publisher: "Publishers",
      reader: "Readers",
      writer: "Writers",
      "unit-of-work": "Units of Work",
      operation: "Operations",
      model: "Models",
      error: "Errors",
      event: "Events",
      plug: "Plugs",
      decoration: "Decorations",
      resource: "Resources",
      unit: "Units",
      config: "Configs",
      capability: "Capabilities",
      group: "Groups",
    } as Record<string, string>,
    categories: {
      container: { title: "Container" },
      application: { title: "Application" },
      flow: { title: "Flow" },
      behavior: { title: "Behavior" },
      infrastructure: { title: "Infrastructure" },
    },
    /** The picker of the kinds of a category. */
    picker: {
      category: "Category",
      categoryTitle: "Choose a graph view",
      label: "Kind",
      all: "All",
      kinds: "Kinds",
    },
    /**
     * The Focused view of a proposal or of a scenario: only its knots, with their real links, in one level, as against the Normal
     * view, which shows the changes on the graph of the application.
     */
    focus: {
      title: "Focused",
      /** What the HUD says of the view: what its knots are. */
      summary: (knots: number) => `${knots} ${knots === 1 ? "knot" : "knots"}`,
      /** What the knots of a plan are called above them. */
      proposal: "Plan",
      /** The switch between the two views of the same plan. */
      switchLabel: "View of the plan",
      normal: "Normal",
      normalTitle: "Show the changes on the graph of the application",
      focused: "Focused",
      focusedTitle: "Show only the knots of the plan and the links between them",
    },
    /** What a category is called when one kind of it is shown. */
    kindLayer: (category: string, kind: string) => `${category} · ${kind}`,
    /** The groups of Behavior that hold what no model or no operation has: the operations under no model, and the errors raised by none. */
    noModel: "No model",
    noModelDetail: "Operations that use or return no model",
    noOperation: "No operation",
    noOperationDetail: "Errors that no operation raises",
    /**
     * The sections of the knots of a view that nothing in the target wires, after the others: the models and the errors that no
     * wiring needs are unused, and any other knot is not wired.
     */
    unwired: { unused: "Unused", notWired: "Not wired" },
    /** The sections of a knot, which every knot has the same way: a title, and the rows under it. */
    sections: {
      /** What uses a knot, each with the relation that it has to it. */
      usedBy: "Used by",
      usages: "Used by",
      /** The knots that raise an error as the outcome of their run. */
      outcomeOf: "Outcome of",
      guards: "Guards",
      /** The guards of a topic, which lie at its left. */
      topicGuards: "Guards",
      consumes: "Consumes",
      operations: "Operations",
      hooks: "Hooks",
      topics: "Topics",
      broadcasts: "Broadcasts",
      handler: "Handler",
      view: "View",
      writers: "Writers",
      publishers: "Publishers",
      publishes: "Publishes",
      subscribedBy: "Subscribed by",
      raises: "Raises",
      model: "Model",
      models: "Models",
      mutations: "Mutations",
      queries: "Queries",
      decorates: "Decorates",
      metadata: "Metadata",
      /** What the declared return type of an operation is, which is not what the operation uses: that is its Model. */
      returns: "Returns",
      /** The sections of an event: the publishers that publish it, and the listeners that listen to it. */
      publishedBy: "Published by",
      listenedBy: "Listened by",
      /** The knots that publish into a topic. */
      publishedInto: "Publishers",
      expected: "Expected",
      unexpected: "Unexpected",
      unclassified: "Unclassified",
    },
    /** What a knot says of what it declares, in rows within it: not knots, since what they say is no node. */
    details: {
      state: "State",
      invariants: "Invariants",
      input: "Input",
      alternative: "or",
      output: "Output",
      schedule: "Schedule",
      phase: "Phase",
      phases: {
        beforeCommit: "Before commit",
        afterCommit: "After commit",
        afterRollback: "After rollback",
        afterCompletion: "After completion",
      },
      keyType: "Key",
      messageType: "Message",
      unitOfWork: "Unit of Work",
    },
    /**
     * The knots that a knot says as one: its errors and its events, which are one knot that counts them and lists them, when there
     * are two or more, and its metadata. What is listed opens and closes in the knot, by a link that says what it lists.
     */
    lists: {
      errors: "Errors",
      metadata: "Metadata",
      title: (name: string, count: number) => `${name} (${count})`,
      requirements: "Requirements",
    },
    /** What the knot of a mutation and of a query of a model says that it is, which is no kind of node. */
    memberTypes: { mutations: "Model mutation", queries: "Model query" },
    /** What links a knot to the one that it says by a section, and names the line between them. */
    relations: {
      operation: "operation",
      usedBy: "used by",
      usages: "used by",
      outcomeOf: "outcome of",
      guards: "guards",
      topicGuards: "guards",
      consumes: "consumes",
      operations: "runs",
      hooks: "hooks",
      topics: "topics",
      broadcasts: "broadcasts",
      handler: "handler",
      view: "view",
      writers: "writes",
      publishers: "publishes through",
      publishes: "publishes",
      subscribedBy: "subscribed by",
      raises: "raises",
      model: "model",
      models: "models",
      mutations: "mutation",
      queries: "query",
      decorates: "decorates",
      metadata: "",
      publishedBy: "published by",
      listenedBy: "listened by",
      publishedInto: "publishes into",
    },
    /**
     * Where the application breaks the contract of its primitives, which is listed beside the heading of the view: what an operation
     * returns and the handler that runs it leaves unhandled, and what is thrown where it is to be an outcome.
     */
    violations: {
      title: (count: number) => `Violations ${count}`,
      sections: {
        unhandled: (count: number) => `Unhandled ${count}`,
        thrown: (count: number) => `Thrown ${count}`,
      },
      rows: {
        unpublished: (node: string, event: string) => `${node} does not publish ${event}`,
        unpersisted: (node: string, operation: string) => `${node} does not persist ${operation}`,
        throws: (node: string, error: string) => `${node} throws ${error}`,
      },
      open: (node: string) => `Open ${node}`,
    },
    function: "Function",
    groupByModel: "Group by model",
    emptyLayer: "No knots in this view.",
    openFailed: "The host could not open this source location.",
    openFailedBecause: (reason: string) => `The link did not open: ${reason}`,
  },
  /** The whole file that a snippet of code is of, which the page shows over the Blueprint when the snippet is clicked. */
  fileView: {
    /** What a snippet says to the one who points at it. */
    snippetTitle: "Click to see the whole file",
    openInHost: "Open in host",
    close: "Close",
    closeTitle: "Close the file (Escape)",
    /** Why the file cannot be opened in the host: it does not open links, or the page has not read the graph for itself yet. */
    noOpenLinks: "The host does not open links, so it cannot open the file.",
    notRead: (reason: string) => `The file was not read: ${reason}`,
    /** Why a file was not read, when the server says no reason: it is told after `notRead`. */
    unreadable: "the server answered no file",
    lines: (first: number, last: number) => (first === last ? `Line ${first}` : `Lines ${first}–${last}`),
  },
  /** What the menu of a knot or of code says in the chat, and what it is called there. */
  attachments: {
    ask: "Ask",
    explain: "Explain",
    narrate: "Narrate",
    gone: "This selection is no longer in the graph.",
    menuKnot: "Knot actions",
    menuCode: "Code actions",
    /** The field that a question is written in, by what it is of, and what takes a knot or code to the chat, with the question or with none. */
    askAbout: (subject: string) => `Ask about ${subject}`,
    askPlaceholder: "What do you want to know or change?",
    add: "Add to chat",
    knot: (type: string, name: string, place?: string) => `${type} ${name}${place ? ` (${place})` : ""}`,
    code: (path: string, line: number, endLine: number, code: string) =>
      `code in ${path}:${line === endLine ? line : `${line}-${endLine}`}\n\`\`\`\n${code}\n\`\`\``,
    words: {
      ask: (subject: string, question: string) => `${question ? `${question}\n\n` : ""}About the ${subject}\n`,
      explain: (subject: string) =>
        `Explain what this does and how it relates to the surrounding architecture: ${subject}`,
      /** One line: `blueprint_show` tells the chat how a flow is narrated. */
      narrate: (subject: string) => `Narrate on the graph the flow from the ${subject}`,
    },
    selected: (knot: string) => `Selected on the graph beside the chat: ${knot}`,
  },
  graph: {
    reference: "reference",
    adapter: "adapter",
    implementedBy: "implemented by",
    relation: (name: string) => (requirement(name) ? "Requires" : undefined),
    usedBy: (name: string) => (requirement(name) ? "Required by" : "Used by"),
    /** The name of a node that has no name of its own, such as a query that a factory returns. */
    unnamed: (kind: string) => `unnamed ${kind}`,
    /** When a scheduler runs, by the parts of its interval. */
    every: (interval: string) => `Every ${interval}`,
    duration: {
      days: (count: number) => (count === 1 ? "1 day" : `${count} days`),
      hours: (count: number) => (count === 1 ? "1 hour" : `${count} hours`),
      minutes: (count: number) => (count === 1 ? "1 minute" : `${count} minutes`),
      seconds: (count: number) => (count === 1 ? "1 second" : `${count} seconds`),
      milliseconds: (count: number) => (count === 1 ? "1 millisecond" : `${count} milliseconds`),
    },
  },
  settings: {
    codeLight: "Light code theme",
    codeDark: "Dark code theme",
    syncWithHost: "Sync with host",
    mode: "Mode",
    panelFontSize: "Panel font size",
  },
  /** Narrate: the panel of a flow that the chat tells on the graph, and the controls of its steps. */
  narration: {
    close: "Close the narration (Escape)",
    controls: "Steps of the flow",
    start: "Start",
    previous: "Back",
    next: "Next",
    step: (at: number, count: number) => `${at} / ${count}`,
    notDrawn: "The knots of this flow are not on the graph that is shown.",
  },
  problems: {
    settingsNotRead: (reason: string) => `The settings could not be read: ${reason}`,
    settingsNotSaved: (reason: string) => `The settings are not saved: ${reason}`,
    noServerTools: "This host can’t refresh the graph.",
    displayModeNotChanged: (reason: string) => `The host did not change the display mode: ${reason}`,
    chatNotRead: (reason: string) => `What the chat shows could not be read: ${reason}`,
    noMessages: "This host takes no message from the graph.",
    notSaid: "The host did not take the message.",
    notSaidBecause: (reason: string) => `The host did not take the message: ${reason}`,
    noKnot: "The graph tool returned no knot.",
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
  /** Why what a workspace is now cannot be kept, to compare the code with it later. */
  snapshots: {
    noCheckout: "A plan is implemented in a Git checkout, and this directory is not in one.",
    notRoot: "A plan is implemented from the root of a Git checkout, and this directory is not the root of one.",
    noCommit: "A plan is implemented in a checkout with a commit, and this one has none.",
    unresolved: (path: string) => `Resolve the conflicts of the checkout first: ${path}`,
  },
  plans: {
    notValid: (path: string, reason: string) => `${path} is not a valid plan: ${reason}`,
    opened: (planId: string) =>
      `The page is open for the plan of this chat, ${planId}. Pass it as planId to every tool from now on: the page follows that plan alone.`,
    unknown: "No such plan in this workspace. Leave planId out to begin one.",
    noFolder: (directory: string) =>
      `${directory} is not a folder. Pass directory as the absolute path of the folder that this chat works in.`,
    whichFolder: "Pass directory too: the absolute path of the folder that this chat works in.",
    none: "This plan has no decision yet: submit them with blueprint_plan_submit.",
    untitled: "Plan",
    choose: (applications: readonly { id: string; kind: string; name: string }[]) =>
      applications.length
        ? `Choose what to read, by applicationId:\n${applications.map(({ id, kind, name }) => `- ${id} (${kind} ${name})`).join("\n")}`
        : "The workspace has no OpenKnot application.",
    done: "This plan is done. What you decide next is a new plan: submit it.",
    notStarted: "This plan has not started: call blueprint_plan_start once the user says to go on.",
    stale: (findings: readonly string[]) =>
      [
        "The plan no longer fits the code. Read the graph and submit what changes.",
        ...findings.map((one) => `- ${one}`),
      ].join("\n"),
    open: (layers: readonly { layer: string; missing: readonly string[] }[]) =>
      [
        "The plan is not ready to implement. Settle this, or start with `through` set to the last layer that is ready:",
        ...layers.flatMap(({ layer, missing }) => missing.map((one) => `- ${layerNames[layer] ?? layer}: ${one}`)),
      ].join("\n"),
  },
  layers: {
    names: layerNames,
    states: { none: "—", done: "✓", open: "open", waiting: "waiting" },
    contract: (kind: string, name: string, parts: readonly string[]) =>
      `${kind} ${name} does not say its ${parts.join(" and ")}`,
    unused: (kind: string, name: string) => `nothing uses the ${kind} ${name}`,
    unplugged: (names: readonly string[]) =>
      `${names.length} ${names.length === 1 ? "port has" : "ports have"} no plug (${names.join(", ")})`,
    unlisted: (names: readonly string[]) => `the application does not list the inputs ${names.join(", ")}`,
    unprovided: (names: readonly string[]) => `the application does not provide the plugs ${names.join(", ")}`,
    noContainer: "choose the container that wires them: read the graph with `container` (studio_containers lists them)",
    told: toldLayers,
  },
  /** What the comparison of the graphs of two snapshots says. */
  diff: {
    multipleBindings: (port: string, plugs: string[]) => `Multiple selected plugs bind ${port}: ${plugs.join(", ")}`,
    attachmentChanged: "Guard attachment changed",
    wired: "wired by the target",
    unwired: "no longer wired by the target",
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
      `Unknown relation ${relation}. Relations: ${allowed.join(", ")}.`,
    badName: "A name is the name of a declaration in code.",
    duplicate: (name: string) => `Another knot is named ${name}.`,
    noTargetToAdd: "A knot that adds a node has no target.",
    exists: (kind: string, name: string) => `The graph already has ${kind} ${name}.`,
    referenced: (name: string) =>
      `Code that is of no knot refers to the name ${name} (a global, an import or another declaration), which a node added with it would take. Name the node otherwise.`,
    internalDeclaration: (name: string, identity: string, users: readonly string[]) =>
      `Internal declaration ${name} (${identity}) is used by ${users.join(", ")}. Add {"status":"modify","identities":[${JSON.stringify(identity)}],"does":"Describe what changes in the declaration."} or name the new knot otherwise.`,
    unknownDeclaration: "Use the exact identity of an internal declaration from a correction finding.",
    declarationKnot: "An internal declaration takes a modify knot with a description and no links.",
    missingDeclarationChange: "a change of the declaration",
    needsTarget: (action: string) => `A knot that ${action}s a node has the existing node as its target.`,
    kindDiffers: (kind: string) => `The target is of kind ${kind}.`,
    nameDiffers: (name: string) => `The target is named ${name}.`,
    noLinksToRemove: "A knot that removes a node has no links.",
    unknownKnot: (name: string) => `No other knot is named ${name}.`,
    ambiguousKnot: (name: string) => `The knot name ${name} is ambiguous. Use the node's identity.`,
    missingNode: "the node",
    missingLink: (relation: string, to: string) => `${relation} ${to}`,
    unapprovedMember: (name: string) => `The composition contains the unapproved member ${name}.`,
    unapprovedInput: (name: string) => `The application lists the unapproved input ${name}.`,
    contractDiffers: (part: string, agreed: string | undefined, found: string | undefined) =>
      `its ${part} is \`${found ?? "void"}\` and not \`${agreed ?? "void"}\``,
    unapprovedSignal: (relation: string, name: string) => `it ${relation} ${name}, which is not in the plan`,
    missing: (action: string, kind: string, name: string, part: string) => `${action} ${kind} ${name}: ${part}`,
    /** What is said of an unexpected change is in three parts, and the path that it is of, which a page may show another way, is the middle. */
    unexpected: (status: string, kind: string, name: string, path?: string) =>
      path === undefined
        ? { head: `${status} ${kind} ${name}` }
        : { head: `${status} ${kind} ${name} (`, path, tail: ")" },
    lines: (from: number, to: number, removed: boolean) =>
      `${from === to ? from : `${from}-${to}`}${removed ? " (removed)" : ""}`,
    /** What a file changes outside the knots, whole. */
    outside: ({ path, lines }: { path: string; lines: readonly string[] }) =>
      `${path}${lines.length ? `:${lines.join(", ")}` : " (a change that is no line: its mode or its name)"}`,
    said: (
      { head, path, tail }: { head: string; path?: string | undefined; tail?: string | undefined },
      shown = (whole: string) => whole,
    ) => `${head}${path === undefined ? "" : shown(path)}${tail ?? ""}`,
    ambiguousNodes: (count: number) => `${count} added nodes have this kind and name`,
    missingRemoval: "the removal of the node",
    removedInstead: "the node is removed",
    missingChange: "a change of the node",
    missingRename: (name: string) => `its new name ${name}`,
    noIdentity: "This node has no identity in the graph, and knots cannot name it.",
    noAppToAdd: "An App is not a node that a patch adds.",
    targetedTwice: "Another knot has this node as its target.",
    notBetween: (relation: string, from: string, to: string) =>
      `OpenKnot does not link a ${from} to a ${to} by ${relation}.`,
    removedNode: "A knot removes this node.",
    patchSections: "The patch has other sections than its files.",
  },
  server: {
    // Hosts cut this text, some after a few hundred characters: it only sends the chat to the skill.
    instructions:
      "In a project that uses OpenKnot (an @openknot-ts dependency), call the tool `skill` and follow it before you answer, plan, change or review anything there, also when the question is only whether a part is needed.",
    skillTitle: "Read how to work with OpenKnot",
    skillFile: "The file of the skill to read, by the path that the skill names it with.",
    graphTitle: productName,
    graphDescription: `Open the graph of an OpenKnot application. ${theFolder} It answers with the plan of this chat, which it begins when no planId is given: pass that planId to every tool from then on, and the page follows what this chat does. Call it once: a page that is open needs no other call.`,
    studioGraph: {
      title: "Read the architecture",
      description:
        "Read the target catalogue and the selected graph. With restart, the read of the workspace that goes on is stopped and the workspace is read from the start.",
    },
    studioKept: {
      title: "Read what was kept",
      description:
        "Answers at once with the graph that the workspace had for a selection when it was read last, and says whether the workspace is still what it was then.",
    },
    studioContainers: { title: "Find containers", description: "List the containers belonging to a Flow." },
    studioContainer: { title: "Open a container", description: "Read the graph of a container belonging to a Flow." },
    read: {
      title: "Read the graph for a plan",
      description: `Reads the graph of a target, one line for each knot: its reference (#1), kind, name, place, contract and links. ${theFolder} With planId, the plan is in it; without, it tells the plans of the folder that are not done. Give \`around\` with references or names to read those knots and their neighbours alone.`,
    },
    submit: {
      title: "Put decisions in the plan of this chat",
      description: `Adds decisions to the plan of this chat, which the open graph shows at once, and checks the whole graph that results. Findings mean that nothing was changed. It answers with each layer (Behavior, Flow, Plugs, Composition), whether it is done, and what it lacks. \`graph\` is the value that blueprint_read gave. ${theFolder} Say each decision once for all its knots: a new knot with its contract and links, and of a knot that exists only what changes. \`questions\` holds every decision that is still the user's, with its layer, and replaces the list before it. \`fresh\` drops the decisions that the plan had. Without planId it begins a plan: pass the planId of the answer to every tool from then on.`,
    },
    show: {
      title: "Show a flow on the graph",
      description:
        "Shows a flow on the open graph, a step for each knot with what happens there, which the user goes through. Call it when the user asks to have a flow narrated. The steps of a flow from a knot are what each knot runs, in the order that it runs it and in depth, guards first, and then who listens to the events that it publishes; each step says what happens there and why the flow goes there. Knots are named by reference or by name. It changes nothing.",
    },
    start: {
      title: "Start the implementation of the plan",
      description:
        "Call it when the user says to go on, before any file changes: the contracts are locked, and the code is compared with the plan from here. `through` stops at a layer and leaves the later ones pending; call it again with a later layer to go on. `worktree` is the Git worktree that the change is written in, when it is not `directory`. " +
        `Until a body is written it throws \`new Error("${placeholder}<name of its knot>")\`, which is how the graph tells the knots that are left.`,
    },
    compare: {
      title: "Compare the code with the plan",
      description:
        'Compares the graph and the contracts of the code with the plan. Call it twice: with step "wire" when every declaration is wired and no body is written, and with step "end" when the bodies and the tests are done. `missing` and `unexpected` are differences to correct. `outside` is changed code that is of no knot, and `guards` are the guards that changed: tell the user of them.',
    },
    presentation: {
      title: "Read what the page shows",
      description:
        "Reads the folder, the graph, the plan and the flow of the plan that the page is of, or else of what was shown last, the projects that the page may go to, and how far the implementation of the plan is, for the page, which calls it.",
    },
    settingsGetTitle: "Read the settings",
    settingsGetDescription:
      "Reads the settings of the user of the page, which are kept in a file of the configuration of the user.",
    settingsSetTitle: "Change the settings",
    settingsSetDescription:
      "Changes the rows of the settings that are given, and keeps them in the file of the configuration of the user. The user changes them in the page: the page calls it.",
    sourceFileTitle: "Read a source file",
    sourceFileDescription:
      "Reads the whole text of a file of the analysed workspace, with its absolute path, for the page that shows it. A file outside the workspace is not read. The page calls it.",
    sourceFileOutside: (path: string) => `${path} is not in the workspace, and is not read.`,
    sourceFileMissing: (path: string) => `${path} does not exist.`,
    sourceFileNotFile: (path: string) => `${path} is not a file.`,
    applicationComposition: "Application composition",
    unknownApplication: "Unknown application",
    unknownContainer: "The target does not list that container.",
    noBuild: (buildCommand: string) =>
      `${productName} has no UI build. Run \`${buildCommand}\` and start the server again.`,
  },
};

/** The tokens every language must have. */
export type Texts = typeof en;
