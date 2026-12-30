# Studio

OpenKnot Studio shows the architecture of an OpenKnot application beside the chat of your assistant, as a graph. The chat reads the graph, plans on it and implements; the graph shows what the chat has decided, and tells its flows step by step. Studio has no chat and no model of its own. It is a dev-only [MCP App](https://modelcontextprotocol.io/extensions/apps/overview): a stdio MCP server whose tool `graph` opens the page.

**Workspace picker.** The picker lists the Flow and Behavior targets that Studio finds, so both can coexist in a workspace. A recognized `runApplication` call is no entry of the picker: it is a container of the Flows that it uses, which the graph of each Flow lists. A target that is a package, or that a `provideFlow` or `provideBehavior` composes, is called by the name of its package without the scope (`@packages/aodb-consumer` is `aodb-consumer`), or by the folder of a package that has no name; a `standalone` is called by its declaration. The file and the line beside the name tell the compositions of one package apart. Discovery uses TypeScript symbols to follow supported imports, aliases and statically resolvable wrappers without loading application code. A container represents a discovered startup composition. Runtime bindings, mutations, dynamic control flow and unsupported code can leave parts unresolved; the Problems panel and each knot identify uncertainty rather than executing the project. Source locations are included when declarations can be resolved, including fresh workspace declaration maps. In a Git checkout the workspace is the files that Git sees, tracked or not ignored, so a knot names the path that Git has. A folder that is no Git checkout is read as the files below it; a plan is implemented in a Git checkout only (see The chat and the graph). A call to a function of any package makes the Wire unit or capability that its type declares.

**Flows and Behaviors.** A top-level `provideFlow`, `provideBehavior` or `standalone(...)` is a composition and a root of its own, exported or not. A package, which is the folder of the nearest `package.json` in the workspace (the files under none are the workspace folder), that declares a loose Flow root (`expose`, `expose.compose`, `listener`, `scheduler`, `topic`, `broadcast`, a `command` or a `query`) or a loose Behavior root (`operation`, `operation.compose` or `model`) and has no `provideFlow` or `provideBehavior` of its kind is a target of its own, as a whole and whatever it exports: a Flow when it declares a Flow root, and else a Behavior. It is named by its manifest (else by its folder), and its ID, `static:package:<folder>/package.json:module` (`.` when no manifest is above it), says no kind, so that it does not change when a file is added to it, not even when the file makes the Behavior a Flow. A package that declares no root has no target, and its primitives are nodes of the targets that have it (see Every primitive is a node). A root is declared where the call that makes it is; a name or a member that is read (`roles.members.get`) is an alias, which declares none: a transport that serves the exposures of a Flow is no Flow. A declaration that another one of its kind reaches, such as the handler of an exposure, is a node of that one's graph, and not a target. The sources of a composition may be definitions, a namespace import or `() => import("./module.ts")`.

Target discovery considers source files whose `package.json` ancestry declares OpenKnot. The manifests that count are those from the folder of the file up to the folder that is read and, where that folder is in a Git checkout, on up to the top of the checkout: the checkout is the boundary of the project, and where there is none the folder is, so that the manifest of another project (one in the home folder, say) neither fails nor excludes anything. That is a choice, and not what module resolution does, which goes on up to the root of the file system. A linked worktree has its own top, so a manifest of the folder that it is in is not above its files. The top of the checkout is told from the folder as the file system has it, so a folder that is reached through a link is in the checkout that it is in. A manifest declares OpenKnot when its name is `@openknot-ts/*`, or a dependency of it (`dependencies`, `devDependencies`, `peerDependencies` or `optionalDependencies`) is such a package, or is a package of the checkout whose manifest declares it. A dependency is the package of its key, unless its specifier names another: `npm:name@range` is that package of the registry, `workspace:name@range` that package of the checkout, and `workspace:` followed by a relative path (`./` or `../`: pnpm sends only these to its local resolver, and `workspace:/path` goes to its npm resolver) the package in that folder, from the folder of the manifest. A file with no `package.json` above it is read. The `examples` folder at the top of a package (or of the workspace folder, when no manifest is above it) shows how the package is used, so its files give no target, container or node, and no usage, unless code outside it imports them; a package of its own in that folder, such as `examples/shop/package.json`, is read as any other. Only the manifests above a source file are read: a package with no source, a template and the fixture of a test are not. Files that reference a root API and their runtime importers are candidates for target discovery, and the files that they import, types included, are opened with them. A file that imports a package of OpenKnot at runtime is opened too, whatever it declares, and is no root; a file that takes only its types is not opened for that. Production JavaScript readers are opened for usage analysis. Type references are looked for in the files of the programs that the snapshot opens, so a type-only reference from a source that is in no tsconfig is a known gap.

**Every primitive is a node.** A target holds its declaring package and the workspace packages that its manifest depends on, transitively. If several workspace packages share a dependency name, the closure includes all of them. A package that no target holds can join as a consumer when it depends on the declaring package and every package in its dependency closure that declares an App, `provideFlow`, `provideBehavior` or `standalone` is part of the target's own closure. A consumer brings its dependencies. The graph includes the primitives these packages declare in bindings, exports, object and array literals, and calls to workspace factories, in any file that loads OpenKnot, whether or not anything imports the file or wires the primitive; a primitive that a constant destructures, including one in a default of the pattern, is shown only when reached. Roots and visible primitives can also reach declarations from outside those packages. Aliases share the identity of the original declaration, a node that a factory returns to a declaration has the identity of that declaration, whichever factory or arguments make it, a binding of a pattern has the identity of its place in the pattern, and an element of an array literal has no declaration of its own.

A container's `unused` lists the nodes its roots do not reach and those cut out by a composition selection. A loose package target treats its own closure as wired. Each App or composition determines its wiring independently, including when several hold the same package. A model or error is used when production code reads its resolved binding outside its own declaration: a read from within its constant, or from a type of its name, is not a use. CommonJS reads follow the member of the module that the loader resolves. A read of a constant also counts for the primitives in its object or array literal, and TypeScript type references count. Imports, direct export forwarding, test files and generated readers are excluded. The comparison of the code with a plan tells when a declaration becomes wired or unwired. A wiring-only status change requires no plan knot, and a remove knot is realised by a node that is gone, or by unlinking a node whose declaration is unchanged. On either side, a changed JavaScript or TypeScript source that exists and is outside that side’s import index makes every target affected. On each side the attachments of every target that is described (the owner with its factory instance, the name and the guard that it resolves to) are one set, and an attachment that is in one set only is one guard that changed, whichever targets show it.

**Containers of a Flow.** Choose All to see the whole Flow, or select a container to see the nodes and plugs in its DI. Refresh keeps the selected container when it is still available. The graph of a Flow target also lists its containers: the `runApplication` launches that use it, each with the graph of its own DI. A launch is a container of a Flow when its graph wires a node of the Flow's own that the Flow wires (one that is not in its `unused`), the same node being the one with the same identity in both graphs. The Flow's own nodes are its roots, wherever they are declared, and what its package declares: what it only depends on, such as an error of the framework or a model of a shared package, makes no launch its container. A launch that only imports the Flow's package, or only plugs a port of it, wires what its graph says: the plug's port counts as wired, an import does not. A container is `ambiguous` when a node of the Flow is in the launch graph's `unresolved`: the nodes of a module whose selection (`includeOnly`, `exclude`, `when`) the analysis cannot decide statically, such as `includeOnly(list)` with a list that is not known. They stay in the graph, nothing wires them, and `unresolved` is always a subset of `unused`; a node that a decided selection excludes is not unresolved, since its exclusion is known; a launch that has them for another Flow is not a container of this one. Launches inside classes or through class methods are not supported and are not shown in Studio. A launch written at module level is shown even when passed to a class method. A conditional launch, and identical launches under one anchor, are listed by what they wire, and what the analysis could not resolve in them is in the problems of their own graphs. A call that the analysis cannot follow, such as a factory with two returns, puts no node in the launch, so the launch is not listed. A container is identified by its file, the declaration that starts it, the application that it starts and its rank among the launches that share those, in source order. The application is the identifier that is written as the first argument of the outermost call, as written, and no value is followed: `runApplication(App)` names `App`, `boot(audit)` names `audit`, `start(users)` names `users` however many wrappers lie between, and `again(users)` names `users` whatever the wrapper does with it. The first argument is the name even when it is not the application (`boot(options, users)` names `options`). An inline definition, an object, a call or a member names none. A container is called by its application, or else by the short path of its file, and the declaration that holds its launch beside it, which is the one in its ID (`users · prod`, `users · default` for `export default`, `a/s/src/main.ts · a`, and `users · (module)` for a launch that no declaration holds). Only twins of one declaration and one application have a number, their rank (`users · (module) #2`), so a launch that is added elsewhere in the file renames none. The short path keeps the first character of every directory but the last, then the last directory and the file: `apps/services/test/index.ts` is `a/s/test/index.ts`, and a path of one directory or none is as it is. Studio shows every path of a file that way, in the Blueprint and the file view, with the whole path as its title; the one exception is the label of the frame of a plug, which is drawn on the canvas, where nothing has a title: it has the short path, and the whole path is the title of the knot of the plug. The paths that a message to the chat carries stay whole. What its call says is no part of its name: a plan of the container that edits the inputs or modules of its launch still finds it afterwards, and a launch added above it, of another application or under another declaration, does not change it. A binding that is renamed is another container.

**Blueprint.** Use the view picker to explore the selected target. Refresh keeps the current view and kind when available.

- **Application** opens on active inputs and their Units of Work. The Units of Work are at the top. Below them exposures, listeners, schedulers, topics and broadcasts are side by side, each kind in its own frame with its own pages, and one line leads from a frame to each Unit of Work that its knots run in. An open Unit of Work has the inputs that run in it below it in the same way. Topic and broadcast implementations appear with the output plugs. A query, a command or any other knot that no input reaches is in the view of its kind. A target without inputs shows its independent roots under *Knots*.
- **Container** shows the application definition, modules and inputs.
- **Flow** opens on exposures when available. Follow an exposure through its guards, handler and optional view. Its return type appears below the path and reflects the final view when present. Open the exposure to see the fields of that type in its *Metadata*: those of the item of a list or a stream, one level deep, as the types declare them. A value with more fields than its type declares is not told apart. An outline with a shield marks an exposure, topic or broadcast that has guards; it names the only guard or counts them. Hover over the knot to read all their names. Open it and its guards become knots, in place of the outline. Hover over the path to read it in full. Open the handler to see the exposure under *Used by*. Expand *Requirements* independently on each knot; an open knot lists only those that are not knots beside it. Flow shows declared handler inputs and outputs, scheduler intervals or cron schedules, and the hooks of each Unit of Work with their phases. Follow a topic or broadcast from a knot that requires it to see its guards and related knots.
- **Behavior** opens on operations when available. Turn on *Group by model* to see each operation under the models it uses or returns. Operations with no resolved model appear under *No model*. Select *Model* to browse invariants, queries and mutations. Open a query or mutation to see its callers.
- **Infrastructure** shows plugs, resources, configuration, units, Wire startup and shutdown hooks, and decorations.

**Relationships.** A solid dot marks a knot in scope. A ring links to a knot outside it. Flow includes Behavior, so commands and operations both appear as dots in Flow. Shared knots appear once per view. Opening a knot brings its direct relationships forward.

Operations show their input, related models, events and errors. Inline input objects appear as field and type pairs. Events appear individually. Open an event to see its publishers and listeners. Studio resolves message types from declarations, so a listener with no identifiable event type may have no event link.

Studio follows model references in the operation body and reads its declared outcome and return types. Models with similar names or shapes can be distinct. An operation of a generic factory has the model that the factory is given for its outcome, and a command also fails with the errors of the local functions that it calls and returns the failure of. Other calls hidden inside helpers and dynamically chosen bindings may leave gaps in the graph.

**Violations.** A panel beside the heading lists where the target breaks the contract of its primitives, in every view. Select a row to open its knot.

- *Unhandled* lists what an operation returns and its caller drops: an event that the caller does not publish, and a created, updated or deleted state when the caller has no writer. The callers are commands, Unit of Work hooks, exposures, listeners and schedulers; the publishers and writers of the commands that they run count as theirs. A publisher with no identifiable event type, a topic or a broadcast can take any event, so a caller that has one is not listed for its events.
- *Thrown* lists the errors that a knot throws instead of returning them as its outcome.

`pnpm violations [folder]` prints the same list for every target and container of a workspace, with the file and line of each knot, without starting anything. It exits with `1` when there are any, or when the folder has no OpenKnot application. `describeApplication()` cannot tell them: events and states are types, which are gone at runtime.

**Navigation.** A composition is one knot in the Application, Flow and Behavior, whichever kind is picked. Select it to see its members. *Group by model* lists operations under their models instead. Frames with more than 12 knots have pages. Use the pager or the arrow keys while hovering over a frame. Click the frame to focus it, then use Back or Escape to return. Hover over a blurred knot in the background to see what it is, and click it to open it. Search opens a matching knot on its page. *Unused* lists unreferenced models and errors. *Not wired* lists other disconnected definitions.

Right-click a knot, or code that is selected in the preview of a knot, for what the chat can be asked of it: **Add to chat** takes it there as it is, for you to write in the chat what you want of it, **Ask** opens a field there to write what you want of it (Enter takes it to the chat, Shift+Enter is a new line, and with nothing written only the knot goes), **Explain** asks what it does, and **Narrate**, on a knot that a flow goes on from (an exposure, a command, an operation that publishes, an event that is listened to), asks for its flow to be told on the graph. Each is a message in your chat (`ui/message`), where the answer comes too. In a host that takes files with a message (`message.resource` in its capabilities) the request, with your question and the knot, is a file named after the knot, beside the one word *Ask*, *Explain* or *Narrate*, and beside nothing when no question was written; in any other it is the text of the message. A host that puts the message in its input lets you add to it before you send it, such as the language or what to dwell on. The chat reads the steps of a flow from the graph itself. The items are disabled, with the reason in their title, while the graph is read and when the host takes no messages. The knot that is open is told to the chat as well (`ui/update-model-context`), so "this" in what you say next is that knot, in a host that takes it.

**The whole file.** A click on a snippet of code, in the preview of a knot, opens the whole file that it is of over the Blueprint, below the HUD so that its status line stays in view: the file has its syntax painted as the snippet has, the lines of the snippet are marked and are in view, and its path (the absolute one) and the lines are at the top. A selection of code is not a click. It is a modal dialog: Tab goes round inside it (*Open in host*, Close and the code), Shift+Tab goes round the other way, and the focus cannot go to the HUD or the knots behind it; it starts below the HUD wherever the HUD ends, and moves down when the HUD grows (a notice that the host refused to open the file, for example). The path at the top is the absolute path, as it is written, from its first `/`. Escape closes it, and is not Back, as the Escape that closes the dropdown of the picker is not; so does its Close button, and the focus goes back to the preview. A Refresh, which reads the graph again, and a switch to another view of the graph close it as well, and the answer of a file that was asked for before, and arrives after, a close, a Refresh, a switch or another snippet that was opened, is dropped: it does not open the file. *Open in host* at the top asks the host to open the file, with the `ui/open-link` request of MCP Apps (`app.openLink`) and the `file:` URL of its absolute path at the first line of the snippet (`file:///…/app.ts#L6`). The button is disabled, and says why in its title, when the host does not declare `openLinks` (or the page has not read the graph for itself yet); when the host refuses, or the request fails, the status line says so, and the file stays open. The text comes from `studio_source_file`, a tool of the page only (`visibility: ["app"]`, read-only) that takes the path that the knot says, from the workspace, or an absolute one, and returns `{ path, text }`: the real path of the file and its whole text. A file that is not under the real path of the workspace, the folder that the graph is of, is not read, whichever way the path leads out (`..`, an absolute path, a link inside the workspace that leads out), and neither is a folder, or a file that does not exist: the tool answers an error, and the page tells it in the status line and shows nothing.

Select a knot to focus on its declared relationships; a knot that is already shown elsewhere is a leaf that leads back to it. Use Back, Overview or the breadcrumbs to navigate, drag to pan, Shift-drag to orbit, scroll or pinch to zoom, and use Fit to see the whole view again. On a touch screen one finger pans and two pinch and pan, on a knot too, a tap opens a knot, and a long press opens its menu. Show code previews the declaration with its real lines, and its file name opens that line in the IDE. Refresh rescans the selected target. Studio follows a uniquely matched declaration to its new source line and clears the selection when it can no longer be matched.

## The chat and the graph

A chat has one plan, and the page that it opens shows that plan (see Which chat), or the graph as the code has it when nothing is planned there. Chats plan side by side, each on its own. You say everything in the chat; the graph follows it.

```text
talk -> the plan grows on the graph -> "go on" -> wire -> code -> test -> graph review
```

**Plan** in the header opens the panel of the plan. It opens by itself for a new plan and for a flow that the chat shows, and stays closed when you close it. It has:

- the knots that change, by what happens to them (**New**, **Modified**, **Renamed**, **Removed**), each with what changes and why. **Renamed** is a knot whose name is all that changes; on the graph every knot that gets another name says it under its own, `→ newName`, in the colour of **Renamed**. Press one to open it on the graph. While the panel is open the graph draws the plan, in the **Focused** view (its knots alone) or the **Normal** one, where the filters show or hide each status. A composition that holds a knot that changes, at any depth, has the colour of **Modified** and says **Modified inside**;
- the layers, Behavior, Flow, Plugs and Composition, in the order that they are built, each ready or with what it lacks: a question that is yours, a new knot that does not say what it takes and gives, a knot that nothing uses, a port with no plug;
- the last flow that the chat showed, to go through it again;
- once it is implemented, how the code differs from the plan.

**A flow** is shown whole at first. **Start** blurs it and tells it a step at a time: the knot of the step comes into focus with its number and a line around it, the link that leads to it is marked, and a panel beside it says what happens there. The knots that were told stay in focus with their numbers. Go through it with **Back** and **Next** or the arrow keys. Escape gives back the view that was there before.

**Contracts.** A new knot says what it takes and gives, in the types of its declaration: `input` and `output`, the `events` of an operation, the `message` of a publisher, a listener or a broadcast, the `key` of a topic. What is agreed there is what lets every body be written on its own.

**Implementation.** The chat writes the code where you work, or in a Git worktree when chats write at the same time.

1. **wire**: every declaration with its contract and its links, and no body. Studio compares the graph and the contracts with the plan.
2. **code**: the bodies with their tests, side by side.
3. **test**: the typecheck and the tests of the project.
4. **graph review**: Studio compares the final graph and its contracts with the plan. It reviews the architecture and no code.

While it goes on each knot of the plan says on the graph how far it is in its step: **Waiting**, **Writing** (its declaration was written in the last 30 seconds: its marker is a core with a ring that turns around it) or **Made**. The panel has the four steps above what scrolls, from the start of the implementation to its end: those that are done, the one that it is in with the count of its knots, and those to come. Under them it names the knots that are being written, and says how many are at the same time (*Writing 2 in parallel*): it is the knots of the files that it counts, and not the subagents, which Studio does not see. *Test* is the step once every body is written, until the graph is compared. Studio reads it from the files alone, beside what they were when the implementation started, so it is the same whichever chat writes them, in whichever host and with however many subagents. In *wire* a knot is made when its declaration is another, or is gone where the plan removes it; in *code*, when the placeholder of its body is gone, which throws `new Error("Not implemented: <name of its knot>")`. What the chat thinks, and the run of the tests, write nothing, so neither is told.

When the graph review agrees and no layer is left, the plan is done: all four steps are full, the panel says under them **✓ Completed**, and each knot says on the graph that its change is in the code: **✓ Added**, **✓ Modified**, **✓ Renamed** or **✓ Removed**.

You may say to go on with some of the layers, *only the Flow* for example: the rest stays pending, and the plan is not done until it is as agreed too.

### The tools

The chat has these. Each but `skill` takes the folder that the chat works in, as `directory`, and the plan of the chat, as `planId`.

| Tool | What it does |
| --- | --- |
| `graph` | Opens the page of the chat and answers with its `planId`: the one that is given, or a plan that begins here. The page opens at the application that is named, or that of the plan, or what was shown last of the folder. |
| `skill` | How to work with OpenKnot: the skill of the package `openknot`, or the file of it that `file` names. It takes no folder. |
| `blueprint_read` | The graph as text, a line for each knot with its reference, place, contract and links, and the plan in it. `around` reads some knots and their neighbours alone. |
| `studio_containers` | The containers of a Flow. |
| `blueprint_plan_submit` | Adds decisions to the plan, after it has checked the whole graph that results, and answers with the layers. A finding means that nothing was changed. |
| `blueprint_show` | Shows a flow on the graph, a step for each knot. |
| `blueprint_plan_start` | The user said to go on: the contracts are locked, and the code is compared from here. `through` stops at a layer, `worktree` is where the code is written, when that is not `directory`. It is refused while a layer that it goes to lacks something. |
| `blueprint_plan_compare` | Compares the code with the plan: `wire` before the bodies, `end` after the tests. |

The page has its own (`visibility: ["app"]`): `studio_graph`, `studio_kept` (the graph as it was read last, at once), `studio_container`, `studio_presentation` (what the page is to show, and how far the implementation is, which it asks for every 1.5 seconds while it is visible), `studio_settings_get`, `studio_settings_set` and `studio_source_file`.

The comparison tells what is *missing*, what is *not in the plan* and what *conflicts*, which are to be corrected, and also the code that changed outside the knots and the guards that changed, which are for you to know. It compares with the workspace as it was when the implementation started, so what was changed there before is not told as a part of it. It reads the graph from the source and runs nothing: a node that a package makes when it runs can be a difference with nothing to correct.

Studio keeps the plans in its directory in the configuration directory of the user (see Settings), under `chats`, a folder for each workspace, in files that only you can read. An implementation needs a Git checkout that has a commit: its start is kept in a repository beside the plan, and nothing is written to yours.

### Which chat

A page is of the call that opened it. A host of MCP Apps gives the page the answer of that call (`ui/notifications/tool-result`), and the answer of `graph` has the folder and the plan of the chat. Studio asks for nothing else, so it works the same in every host that follows the standard.

```text
the chat calls graph -> the answer has directory and planId -> the host gives it to the page -> the page follows that plan
                                                            -> the chat passes planId to every tool -> the plan changes
```

- **Chats side by side**, also in one folder, have each a plan and a page. What one does changes nothing on the page of another.
- **After a restart** the page that the host shows again is of the same call, so of the same plan.
- **To go on with a plan in a new chat**, ask for it: a chat that reads a folder is told the plans there that are not done, and opens the graph with the `planId` of one.
- **A page that you open from the host's own menu** is of no chat. It shows the plan that was written last in the project that the host started the server in, and where that is none, what was used last of all.
- **What you pick on the page**, a folder, a target or a container, is of that page alone. The first list has the folders that Studio has shown and the other checkouts of their repositories (`git worktree list`), those of each project together. In another folder the page shows the plan that was written last there; pick the folder of its chat to have it back at its plan. A target or a container stays until the chat changes its plan.

Every tool that reads a project takes `directory`, the absolute path of the folder that the chat works in. What was shown last of each plan and folder is in `screens.json`, in the directory of Studio (see Settings), which the server of every chat writes and the server of every page reads.

## Settings

The gear in the header opens **Settings**. It has these rows; each is saved as soon as it is changed, and applies at once:

| Row | Values | Default |
| --- | --- | --- |
| Light code theme | `default` | `default` |
| Dark code theme | `default` | `default` |
| Sync with host | `true`, `false` | `true` |
| Mode | `light`, `dark` (shown only when Sync with host is `false`) | `dark` |
| Panel font size | A number in pixels, from `10` to `24` in steps of `1` | `12` |

The mode is the one of the host's context (`theme`, which follows `hostcontextchanged`) when Sync with host is `true` and the host says it, and the Mode row otherwise. The graph theme is then `light` (background `#ffffff`) or `dark` (background `#000000`), and the source preview, and the whole file that a snippet opens (the same `--source-*` properties, set for `.source-preview` and `.file-view` alike), have the code light or code dark theme of that mode. The host gives no syntax colours of its own, so none are taken from it: it is its mode that the code theme follows. The themes are the custom properties of [`theme.css`](src/ui/styles/theme.css), chosen by `data-theme` (`light`, `dark`) and `data-code` (`default-light`, `default-dark`) of the page.

The settings are JSON, in the file `settings.json` of the directory `openknot-studio` in the configuration directory of the user: `$XDG_CONFIG_HOME`, or `~/.config` (`~/Library/Application Support` on macOS, `%APPDATA%` on Windows).

```json
{
  "appearance": {
    "codeLight": "default",
    "codeDark": "default",
    "syncWithHost": true,
    "mode": "dark",
    "panelFontSize": 12
  }
}
```

A row that the file lacks has its default, and a row that Studio does not know is not read. A file that is not JSON, or has another value than these in a row, is an error that the page reports: Studio does not reset it, and does not write over it until it is fixed. The server keeps the file through two tools for the page only (`visibility: ["app"]`): `studio_settings_get` reads the settings, and `studio_settings_set` takes the rows to change and writes the whole file in one step (a temporary file, then a rename). When the host does not call the tools of the server for the page, the settings apply for the session and nothing is written. An error of reading or saving the settings is told in a line of its own above the line of the graph (each has its own line, and neither clears the other); it stays until a later read or save of the settings succeeds.

## Build

```sh
pnpm --filter @openknot-ts/studio build
```

It bundles `src/ui` into the single page `dist/studio.html`, which loads nothing from outside: the page [`studio.html`](src/ui/studio.html) takes its markup from [`src/ui/markup`](src/ui/markup), its style from [`src/ui/styles`](src/ui/styles) (every colour is a custom property of [`theme.css`](src/ui/styles/theme.css)) and its script from `src/ui/main.ts` and the Blueprint in [`src/ui/blueprint`](src/ui/blueprint). The server runs from source on Node 24 and stops with a message when the page is missing.

## Texts

Every text that the code of Studio writes for a person (the server, the knots, the Blueprint and its panels) is a token in [`src/texts/en.ts`](src/texts/en.ts), in English. The fixed labels of the controls in [`src/ui/markup`](src/ui/markup), which is the Blueprint's own page, are English in its markup. A language is one new file there that satisfies `Texts`, selected in [`src/texts/index.ts`](src/texts/index.ts).

## Hosts

Build Studio in the OpenKnot checkout and add this entry once, to the servers that the host has for all of your projects, or to the `.mcp.json` of a project. The path is the absolute one on the machine that runs the host's MCP process. A chat names the folder that it works in, wherever the host started the server (see Which chat).

```json
{
  "mcpServers": {
    "openknot-studio": {
      "command": "node",
      "args": ["/absolute/path/to/openknot/openknot-studio/src/server.ts"]
    }
  }
}
```

[`.mcp.json`](../.mcp.json) is that entry for this repository, by a relative path, for a host that is opened at its root.

The skill that says how a chat plans and implements with these tools is in the package `openknot` ([`skills/openknot`](../openknot/skills/openknot/SKILL.md)). The server gives it to the chat, so no project installs it: the instructions of the server send the chat to the tool `skill`, which reads it from this checkout.

## Open it in a host

Any MCP host that supports [MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview) can show the page, and it may have to be told to enable them. The page uses only what the specification has:

| The host | Without it |
| --- | --- |
| calls the tools of the server for the page (`serverTools`) | the page cannot read the graph, and says so |
| takes messages for the chat (`message`) | the menu of a knot is disabled |
| takes the context of the page (`updateModelContext`) | the chat is not told of the knot that is open |
| opens links (`openLinks`) | a file is not opened in the editor |
| has a full screen (`availableDisplayModes`) | its button is not there |

1. Build, then add the server to the host (see Hosts). `node` must be on the path of the machine that runs the host's MCP process.
2. Start the server in the host, and call the tool `graph`: the page opens beside the chat.
3. Say in the chat what you want to change.

What is read of a workspace is kept on disk, in `openknot-studio/reads` of the cache directory of the user (`$XDG_CACHE_HOME`, or `~/.cache`; `~/Library/Caches` on macOS, `%LOCALAPPDATA%` on Windows), so that it outlives the server: every chat has a server of its own. Each answer (the graph of a target, the containers of a Flow with their graphs, and what a plan reads) is kept with every path that it was read from and how each was, its size, its time and its inode. While they are the same the answer holds, and the page opens with it without reading the workspace. When one has changed the page draws the graph that it had and says that it updates it, reads the workspace, and draws the new one; a plan is never made on a graph that has changed. Another version of Studio, or of its compiler, does not use what this one kept. An answer that is not replaced for 30 days is removed (`keptReadsMs` of [`limits.ts`](src/limits.ts)), and the folder may be deleted at any time.

The process that reads the workspace is ended after 150 seconds with nothing to do (`analysisIdleMs` of [`limits.ts`](src/limits.ts)), to give its memory back, and the next request that what was kept does not answer reads the workspace again. So does the request that comes after the compiler of that process has ended, as when the system ends it for its memory. The answer to a request that takes long is preceded by progress notifications every 5 seconds when the host asked for them, so that a host that resets its wait on progress keeps waiting.

## Test

```sh
pnpm --filter @openknot-ts/studio test
```

The browser tests run the built page in a real browser against the `AppBridge` of `@modelcontextprotocol/ext-apps`. They use `/usr/bin/google-chrome`, or the Chrome executable in `CHROME_PATH`, and are skipped when there is neither.
