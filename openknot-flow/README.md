# @openknot-ts/flow

Application flow: command and query handlers, a Unit of Work with lifecycle hooks, guarded input ports, typed output ports and realtime contracts. Handlers call [Behavior](../openknot-behavior/README.md) operations, then persist and publish explicitly. The root entry imports no container; `@openknot-ts/flow/wire` adds `provideFlow()` and the DI integration.

```sh
pnpm build
pnpm --filter @openknot-ts/flow test
pnpm --filter @openknot-ts/flow example            # examples/inputs.ts: a scheduler and a listener
pnpm --filter @openknot-ts/flow example:handlers   # examples/handlers.ts
pnpm --filter @openknot-ts/flow example:uow        # examples/unit-of-work.ts
pnpm --filter @openknot-ts/flow example:publisher  # examples/publisher.ts
pnpm --filter @openknot-ts/flow example:topics     # examples/topics.ts
pnpm --filter @openknot-ts/flow example:trace      # examples/trace.ts
pnpm --filter @openknot-ts/flow exec node examples/role-data.ts
```

## Overview

| Kind | Primitives | Notes |
| --- | --- | --- |
| Handlers | `command`, `query` | Internal; called through `requirements`. |
| Inputs | `expose`, `listener`, `scheduler`, `topic`, `broadcast` | An application's `inputs`. Plugs and transports invoke them. |
| Outputs | `reader` (from Behavior), `writer`, `publisher` | Implemented by plugs. |
| Policies | `guard`, `hook`, `unitOfWork` | Internal dependencies. |

Every definition declares its types on the head, so it reads like a signature: `command<Input, Output>()({ ... })`, `query<Input, Output>()`, `guard<Input>()`, `hook<Input>()`, `listener<Input>()`, `expose<Input, Output>()`. Output is optional; requirements and errors are inferred. With nothing to declare, `query({ ... })` takes no input. Commands, queries, exposures, listeners, schedulers, guards and hooks accept an optional `tag`, such as `command<string>()({ tag: "role.rename", ... })`, which names their executions in logs and spans.

## Handlers

```ts
import { success } from "@openknot-ts/behavior";
import { command, expose, query } from "@openknot-ts/flow";

const getCount = query({
  requirements: { readCount },
  run: (_input, ctx) => success(ctx.readCount()),
});

const increment = command<number>()({
  requirements: { addCount, getCount },
  run: async (amount, ctx) => {
    ctx.addCount(amount);
    return ctx.getCount();
  },
});

const incrementEndpoint = expose({ handler: increment });
```

- A required handler is called directly: `ctx.handler(input, options?)`. Nested calls share the caller's scope and Unit of Work.
- `HandlerInput`, `HandlerOutput` and `HandlerErrors` extract a handler's contract. A command can take its input from an operation: `command<OperationInput<typeof renameRole>>()`.
- A command calls its operation and handles the output explicitly: `unchanged` returns `current` without writing or publishing; otherwise persist `next` (or delete `previous`) and publish the events.

## Outcome or throw

Authored code returns; plugs throw; Flow is where the two meet.

- **Authored code returns an Outcome.** Mutations, operations, commands, queries, guards, hooks and the `run` of exposures, listeners and schedulers end in `success(value)` or `failure(error)`. `failure(error)` is for what the author anticipates, and only those errors enter the inferred error union.
- **Plugs throw.** Readers, writers, publishers, topic and broadcast implementations, Unit of Work drivers and actor resolvers return data or throw, and never see an Outcome. A port call, `publish` included, throws the plug's own error back into the authored code that made it.
- **Flow converts in exactly two places.** A throw becomes a failed Outcome at the boundary of a Flow execution, classified once. An Outcome becomes a throw where an execution's result leaves Flow for a plug: an invoker or `subscribe` resolves with the value or rejects with the classified failure.
- **Behavior never converts.** A throw inside a mutation or operation stays a throw (`InternalBehaviorError`), and the Flow execution that called it converts it.
- **Logs and error reports read the classified failure; a span records the failure it ends with.** One rule covers every record, also one whose work throws, such as `publish`, and one made outside any execution, whose send classifies under a lifetime of its own: a defect goes to `error` with the error, and an expected or cancelled failure to `warn`. A `publish` span records the plug's own error as the send rethrows it, while its log record carries the classification, so a raw throw logs as `InternalFlowError`. If the caller's signal aborts during such a send, the send fails with that cancellation, as a port call inside a cancelled execution does. See the [failure table](#invokers) and the [execution logs](#actors-tracing-and-logging).

An Outcome is a result the caller must decide on; a throw means "stop this execution". Flow is the interceptor that decides rollback, hooks, logging and reporting, as in Spring, where the business return value and the runtime exception are separate and the transaction interceptor decides.

One failure, from a plug to a transport:

```text
plug throws → the port call rethrows into the handler → the handler does not catch
→ the execution boundary classifies it, once → the Unit of Work rolls back
→ the execution is logged and reported → the transport maps the rejection
```

## Inputs

### Exposures and guards

```ts
import { error, failure, success } from "@openknot-ts/behavior";
import { expose, guard } from "@openknot-ts/flow";

const RoleAccessDenied = error("RoleAccessDenied");

const canReadRoles = guard<{ readonly permissions: readonly string[] }>()({
  run: (input) => (input.permissions.includes("roles:read") ? success() : failure(RoleAccessDenied())),
});

const getRole = expose<{ readonly roleId: string }>()({
  requirements: { findRoleById },
  guards: { canReadRoles },
  run: async (input, ctx) => success(await ctx.findRoleById(input.roleId)),
});

const role = await app.resolve(getRole)({
  input: { roleId: "r1" },
  canReadRoles: { permissions: ["roles:read"] },
});
```

- A port that only forwards names its handler: `expose({ handler, guards?, view? })`, `listener({ handler })`, `scheduler({ handler, schedule })`. A port declares either `handler` or `requirements`/`run`.
- `expose({ handler: reader })` also takes a reader with at most one parameter: it runs as a query of `defaultUnitOfWork` that responds with what the reader returns.
- `view` is a query of the handler's Unit of Work whose input is the handler's output. It runs after the handler succeeds, in the same execution; its output is the response and its failure rolls back.
- `guards` is a named object of `guard()` definitions. Each returns `success()` or `failure(error)`; they run in key order and stop at the first failure, before the handler's dependencies are resolved.
- The request is `GuardRequest<I, G>` (`GuardInputs<G> & InputField<I>` with the execution options): `{ input, ...namedGuardInputs, signal?, actor?, propagation?, traceAttributes? }`. Guards are declared through `GuardOptions`, shared by exposures and subscriptions. A field whose input is `void` may be left out. Unknown fields are rejected, and the request must be a plain object; each own field is read once.
- Guard names cannot be `input`, `signal`, `actor`, `propagation` or `traceAttributes`.
- `expose.compose({ getRole, renameRole })` groups exposures for one transport plug; each member stays independent.

### Listeners and schedulers

```ts
const onRoleChanged = listener<RoleEvent>()({
  requirements: { updateRoleProjection },
  run: (event, ctx) => ctx.updateRoleProjection(event),
});

const expireInvitations = scheduler({
  schedule: { every: { minutes: 5 } },
  requirements: { expireInvitationsCommand },
  run: (_input, ctx) => ctx.expireInvitationsCommand({ asOf: ctx.trigger.scheduledAt }),
});
```

A plug brings work in by calling `invoke`:

```ts
const invitationsTimer = plug({
  port: expireInvitations,
  requirements: { timerEngine },
  bind: async ({ timerEngine, port, invoke, signal }) => {
    const registration = await timerEngine.register({
      schedule: port.schedule,
      signal,
      onTick: (scheduledAt) => invoke({ trigger: { scheduledAt } }),
    });

    return { release: () => registration.stop() };
  },
});
```

- Listener triggers carry optional `messageId` and one-based `attempt`; scheduler triggers carry `scheduledAt` (`Timestamp`, epoch milliseconds). Listeners and schedulers take no guards.
- A schedule is an interval (`{ every: { milliseconds?, seconds?, minutes?, hours?, days? } }`) or `{ cron, timeZone }`; the plug implements it. Flow bundles no timer, cron engine or broker: [`@openknot-ts/knot-scheduler`](../openknot-plugs/knot/knot-scheduler/README.md) runs each tick once across instances, over the application's database.
- Flow does not limit concurrent ticks; the driver decides whether a tick may start while another runs.
- `bind()` receives `port`, `invoke`, its requirements and a source-lifetime `signal`, and returns `{ release() }`. Sources start after shared resources and before startup tasks, and stop after hosts during shutdown, draining what they admitted.

### Invokers

Plugs and transports receive invokers that resolve with the value and reject with the classified failure (see [Outcome or throw](#outcome-or-throw)):

| Failure | Result |
| --- | --- |
| Returned authored failure | Retained with its identity, stack and cause |
| Cancellation of the execution's own signal | `InputCancelledError`; a port call that fails while the execution is cancelled throws the cancellation to its caller, whatever it failed with, a Unit of Work error included. The execution itself ends with `InputCancelledError`, unless a write already failed inside its Unit of Work (a read-only refusal, an overlapping write, a version mismatch): that failure stays its result |
| Classified error thrown again by nested work | Retained |
| A Flow error of another execution, via a plug | `InternalFlowError` with that error as cause, including writer and publisher calls through a plain unit and writer calls through a decorator; a plain unit's reader is not mapped, so its failure passes as it is |
| An error the Unit of Work itself raises around a writer call: a read-only refusal, an overlapping write, or outside a Unit of Work a commit listener's failure | `UnitOfWorkError` or `PostCommitError` as it is, also to a handler that catches it, unless the caller is cancelled; only the writer plug's own failure is classified as a plug's. Inside a Unit of Work a listener fails after the commit, when the writer call has returned: the execution ends with a `PostCommitError` |
| A typed error thrown by a plug, made with `error()`, such as a capability's own, from a port call (reader, writer or publisher) made by a handler, guard, hook, listener or scheduler (a hook a handler calls passes its plug's failure on to it, as a guard does), a plain unit's call of a writer or publisher its plug binds (its reader's typed error is any other throw), a `transactional()` publication's send, or a native subscription's admission | Retained with its identity, also when that execution's work rethrows it; it is not part of `FlowExecutionError`, so narrow it from `unknown` with its factory's `is()`. It is a defect, logged at `error` with the error and reported as unexpected, unless its factory declared it expected with `error(type, describe, { expected: true })`, as an anticipated outcome. The identity belongs to the execution whose port call threw it, and a nested execution's caller shares it. A port call by a `beforeCommit` hook that a plug fails vetoes the commit as a `UnitOfWorkError` with that error as cause, and a staged publication's send after the commit is a `PostCommitError` with that error as cause. A handler that catches an undeclared plug error and returns it with `failure(error)` still counts it as a defect, because the record follows the instance within that execution. A `beforeCommit` hook Flow runs shares the execution's plug-failure record, as a guard does: one that rethrows an instance a plug threw earlier in that execution is not wrapped as an internal failure, and the instance stays, as the cause of the `UnitOfWorkError` of the veto. `afterCommit` hooks run under the post-commit signal, so they share a record with the rest of the post-commit work under that signal: the other `afterCommit` hooks, the committed effects and the staged publications, whose failures join the `PostCommitError` unclassified |
| Any other throw, rejection or malformed Outcome, including a typed error that a handler, guard or hook throws on its own, also from a `beforeCommit` hook | `InternalFlowError` with the original cause |
| Invocation after intake closed | `InputUnavailableError` |

Flow errors are functional `error()` factories; narrow `FlowExecutionError` (which also includes an operation's `InternalBehaviorError`) with `switch (error.type)` and check values with `InputCancelledError.is(value)`. Thrown errors never join inferred unions; `HandlerErrors` and `GuardErrors` name what a transport should expect. Invoker types are `ExecutionInvoker` and `InputInvoker<typeof port>`; request options are `ExecutionOptions`.

An invoker logs every failure it rejects with (see [Execution logs](#actors-tracing-and-logging)), and the promise it returns is already handled: a plug awaits an invocation only to act on its result, as a broker's ack or reject, and its `catch` logs nothing again. Whatever fails before the plug calls `invoke`, such as decoding a message, never reached Flow; that code belongs to the plug, which logs its failure itself.

Each invocation opens a fresh scope. Flow checks cancellation before admission, between guards, before the handler and before every port call, so application code needs no checks; `ctx.signal` remains for native APIs. A supplied `signal` cancels the execution; each root execution's signal aborts when it completes.

## Outputs

```ts
import { deleted, reader } from "@openknot-ts/behavior";
import type { Deleted, Upserted } from "@openknot-ts/flow";
import { publisher, upserted, writer } from "@openknot-ts/flow";
import type {} from "@openknot-ts/flow/wire";
import { plug } from "@openknot-ts/wire";

const findRoleById = reader<(id: string) => Promise<Role | null>>();
const saveRole = writer<(role: Role) => Promise<Upserted<Role>>>();
const deleteRole = writer<(role: Role) => Promise<Deleted<Role>>>();
const roleEvents = publisher<RoleEvent>();

const roleWriters = plug({
  port: writer.compose({ saveRole, deleteRole }),
  requirements: { database },
  bind: ({ database }) => ({
    saveRole: async (role) => upserted(await database.roles.save(role)),
    deleteRole: async (role) => deleted(await database.roles.delete(role)),
  }),
});
```

- Readers and generic writers resolve to plain functions: `await ctx.saveRole(role)`. A publisher resolves to `{ publish(message, options?), publishNow(message, options?) }`.
- A plug takes one port or one `reader.compose`/`writer.compose`; `bind` returns one implementation per member. Separate plugs share resources through requirements.
- Bindings are built once per application while nothing they depend on is scoped or transient, otherwise once per scope.
- Plugs return data or throw; they never return Outcomes.
- A port supplied by an `override` or `unit({ provides })` is taken as given when a plain unit or a scope calls it: a writer's calls are not recorded or validated, and a publisher's are not staged. A handler, hook or guard stages an unmanaged publisher. A unit that forwards a plug-bound port keeps its behavior: a writer is recorded and validated, and a publication stages and sends as its own port. If a decorator made the publication a new object, the consumer stages it as an unmanaged publisher.

### Brokers

A publisher's plug returns one of two things from `bind`:

| `bind` returns | For | [`outbox()`](../openknot-capabilities/outbox/README.md) |
| --- | --- | --- |
| a function `(message, options) => …` | any way out: an event bus, an email, a log | refuses it |
| `{ send, connection }`, a `Broker` | a message broker, which confirms what it took | takes it |

```ts
const roleEventsPlug = plug({
  port: roleEvents,
  requirements: { client },
  bind: ({ client }) => ({
    connection: client.connection,
    send: async (event, { messageId, signal }) => {
      await client.publishAndConfirm("roles", event, { messageId, signal });
    },
  }),
});
```

Commands publish through both alike. A broker promises more, and whoever sends through it relies on that to forget a message:

- `send` resolves only once the broker has taken the message, and rejects when it refused it or when nobody can tell.
- `messageId` travels with the message, so a consumer recognises one that was sent twice. It is always given.
- When `signal` aborts and no answer can come any more, as without a connection, `send` rejects at once.
- `connection` is a `ConnectionWatch` from `@openknot-ts/wire`, which reports when the connection is lost and when it is back. A broker without a lasting one, as over HTTP, says `connection: undefined`.

Types cannot check these promises, so a package with a broker plug must run `brokerTests` from `@openknot-ts/flow/testing` against the real broker. The setup gives the plug, one whose messages the broker refuses, a consumer of its own and a way to cut the connection, as [RabbitMQ's](../openknot-plugs/rabbitmq/test/broker-contract.integration.ts) does. A plug's return type is `BrokerPlug<Message, Requirements>` from `/wire`, for a package that writes it out.

### Model writers

`writer(Model)` declares one writer whose resolved value has `upsert`, `upsertAll`, `delete` and `deleteAll`. A handler, hook or guard validates each upsert draft at the call; the plug validates what reaches it unless the call it runs directly inside, of the same writer, already checked that same object. A plain unit or scope checks only what reaches the plug. An in-place change to a draft that call already checked is not checked again, and neither is the state a mutation of a model with a schema returned: the schema produced it, and may not take its own output. Any other draft, such as a copy of that state, goes through the schema, so with a schema whose output is not valid input, write what the mutation returned. Invalid state is a defect in the execution: the call throws an `InternalFlowError` with the invariant's error as cause, and nothing reaches the plug; a Flow boundary the error crosses later may wrap it again. Deletes take stored state. The plug must have implementations for the model's capabilities at startup; its `bind` receives them as an ordered `capabilities` list of `{ capability, implementation }`. For a `writer.compose`, the list is keyed by model writer member. Use `writer<F>()` for non-model data such as metrics or projections.

```ts
const roles = writer(Role);
// `drizzleWriter` is a unit from the Drizzle writer plug, @openknot-ts/drizzle-writer.
const storage = plug({
  port: roles,
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) => drizzleWriter(roleTable, capabilities),
});
// In a command that requires roles and a Behavior operation:
const result = await ctx.renameRoleOp(input);
if (result.isError) return result;
const saved = await persist(result.value.output, ctx.roles);
```

`capabilities` is a tuple typed from the model (`CapabilityBindings<M>`); a storage plug that applies it must receive exactly the model's bindings, so one that drops them does not compile. Register an implementation of each capability the model declares, together with the plug that applies them; a storage plug library documents which, as the [Drizzle plugs](../openknot-plugs/drizzle/README.md) do. A missing implementation fails at startup. For a list, `persist` calls `upsertAll` and then `deleteAll`, skipping empty groups. Existing independent writers can still be supplied as `{ upsert, delete }`.

### Persistence results

`upserted(next)` returns `Upserted<State>` and Behavior's `deleted(previous)` returns `Deleted<Payload>`. The writer's author runs the query and checks its native result; Flow does not verify writes. `persist(output, { upsert, delete })` applies an operation output: `created`/`updated` upsert `next`, `deleted` deletes the full `previous`, `unchanged` writes nothing. A list of changes takes list writers such as `saveRoles(roles)`: one `upsert` call with every `next`, then one `delete` call with every `previous`, skipping a call with nothing to write. It returns the kept states in the list's order, without the deleted ones; the upsert writer returns one receipt per state, in order.

```ts
const result = await ctx.renameRoleOp(input);

if (result.isError) {
  return result;
}

const saved = await persist(result.value.output, { upsert: ctx.saveRole, delete: ctx.deleteRole });
```

### Managed receipts

A managed entity has an `entity` literal and a scalar `id`. Receipts of managed writers (single or arrays) join the Unit of Work's journal by `entity` + `id`; `latest(receipt)` returns the last one. Within a Unit of Work, overlapping writes of the same unversioned entity fail with a `UnitOfWorkError`; a decorator's call and the call it makes to its writer are one write, and outside a Unit of Work nothing overlaps. Versioned receipts are checked, inside a Unit of Work or not, against the versioned entity of the same `entity` + `id` that the call was given: an upsert returns `input.version + 1`, a deletion the input version. A mismatch throws a `TypeError` to the caller and ends the execution with an `InternalFlowError`. A writer that detects a lost update throws its own typed `error()`, which keeps its identity and rolls the Unit of Work back. A writer whose delete cascades returns a `deleted(state)` for every removed row.

`unitOfWorkChanges` from `/wire` tells read layers what a Unit of Work changed: `touched(result)`, `wrote(entity)`, `transaction()`, `afterCompletion(effect)` and `subscribe(listener)`. [`@openknot-ts/cache`](../openknot-capabilities/cache/README.md) and [`@openknot-ts/replication`](../openknot-capabilities/replication/README.md) use it.

## Unit of Work

Commands run `read-write` and queries `read-only` in `defaultUnitOfWork`, unless a handler declares `unitOfWork: anotherUow`. Nested calls join the same Unit of Work; a read-only one cannot be upgraded, and a nested failure marks it for rollback. A query therefore cannot require a command, a model writer or a writer that returns `Upserted` or `Deleted`: it does not compile. The runtime refuses a command and the receipts of managed entities wherever else a query reaches them, such as through a plain unit. A writer that persists nothing, such as a metric, stays available to it.

Without a binding, the default is a logical Unit of Work that stages work but has no storage transaction. Data access binds it with a plug, as [`@openknot-ts/drizzle-uow`](../openknot-plugs/drizzle/drizzle-uow/README.md) does:

```ts
plug({ port: defaultUnitOfWork, requirements: { transaction }, bind: ({ transaction }) => transaction });
```

```ts
const databaseUow = unitOfWork({ hooks: { afterCommit: [invalidate] } });

const change = command<Change>()({
  unitOfWork: databaseUow, // optional: otherwise the default
  requirements: { save, events },
  run: async (input, ctx) => {
    await ctx.save(input);
    ctx.uow.afterCommit(() => updateCache(input));
    await ctx.events.publish(input);
    return success();
  },
});
```

```text
run → beforeCommit → native commit → afterCommit hooks → read-layer changes → staged effects → publications → afterCompletion
```

- **Staging.** Inside a Unit of Work, `publish()` (publishers, topics, broadcasts) stages until commit; the outer call awaits delivery. `publishNow()` delivers at once and survives a later rollback. Rollback discards staged work. A decorator over a publishing port a plug binds runs at the call: what it publishes through `inner` or through another publishing port a plug binds stages, and what it sends by itself is outside the Unit of Work.
- **Deferred messages.** `publish(({ latest }) => message | undefined)` runs once after commit and effects, with the Unit of Work's receipts.
- **Hooks.** `hook<UowCommitted>()({ requirements?, run })` in the `beforeCommit`, `afterCommit`, `afterRollback` and `afterCompletion` slots. A beforeCommit failure vetoes the commit as a `UnitOfWorkError`.
- **After commit**, every hook and effect runs even when one fails, and publications are delivered in order up to the first failure. Any failure is a `PostCommitError` with `committed: true` and its `phase`: `effects`, `changes`, `publications` or `completion`.
- **Uncertain outcomes** are a `UnitOfWorkError` with `transactionStatus: "unknown"`.
- **After a rollback**, work the handler left running changes nothing: its writes and the commands it calls fail with a `UnitOfWorkError`, as its publications do. `afterRollback` and `afterCompletion` hooks may still write, and the commands they call run in a Unit of Work of their own.
- **Nothing is interrupted** once the transaction ends; staged deliveries receive no cancellation signal.

A native implementation supplies `transaction(work, options: UnitOfWorkOptions)`: it binds its session, calls `work` once, resolves with its value only after commit, and rejects with its rejection only after rollback.

## Realtime contracts

```ts
import { broadcast, topic } from "@openknot-ts/flow";

const roles = topic<`roles:${string}`, RoleEvent>()({ guards: { authenticated } });
const logs = broadcast<LogEvent>()({ guards: { authenticated } });

await ctx.roles.publish("roles:one", roleEvent);
await ctx.logs.publish(logEvent);

const stream = await roles.subscribe({ input: "roles:one", authenticated: ctx.token, signal });
```

- `subscribe()` runs the guards in a short scope, then returns the implementation's `AsyncIterable` unchanged; a refused admission rejects like an exposure.
- Keys may be any type, including structured values; the implementation owns encoding and equality.
- A plug implements both operations:

```ts
const delivery = plug({
  port: roles,
  requirements: { events },
  bind: ({ events }) => ({
    publish: (key, event) => {
      events.emit(key, event);
    },
    subscribe: async function* (key, { signal }) {
      for await (const [event] of on(events, key, { signal })) {
        yield event as RoleEvent;
      }
    },
  }),
});
```

- `subscribe` always receives a `signal` (`SubscriptionOptions`) that aborts when the caller cancels or the application starts stopping; the implementation ends its stream on it.
- Flow adds no buffer, replay, registry or fan-out. [`@openknot-ts/knot-pubsub`](../openknot-plugs/knot/knot-pubsub/README.md) is a local implementation.

## Actors, tracing and logging

- **Actor.** Pass `actor` on an input request; handlers, guards and hooks read `ctx.actor`, and nested work keeps it: `ctx.handler(input, options)` takes no actor, and nested work that is given another one some other way fails with an `InternalFlowError`. Type it once by augmenting `ExecutionTypes` with `readonly actor: AppActor`. Actors never propagate to publications or telemetry; put `createdBy` in events when needed.
- **Actor resolution.** `actorResolver({ requirements?, resolve(token, ctx) })` from `/wire` provides `executionActorResolver`, which transports consume, as [tRPC](../openknot-plugs/trpc/trpc-context/README.md) and [Auth0](../openknot-plugs/auth0/auth0-actor/README.md) do. A resolver that knows when its token ends tells it with `ctx.expiresAt(milliseconds)`, so that a transport can end a long connection with it.
- **Tracing.** Flow consumes `optional(trace)` from [`@openknot-ts/tracing`](../openknot-capabilities/tracing/README.md). Every input, handler, guard, hook, Unit of Work, publication and subscription admission becomes a span named `openknot.<kind>`, with the definition's `tag` as `openknot.execution.tag`; listener deliveries and scheduler ticks are roots. Requests carry a `propagation` carrier (`PropagationCarrier`) and `traceAttributes`; native bindings receive the implementation as `invoke.tracing` and `PublishOptions.tracing`. Add [`provideOpenTelemetry()`](../openknot-plugs/opentelemetry/opentelemetry-tracing/README.md), or bind `trace` yourself. Native plugs trace their own operations with `withTrace()` from `@openknot-ts/tracing`.
- **Logging.** Flow definitions declare `logger` from [`@openknot-ts/logging/wire`](../openknot-capabilities/logging/README.md) in their requirements and log through `ctx.logger`. It writes on the console, filtered by `LOG_LEVEL`, until a plug such as [`providePinoLogging()`](../openknot-plugs/pino/pino-logging/README.md) provides `logging`.
- **Error reporting.** Every failure that ends an input, refused requests included, goes once to the application's [error reporter](../openknot-capabilities/error-reporting/README.md) when one is bound, such as Sentry, while the execution's span is active. Without a bound reporter nothing is reported.
- **Execution logs.** Flow logs its own executions per kind: `LOG_LEVEL_EXPOSE`, `LOG_LEVEL_LISTENER`, `LOG_LEVEL_SCHEDULER`, `LOG_LEVEL_SUBSCRIBE`, `LOG_LEVEL_COMMAND`, `LOG_LEVEL_QUERY`, `LOG_LEVEL_GUARD`, `LOG_LEVEL_HOOK`, `LOG_LEVEL_UNIT_OF_WORK` or `LOG_LEVEL_PUBLISH`. No failure is silent: every execution starts at an input, so exposures and subscriptions default to `error`, since they return failures to a caller whose transport answers a defect without logging it (tRPC answers 500), and listeners and schedulers default to `warn`, since no caller receives their failures at all; the other kinds are off until set. `off` leaves a kind unlogged. An input also logs a request it refuses before any execution runs, `not admitted` while the application stops or `failed` for an invalid request, and the promise its `invoke` returns is already handled: a plug that does not await an invocation, as `void invoke(request)`, can neither crash the process with an unhandled rejection nor lose a failure, while one that awaits still receives it. `trace` and `debug` write `started` and the end, `info` the end (`succeeded` or `failed`), `warn` only failures, `error` only defects, which are Flow's and Behavior's internal failures (a raw throw becomes `InternalFlowError`), Unit of Work and post-commit failures, and the typed errors a plug threw that no factory declared expected; `fatal` writes nothing. An expected failure, whether returned or thrown by a plug (one its factory declared expected, or a cancellation), is written at `warn` with its `errorType`; a defect (a raw throw, an undeclared typed error or a Flow internal error), which an error reporter also receives as unexpected (an internal error, a failed commit or a failure after commit, such as a scope that fails to release), at `error` with the error. A kind's level replaces `LOG_LEVEL` for these records, so `LOG_LEVEL_COMMAND=debug` works with `LOG_LEVEL=info`. `LOG_DURATION=true` adds `durationMs`, measured with `performance.now()`. Records carry `kind` and `tag`, never inputs, outputs or actors; a kind that is off runs without a wrapper.

  ```text
  LOG_LEVEL_COMMAND=info LOG_DURATION=true
  2026-11-11 21:40:00.000 INFO  command role.rename succeeded  kind=command tag=role.rename durationMs=1.42
  ```

## Provision

An application lists its input ports, or their compositions, in `defineApplication({ inputs })`; everything they need is followed through requirements:

```ts
const application = defineApplication({
  inputs: [roleApi, onRoleChanged],
  modules: [roleStorage, roleEventsBus, http],
});
```

A package can also publish its ports as a ready module:

```ts
import { provideFlow } from "@openknot-ts/flow/wire";

// Leave the type inferred: it carries the graph the compile-time check reads.
export const flow = provideFlow([roleApi, onRoleChanged, roleReaders, roleWriters]);
```

| Direction | Ports |
| --- | --- |
| Input | `expose`, `listener`, `scheduler`, `topic`, `broadcast` |
| Output | `reader`, `writer`, `publisher` |

Sources are those ports, their compositions, native `unit()`s, namespaces and import loaders with literal specifiers. Handlers, guards, hooks and operations join through `requirements` and are rejected as sources. Plugs belong in `providePlugs()` modules. Input plugs in root modules start automatically; `includeOnly([])` suppresses them.

`transactional()` from `/wire` marks a publisher implementation whose publications are sent inside the transaction, at the end of beforeCommit, as [`@openknot-ts/outbox`](../openknot-capabilities/outbox/README.md) does.

The [quick-start](../example/quick-start/README.md) and [modular](../example/modular/README.md) examples use these primitives in one small application.
