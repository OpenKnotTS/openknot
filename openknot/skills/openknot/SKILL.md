---
name: openknot
description: Use this skill before planning, adding, changing or reviewing a feature, business rule, permission, event, notification, job, query, report, endpoint, field, table or external service, and for a specification, requirements, user stories, a new module, or the question how to model, split or place something, in a project that uses OpenKnot, which means a package.json with an @openknot-ts dependency or code with defineApplication, command, operation or expose. Load it first, as soon as you see one of these, even for a one-line note and even when the request mentions neither OpenKnot nor a layer. Planning begins with decoupling the behavior, which finds the few clean paths that every requirement travels, then each part is placed in Behavior, Flow, plugs and container, the same for a create and an edit.
license: MIT
---

# From a business to an OpenKnot application

One procedure for whatever arrives: a specification, one sentence on a knot, a new application, an edit. **A** decouples the behavior, **B** writes the sheet, **C** places the parts, **D** makes create and edit the same, **E** plans on the graph and works in the code. Finish A before B and B before C.

## A. Decouple the behavior

Every plan begins here. Finish this check before writing the sheet or placing the parts.

1. **Set the cases.** Number the source statements and turn them into observable cases with a starting situation, an action or question, and an expected result. Mark anything implied or undecided. Before drawing a cut, choose one plausible nearby change for each critical boundary where business concerns could change independently. Use the same present cases and nearby changes for every cut you compare.
2. **Draw the cut.** Name what owns each fact, action and rule. For every shared abstraction, name the specific rule the current cases share. Similar names or data shapes are insufficient. Ask which concerns have independent reasons to change.
3. **Replay today first.** Show how the cut covers each present case. Keep every question whose answer would materially change the model pending, tied to the case and the definitions or rules it would change. Revisit the model when the same business decision appears in multiple mutations, or when one mutation takes separate paths for cases that could follow the same rule.
4. **Try the changes.** For each nearby change, name the definition or rule that would change and what stays valid. Ask what would need a workaround, another maintained path, a duplicated rule or synchronized facts. If a dependency remains, name the current requirement that forces it and the case that would fail if it were split. Revisit the cut if it couples independent concerns or adds a path the current rules do not require.
5. **Choose the smallest cut** that covers today's rules with clear ownership and clean paths. Use the nearby changes only to judge the cut. Build and plan for the current requirements.

Show the present cases and how each cut handles them, the effect of each nearby change, the shared rules and required dependencies, and the chosen cut with its pending questions.

## B. Write the sheet

The sheet holds business words only, and it lives in your proposal: afterwards the code is the source.

### 1. Kinds of statements

The first *yes* decides. A statement that seems to have two kinds was not split.

| | Ask | Yes: |
| --- | --- | --- |
| 1 | If clerks did this with paper, a telephone and a calendar, would the statement be pointless? | **aside** |
| 2 | Put another person in the same place, everything else equal: does the answer change, *and* could the papers of the thing not show afterwards that it was broken? | **permission** |
| 3 | Does somebody only want to know, *when he asks*, and nothing is different afterwards? | **question** |
| 4 | Can somebody break it, or be refused because of it? | **rule** |
| 5 | Does it happen only because something else happened, and nobody decides it again? | **consequence** |
| 6 | Is something different afterwards, or is somebody told? | **action**; note who starts it: a person, an outside party, or the clock |
| 7 | Does a value follow from other facts? | **calculation** |
| 8 | Otherwise it says what something is, carries or is called. | **fact** |

| Looks like | Is | Because |
| --- | --- | --- |
| "needs the approval of X" | a rule (it needs approval) and a permission (X gives it) | two claims; the approval itself is an action |
| "nobody approves his own request" | rule | the request names both people: its paper shows the breach |
| "only managers approve" | permission | the paper shows a name, not whether he was a manager |
| "A happens if B" | rule when A is refused without B; consequence when A follows B | stop B: is A refused, or just not due yet? |
| "X wants to hear of every Y" | consequence, not question | he is told when it happens, not when he asks |
| "customers are *late* when ..." | calculation, and a question if somebody wants the list | nothing is refused; a word is defined |

### 2. Things and lives

What the source says it has is a thing of the cut unless the source itself makes it a value *of* one thing, a calculation, a reference kept by somebody else, or a means (aside). Its silence never drops it: what is unclear is a pending question on its line. Nothing is added that no statement uses.

- Kinds of people are a thing, **Role**, only when the source names kinds that may do different things. That somebody does something is not a role.
- Being told is a thing, **Notification**, only when the source names who is told by whom or about what. That somebody reports or answers is not.
- What could be worked out again at any time from facts already kept is a calculation and is not kept. What must stay as agreed although its sources change is a fact, fixed by the action.

For each thing: `state | action, and who starts it | only if | next state`. A state exists only if some action is allowed in it and refused in another; otherwise it is a fact or a calculation. What the calendar alone decides is a calculation from a date and the present moment.

### 3. Rules

A rule has one owner. Cover everything but the candidate: *can the rule still be decided?* The first yes:

| Owner | Sees |
| --- | --- |
| **value** | one value or a few values of one thing |
| **thing** | all of one thing: its facts, parts and state |
| **thing and others** | the thing plus particular other things it names |
| **all of a kind** | how many there are, or whether another one exists |
| **outside** | only another party knows |

The last three couple and need the justification in step A.4. The present moment and who asks are handed in. A check sits at the action that the source refuses, not at an earlier one. *Must it be true of any one taken out of the archive?* Yes: **always**. No: **at** the action that it refuses. *Is a breach refused, or accepted and noted?* Must and only say refused; otherwise it is pending.

### 4. Together or later

For every action, list all changes it brings. For each pair ask the business:

1. Does the source say that one must not be without the other? **together**
2. May nobody ever see the first without the second? **together**
3. If the second never comes, is the first *wrong*, not merely unfinished or unannounced? **together**
4. Otherwise **later**, and write what is missing until then and who notices if it never comes.

A change at an outside party is never together with ours: it is asked **before**, told **later**, or comes back as an action of its own that the party starts.

### 5. Areas and aside

There is one area. A wall stands between two groups of things only if no action, rule, calculation or question needs facts of both sides, *and* the source names somebody else who decides the rules on the other side. An outside party is not an area: it is told or asked.

Aside: channel, storage, vendor, format, layout, speed, retries. List each with the statement it serves.

### 6. Pending questions

Ask only where two answers give two different sheets: a contradiction, a together that nobody decided, an action nobody is named for, a meaning that changes a thing. A missing amount, date or wording is a value to fill in. Write the question *on the line* it would change: `? question -> recommended answer; otherwise: the lines that change`. The line stands meanwhile with the recommendation, which keeps what the source names and the cut that passes A. A recommendation never adds a limit, a thing or a rule the source does not say: no "once each", no "at most".

### 7. Checks

- A business person can answer each rule with "right" or "wrong".
- Each fact and rule is there once; one changed sentence changes one line.
- Cross out every channel, store and program: no line loses its meaning.
- Every sentence leads to a line; every line leads to a sentence, an *implied* or a pending question.
- Every action is in a life or only tells; every state is reached and refuses something.
- Read the sheet once more against A.

## C. Place the parts

Each line of the sheet has one place. Nothing is decided again here; if a line fits no row, go back to A.

| Line of the sheet | Place |
| --- | --- |
| thing; its facts, values and parts | one `model` and its state |
| rule: value or thing, always | `invariants` of that model |
| each step of a life | one `mutation`, named by the action |
| rule: value or thing, at an action | in that `mutation`; a `now` it needs is an argument, from a `reader` that a plug answers |
| an action, for each thing it changes | one `operation` that calls the mutation and returns the change and its events; one output is of one model, so two models are two operations, the second given the first one's result |
| rule: thing and others | in that `operation`, through a `reader` for each question it asks |
| rule: all of a kind | in that `operation`, through a `reader`; *and* its plug decides two at the same moment (a constraint, a lock): never an extra thing, field or save |
| rule: outside, answer needed now | in that `operation`, through a `reader` that a plug answers |
| the refusal of a rule | one `error`, returned with `failure()` and mapped where a transport answers |
| calculation from one thing | `model` query |
| calculation from several things | in the `operation` or `query` that needs it |
| an action | one `command`: load, call its operations, persist, publish |
| what the action needs kept | one `writer(Model)` per model (`writer<F>()` when it is no model), applied with `persist` |
| changes together | the same command; both writers on the transaction that its `unitOfWork` binds |
| consequence later | a variant of `<Model>Event` from the operation, a `publisher`, a `listener` with a command of its own |
| telling a person | such a listener's command: makes the Notification (`operation`), saves it (`writer`), hands it to a `publisher` that a channel's plug implements |
| telling an outside party | such a listener's command, through a `publisher` or `writer<F>()` that a plug implements |
| started by a person or a calling party | one `expose` |
| started by a party's message | one `listener` |
| started by the clock | one `scheduler` |
| permission | `guard` on every `expose`, `topic` or `broadcast` it speaks of; what it looks up is a `reader`; "for himself" takes the person from `ctx.actor`, never from the input |
| question | one `query` with its `reader`s and `expose`; a single reader is exposed directly |
| question that stays open live | `topic` when it is about one key, else `broadcast` |
| the action's answer is more than its output | `view` on the `expose` |
| the same step around every action | `hook` in the `unitOfWork` |
| aside: channel, storage, vendor, format | `plug`, `resource`, `unit` |
| aside: a setting | `config`, in a plug |
| aside: retry, cache, metrics of a port | `decorate`, or a capability package |
| all inputs and the chosen implementations | `defineApplication` |

### The right primitive

**Look before you make.** Take the first that fits, and say in the proposal which one you took: a definition of the graph, a package of the workspace, a package of OpenKnot, a definition of your own. What OpenKnot has:

| Need | Package |
| --- | --- |
| one at a time across instances; sent once saved; handled once although delivered twice; two edits at once | `@openknot-ts/lock`, `@openknot-ts/outbox`, `@openknot-ts/inbox`, `@openknot-ts/versioning` |
| read faster; a copy in every instance | `@openknot-ts/cache`; `@openknot-ts/replication`, told of changes by `@openknot-ts/knot-broker` or `@openknot-ts/redis-replication` |
| logs, failures nobody receives, traces, health | `@openknot-ts/logging`, `@openknot-ts/error-reporting`, `@openknot-ts/tracing`, `@openknot-ts/health` |
| RabbitMQ, Redis, PostgreSQL | `@openknot-ts/rabbitmq`, `@openknot-ts/redis-client`, `@openknot-ts/postgres-client`, `@openknot-ts/drizzle-uow`, or `@openknot-ts/sql-uow` for plain SQL |
| delivery of a `topic` or `broadcast` | `@openknot-ts/knot-pubsub` in one instance, `@openknot-ts/knot-broker` or `@openknot-ts/redis-pubsub` across them |
| events to queues without a broker server | `@openknot-ts/knot-broker`, stored by `@openknot-ts/drizzle-broker` and `@openknot-ts/drizzle-outbox`, or `@openknot-ts/sql-broker` and `@openknot-ts/sql-outbox`; `@openknot-ts/drizzle-inbox` or `@openknot-ts/sql-inbox` for listeners that must not repeat |
| the ticks of a `scheduler`, each once across instances | `@openknot-ts/knot-scheduler`, stored by `@openknot-ts/drizzle-scheduler` or `@openknot-ts/sql-scheduler` |
| tRPC, REST, who calls | `@openknot-ts/trpc-router`, `@openknot-ts/knot-rest`, `@openknot-ts/auth0-actor` |

**Is a part needed?** Judge a part that exists, and a question about one, as if you made it today. Read the README and the `src` of the OpenKnot package for its need, and put two paths side by side: the one in the code, and the shortest one from what OpenKnot already gives. What the second path does without is not needed, and that is the answer, with the path that replaces it. What stays names the current requirement that OpenKnot does not cover. That the application does not start without a part says that it is wired, not that it is needed.

**A primitive is chosen by what it does, not by what is shortest to write.** Each of these compiles and is wrong, because the graph, the lifecycle or the validation no longer sees it:

| Instead of | Write |
| --- | --- |
| a `unit`, `resource` or `plug` that receives a message, a tick or a call and does the work | a `listener`, `scheduler` or `expose` with a `command` or `query` as its handler; its `plug` only subscribes, decodes and calls `invoke` |
| an event that is a string, a `tag` or a message without a type | `interface RoleRenamed extends Event<"RoleRenamed">` in the union `RoleEvent`, which the `operation`, the `publisher<RoleEvent>` and the `listener<RoleEvent>` all name; a `tag` only names an execution in the logs and joins nothing |
| another party's message taken for an event of ours, or its names and format in Flow | a `listener` that takes the input of its command; the schema of the `plug` turns their message into it |
| `process.env`, variables parsed in the composition, or a setting given as an argument, `mailPlug(env.HOST)` | a `config` beside the `plug` or `resource` that requires it; the composition only lists definitions |
| a `unit` that opens a client, a pool or a consumer, or loads it on first use | a `resource`, which opens in `initialize` and closes in `release`; a `unit` only computes a value from others, synchronously |
| a fact kept in a `Map` of a `unit` | a `reader` and a `writer`; their plug may keep it in memory when a restart may forget it |
| a client, a driver or an SDK in the `requirements` of Flow | a `reader`, `writer` or `publisher`, named by the business and not by the vendor |

A setting that a library takes while it is defined is no reason to read the environment early: look for the form that takes it from `config`. `rabbitTopology({ requirements: { queues }, declare: ({ queues }) => ... })` declares exchanges, queues and routes from it, and its bindings select with `({ queues }) => ...`. When the library has no such form, that is a `?` for the user.

**Areas.** OpenKnot has no construct for an area and modules do not isolate. An area is a folder inside `behavior`, `flow` and `plugs`, or packages of its own; only a package's `exports` keep others out. Between areas: a fact is an event and the other side's listener; a question is a `reader` declared by the side that asks; a thing is its id. No area imports another's models, operations or handlers.

**What the compiler does not see.** An operation accepts only readers, operations and `logger`. Flow's `requirements` accept anything: a raw database there bypasses the Unit of Work. A `query` cannot require a command or a writer that persists, but it can publish, and it can write through a plain unit or a writer that returns no receipt, and that takes effect. A guard runs outside the Unit of Work and only on the exposure that names it: listeners, schedulers and other handlers of the same command are not guarded. An inline `run` of an `expose`, `listener` or `scheduler` has no Unit of Work. Plugs throw and never return an `Outcome`. A port missing from `inputs` may still run when a router or plug reaches it: list it. Every port and operation is scoped, whatever its plug needs, and a `unit`, a `resource` and an `actorResolver()` are built once: one that requires a `reader` compiles, and the application stops at startup with *shorter lifetime*. It requires an `expose` of the reader, which opens an execution for each call, and `inputs` lists it.

Read [references/guarantees.md](references/guarantees.md) for every *later*, *outside* and *all of a kind*: what is lost, repeated or raced.

## D. Create and edit are one

1. **Sheet of what exists.** Create: empty. Edit: read the parts the request touches, and what is together with them, back through the table of C from right to left. Start with the selected Flow or Behavior. Follow relations to handlers, operations, models and ports, and each event to its listeners. A declaration can exist without activation; wiring it into a container is a Container-level change. Say each definition in one business sentence. A graph that is given as a list (`blueprint_read`) has one line for each node: its reference (`#12`), its kind and name, where it is (`@file:line`), what it takes and gives (`input="…" output="…"`), and each relation that it has with the references of what it leads to (`models:#3,#4`). `"Not wired"` or `"Unused"` after its place says that nothing in the target wires it: reuse that node rather than adding a twin. A knot of the plan also has `new`, `modify`, `rename` (its name is all that changes), `remove` or `stale` (the code no longer has its node: remove the knot, or decide it again) after its reference, `=>` and the new name after its name when it gets one, what changes in quotes, and `+` or `-` before a relation that comes or goes. A kind, a name or a relation that is not a plain word is written as a JSON string. A reference names its node wherever the plan names it: in a decision, a link, a flow. For an internal declaration, use `{"status":"modify","identities":["<identity from the finding>"],"does":"Describe what changes in the declaration."}`. Copy the exact identity from the correction finding.
2. **Decouple** the old statements and the new ones together. Treat the request as a current requirement. Check the existing cut against the present cases and nearby changes in A. If it needs a new path or coupling, show which current rule requires it or propose a cleaner cut and show what the change costs.
3. **Place** old and new sheet. The difference between the two placements is the change, nothing else. The proposal gives a part that changes whole, as it is after the change: every relation it keeps and none that it loses; a relation that no line of the new sheet explains is gone, as a part that no line explains is removed.

### Proposal

```text
Cut          present cases, replay for each cut, nearby changes, shared rules and required dependencies, chosen cut
Sheet        the lines that are new, changed or gone (with sentence numbers), each with its `?`
Add          <layer> <primitive> <name>   <- line
Change       <layer> <primitive> <name>   <- line
Remove       <layer> <primitive> <name>   <- line
Guards       unchanged, or <exposure>: before -> after
Together     what one command saves
Later        what follows, and what is seen until then
Pending      every `?` again, numbered
```

A changed, replaced or removed guard needs an explicit yes; a new restriction is a guard beside the others. An error that becomes reachable is mapped where the transport answers: tRPC gives 500 for an unmapped one.

## E. Work in the code

**Change no file before the proposal is approved**, unless the user said to implement directly.

Names, folders and APIs: as the application has them; look APIs up in `node_modules/@openknot-ts/<name>/README.md` and `src/` (behind `@openknot-ts/core`, next to its `realpath`). Say that a package does not exist only after you searched the workspace and `node_modules/@openknot-ts` by what it does, not by one name.

The worked example is [references/example.md](references/example.md).

Code that the sheet cannot explain is a finding, not a precedent and not your job: a rule in a command, router, plug or constraint alone; a permission outside a guard; a flag that repeats a calculation; an optional fact with two branches; two writes that belong together in two commands; a rule with two owners. Show it with your recommendation. Change it only when the requested line has to live there. When you work in the code, the proposal of D has one more line, before `Pending`:

```text
Findings     code that contradicts the sheet, with a recommendation
```

### Plan on the graph

When the chat has the tools of OpenKnot Studio (`blueprint_read`), the open graph shows the plan, and each decision goes there as soon as it is made. Without them, the proposal of D is the plan.

Give every tool of the graph `directory`, the absolute path of the folder that you work in (the root of the project, or of its worktree), and those of the plan `planId`, the plan of this chat, from the moment that a tool answers with it. When the user wants the graph, open it with `graph` and pass on the `planId` that it answers with: that page follows this plan alone, so a decision without it is not seen there.

1. **Read** with `blueprint_read`: the whole graph once, then with `around` for what you touch. Do A and B in the chat. It tells the plans of the folder that are not done: when the request goes on with one, open `graph` with its `planId`.
2. **One layer after the other**: Behavior and Flow, then Plugs, then Composition. `blueprint_plan_submit` takes what is decided and answers with each layer and what it lacks. A new knot says its contract, the types that it takes and gives, and a knot that exists says only what changes. `{"status":"keep","identities":["#12"]}` takes the change of a node, or of an internal declaration, back out of the plan. To begin again on the code as it is now, also while the plan is being implemented, read with `fresh` and submit with `fresh`: what the plan had is dropped.
3. **Stop at the layer with an open decision.** Give the question to `questions`, with its layer and your recommendation, and say in the chat what is missing and that the later layers are not planned yet. A layer that lacks something is not finished, and what the user would have to decide is not decided by you.
4. **Show** with `blueprint_show` when you explain how something runs or what changes in a flow: a step for each knot in the order that it runs, with what happens there and why, in one or two sentences, and the `graph` that `blueprint_read` gave, as for the decisions. One knot, or a list, needs no flow.
5. The graph already has *Add*, *Change* and *Remove*: the chat says the cut, the guards, what comes together or later, and what is pending.

### Implement and verify

The user's word to go on is the approval. The order is **wire -> code -> test -> graph review**, and a step that has no work is skipped.

| Step | What you do | Done when |
| --- | --- | --- |
| **wire** | `blueprint_plan_start`, then every declaration with its contract, its links and its place in the composition. A body that is not written yet throws `new Error("Not implemented: <name of its knot>")`: the graph tells by it which knots are left. | the typecheck passes and `blueprint_plan_compare` with `wire` agrees |
| **code** | The bodies and their tests. Each depends on the contracts alone, so write them side by side, until no placeholder is left: by subagents when you have them and the work is large, each on files of its own, with the contracts of its knots and the lines of the sheet. | every body is written |
| **test** | The typecheck and the tests of the project, once, for all of it. | they pass |
| **graph review** | `blueprint_plan_compare` with `end`: the final graph and its contracts are those that were agreed. It reviews no code. | it agrees |

- The contracts are locked at *wire*. A body that needs another one is a change of the plan: stop, say why, and submit it.
- Correct what is missing, unexpected or in conflict. Tell the user of the guards that changed, of the code that changed outside the knots, and of what could not be read of the changed source (`problems`).
- *Only the Flow*, or any part of the layers: `blueprint_plan_start` with `through`. The rest stays pending: say so, and do not call the plan finished.
- When several chats write at the same time, each works in a Git worktree of its own. A plan that was made in another folder keeps that `directory`, and `blueprint_plan_start` takes the path of the worktree as `worktree`, and again the path of the folder that has the code once the worktree is gone.
- Without Studio the steps are the same, and you compare the diff with the proposal: every definition in one is in the other. `describeApplication(application)` lists definitions and `problems` without starting anything.

Each definition has 1 to 3 lines of JSDoc in the words of the sheet. Test rules and actions without infrastructure as in [references/testing.md](references/testing.md). Before the graph review, read the diff once more against [the right primitive](#the-right-primitive): nothing in it is of the left column.
