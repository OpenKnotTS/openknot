import { logTrace } from "../src/index.ts";
import type { Event } from "@openknot-ts/behavior";
import { success } from "@openknot-ts/behavior";
import type { InputInvoker } from "@openknot-ts/flow";
import { command, expose, listener, publisher } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import type { LogRecord } from "@openknot-ts/logging";
import { logger, logging } from "@openknot-ts/logging/wire";
import { trace } from "@openknot-ts/tracing/wire";
import { defineApplication, plug, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

interface RoleRenamed extends Event<"RoleRenamed"> {
  readonly name: string;
}

/** An exposure whose command publishes an event, which a listener receives with the carrier alone, as from a broker. */
async function start() {
  const records: LogRecord[] = [];
  const recorded = unit({
    provides: logging,
    factory: () => ({ write: (record: LogRecord) => void records.push(record) }),
  });
  const events = publisher<RoleRenamed>();
  const rename = command<string>()({
    requirements: { events, logger },
    run: async (name, ctx) => {
      ctx.logger.info("renamed", { name });
      await ctx.events.publish({ type: "RoleRenamed", name });
      return success();
    },
  });
  const api = expose({ handler: rename });
  const audit = listener<RoleRenamed>()({
    requirements: { logger },
    run: ({ name }, ctx) => {
      ctx.logger.info("audited", { name });
      return success();
    },
  });
  let deliver: InputInvoker<typeof audit> | undefined;
  const carriers: unknown[] = [];
  const broker = providePlugs([
    plug({ port: audit, bind: ({ invoke }) => ((deliver = invoke), { release() {} }) }),
    plug({
      port: events,
      bind: () => async (event, options) => {
        carriers.push(options.propagation);
        await deliver!({ input: event, propagation: options.propagation });
      },
    }),
  ]);
  const app = await runApplication(
    defineApplication({ modules: [provideFlow([api, audit]), broker, recorded, logTrace] }),
    { env: {} },
  );
  const written = (name: string) => records.filter(({ attributes }) => attributes.name === name);
  return { app, invoke: app.resolve(api), records, carriers, written };
}

test("a request, what it publishes and who receives it log one traceId, and concurrent requests their own", async () => {
  const { app, invoke, records, written } = await start();
  try {
    await Promise.all([invoke({ input: "admin" }), invoke({ input: "guest" })]);
  } finally {
    await app.stop();
  }
  const traces = ["admin", "guest"].map((name) => {
    const [renamed, audited] = written(name);
    assert.deepEqual([renamed?.message, audited?.message], ["renamed", "audited"]);
    assert.match(String(renamed?.attributes.traceId), /^[\da-f]{32}$/);
    assert.match(String(renamed?.attributes.spanId), /^[\da-f]{16}$/);
    assert.equal(renamed?.attributes.traceId, audited?.attributes.traceId);
    assert.notEqual(renamed?.attributes.spanId, audited?.attributes.spanId);
    return renamed?.attributes.traceId;
  });
  assert.notEqual(traces[0], traces[1]);
  const lifecycle = records.filter(({ message }) => message.includes("application"));
  assert.ok(lifecycle.length > 0 && lifecycle.every(({ attributes }) => !("traceId" in attributes)));
});

test("an incoming traceparent is continued with its flags, and an invalid one starts a new trace", async () => {
  const { app, invoke, carriers, written } = await start();
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  try {
    await invoke({ input: "valid", propagation: { traceparent: `00-${traceId}-00f067aa0ba902b7-01` } });
    await invoke({ input: "zeros", propagation: { traceparent: `00-${"0".repeat(32)}-00f067aa0ba902b7-01` } });
    await invoke({ input: "malformed", propagation: { traceparent: `${traceId}` } });
  } finally {
    await app.stop();
  }
  assert.deepEqual(
    written("valid").map(({ attributes }) => attributes.traceId),
    [traceId, traceId],
  );
  assert.match((carriers[0] as { traceparent: string }).traceparent, new RegExp(`^00-${traceId}-[\\da-f]{16}-01$`));
  for (const name of ["zeros", "malformed"]) {
    const [renamed] = written(name);
    assert.match(String(renamed?.attributes.traceId), /^(?!0{32})[\da-f]{32}$/);
    assert.notEqual(renamed?.attributes.traceId, traceId);
  }
});

test("a root span leaves the active trace, and deferred work returns to the one it was bound in", async () => {
  const app = await runApplication(defineApplication({ modules: [logTrace] }));
  try {
    const tracing = app.resolve(trace);
    const active = () => Promise.resolve(tracing.correlation?.());
    assert.equal(tracing.capture(), undefined);
    const [outer, root, deferred] = await tracing.run(
      { name: "outer" },
      async () =>
        [await active(), await tracing.run({ name: "tick", root: true }, active), tracing.bind(active)] as const,
    );
    assert.notEqual(root?.traceId, outer?.traceId);
    assert.deepEqual(await tracing.run({ name: "other" }, deferred), outer);
  } finally {
    await app.stop();
  }
});
