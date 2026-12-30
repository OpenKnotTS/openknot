import { consoleLogging, createLogger, parseLogLevel } from "../src/index.ts";
import type { LogRecord, Logging } from "../src/index.ts";
import { logger, logging } from "../src/wire.ts";
import type { Tracing } from "@openknot-ts/tracing";
import { trace } from "@openknot-ts/tracing/wire";
import { composeModule, defineApplication, resource, runApplication, unit } from "@openknot-ts/wire";
import wirePackage from "@openknot-ts/wire/package.json" with { type: "json" };
import assert from "node:assert/strict";
import { test } from "node:test";
import { format, stripVTControlCharacters } from "node:util";

function recording(): Logging & { readonly records: LogRecord[] } {
  const records: LogRecord[] = [];
  return { records, write: (record) => void records.push(record) };
}

/** What the console prints for one call, without the colors of the terminal the tests run in. */
function printed(call: { readonly arguments: readonly unknown[] } | undefined): string {
  return stripVTControlCharacters(format(...(call?.arguments ?? [])));
}

test("records below the level are not written and children add their attributes", () => {
  const sink = recording();
  const log = createLogger(sink, { level: "info", attributes: { service: "roles" } });
  log.debug("hidden");
  log.child({ roleId: "r1" }).warn("renamed", { name: "admin" });
  assert.deepEqual(sink.records, [
    { level: "warn", message: "renamed", attributes: { service: "roles", roleId: "r1", name: "admin" } },
  ]);
  assert.ok(Object.isFrozen(sink.records[0]) && Object.isFrozen(sink.records[0]?.attributes));
});

test("levels are read from configuration, info by default", () => {
  assert.equal(parseLogLevel(undefined), "info");
  assert.equal(parseLogLevel(" DEBUG "), "debug");
  assert.equal(parseLogLevel("TRACE"), "trace");
  assert.equal(parseLogLevel("fatal"), "fatal");
  assert.throws(() => parseLogLevel("verbose"), /trace, debug, info, warn, error, fatal/);
});

test("a failing implementation never fails the caller and is reported", (t) => {
  const reported = t.mock.method(console, "error", () => {});
  const failure = new Error("disk full");
  const log = createLogger({
    write: () => {
      throw failure;
    },
  });
  assert.doesNotThrow(() => log.error("lost"));
  assert.deepEqual(
    reported.mock.calls.map(({ arguments: [, details] }) => details),
    [{ level: "error", message: "lost", error: failure }],
  );
});

test("a record whose asynchronous write rejects is reported, not left unhandled", async (t) => {
  const reported = t.mock.method(console, "error", () => {});
  const failure = new Error("disk full");
  createLogger({ write: async () => Promise.reject(failure) }).error("lost");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    reported.mock.calls.map(({ arguments: [, details] }) => details),
    [{ level: "error", message: "lost", error: failure }],
  );
});

test("the console writes trace without a stack and fatal on stderr", (t) => {
  const debug = t.mock.method(console, "debug", () => {});
  const error = t.mock.method(console, "error", () => {});
  const trace = t.mock.method(console, "trace", () => {});
  const log = createLogger(consoleLogging, { level: "trace" });
  log.trace("detail");
  log.fatal("down");
  assert.match(printed(debug.mock.calls[0]), / TRACE detail$/);
  assert.match(printed(error.mock.calls[0]), / FATAL down$/);
  assert.equal(trace.mock.callCount(), 0);
});

test("the console writes values beside the message, quoted when they are not one word", (t) => {
  const info = t.mock.method(console, "info", () => {});
  consoleLogging.write({ level: "info", message: "started", attributes: {} });
  consoleLogging.write({
    level: "info",
    message: "at 100%d",
    attributes: { port: 3000, url: "http://localhost/%d0", reason: 'two "words"\nand a line', none: undefined },
  });
  const [started, listening] = info.mock.calls.map(printed);
  assert.match(started ?? "", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} INFO  started$/);
  assert.equal(
    listening?.replace(/^\S+ \S+ /, ""),
    String.raw`INFO  at 100%d  port=3000 url=http://localhost/%d0 reason="two \"words\"\nand a line" none=undefined`,
  );
});

test("the console writes errors and objects below the line, as it inspects them", (t) => {
  const written = t.mock.method(console, "error", () => {});
  const error = new Error("refused", { cause: "offline" });
  consoleLogging.write({ level: "error", message: "failed", attributes: { error, kind: "listener", ids: [1, 2] } });
  const [line, name, stack, ...rest] = printed(written.mock.calls[0]).split("\n");
  assert.match(line ?? "", / ERROR failed  kind=listener$/);
  assert.equal(name, "  error: Error: refused");
  assert.match(stack ?? "", /^ +at /);
  assert.ok(rest.some((text) => text.includes("[cause]: 'offline'")));
  assert.equal(rest.at(-1), "  ids: [ 1, 2 ]");
});

test("the console colors only a terminal that shows colors", (t) => {
  const info = t.mock.method(console, "info", () => {});
  const original = Object.getOwnPropertyDescriptor(process.stdout, "hasColors");
  t.after(() =>
    original === undefined
      ? Reflect.deleteProperty(process.stdout, "hasColors")
      : Object.defineProperty(process.stdout, "hasColors", original),
  );
  for (const colors of [true, false]) {
    Object.defineProperty(process.stdout, "hasColors", { configurable: true, value: () => colors });
    consoleLogging.write({ level: "info", message: "ready", attributes: { port: 3000 } });
  }
  const [colored, plain] = info.mock.calls.map((call) => format(...call.arguments));
  assert.ok(colored?.endsWith(" \u001b[32mINFO \u001b[0m ready  \u001b[2mport=\u001b[0m3000"));
  assert.ok(plain?.endsWith(" INFO  ready  port=3000"));
});

test("logger writes on the console by default, follows LOG_LEVEL and a provided implementation replaces it", async (t) => {
  const debug = t.mock.method(console, "debug", () => {});
  const sink = recording();
  const provided = unit({ provides: logging, factory: () => sink });
  const consoleApp = await runApplication(defineApplication({ modules: [composeModule({ providers: { logger } })] }), {
    env: { LOG_LEVEL: "debug" },
  });
  const providedApp = await runApplication(
    defineApplication({ modules: [composeModule({ providers: { logger, provided } })] }),
    { env: {} },
  );
  try {
    consoleApp.resolve(logger).debug("from console");
    const started = sink.records.length;
    providedApp.resolve(logger).debug("filtered at info");
    providedApp.resolve(logger).info("from plug");
    assert.equal(debug.mock.callCount(), 1);
    assert.deepEqual(
      sink.records.slice(started).map(({ message }) => message),
      ["from plug"],
    );
  } finally {
    await Promise.all([consoleApp.stop(), providedApp.stop()]);
  }
});

test("with tracing bound, written records carry the active span's ids and filtered ones never ask for them", async () => {
  let asked = 0;
  let active: { readonly traceId: string; readonly spanId: string } | undefined;
  const tracing: Tracing = {
    run: (_span, work) => work(),
    capture: () => undefined,
    bind: (work) => work,
    correlation: () => (asked++, active),
  };
  const sink = recording();
  const provided = unit({ provides: logging, factory: () => sink });
  const traced = unit({ provides: trace, factory: () => tracing });
  const app = await runApplication(
    defineApplication({ modules: [composeModule({ providers: { logger, provided, traced } })] }),
    { env: { LOG_LEVEL: "warn" } },
  );
  try {
    const log = app.resolve(logger);
    log.warn("outside a span");
    active = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" };
    log.info("filtered");
    log.warn("inside a span", { spanId: "forged" });
  } finally {
    await app.stop();
  }
  assert.equal(asked, 2);
  assert.deepEqual(
    sink.records.map(({ message, attributes }) => ({ message, attributes })),
    [
      { message: "outside a span", attributes: {} },
      {
        message: "inside a span",
        attributes: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7" },
      },
    ],
  );
});

test("an invalid LOG_LEVEL stops the application from starting", async () => {
  await assert.rejects(
    runApplication(defineApplication({ modules: [composeModule({ providers: { logger } })] }), {
      env: { LOG_LEVEL: "loud" },
    }),
    /LOG_LEVEL/,
  );
});

test("an application that reaches the logger writes its start and stop through the application's implementation", async () => {
  const sink = recording();
  const provided = unit({ provides: logging, factory: () => sink });
  const controller = new AbortController();
  const app = await runApplication(defineApplication({ modules: [provided, logger] }), {
    env: {},
    signal: controller.signal,
  });
  controller.abort(new Error("Received SIGTERM."));
  await app.stopped;
  assert.deepEqual(
    sink.records.map(({ message }) => message.replace(/\d+\.\d{3} seconds$/, "N seconds")),
    [
      `OpenKnot v${wirePackage.version}`,
      "Starting application",
      "Application started in N seconds",
      "Stopping application: Received SIGTERM.",
      "Application stopped in N seconds",
    ],
  );
  assert.ok(sink.records.every(({ level, attributes }) => level === "info" && Object.keys(attributes).length === 0));
});

test("a failed startup and a failed stop are written with their errors", async () => {
  const sink = recording();
  const provided = unit({ provides: logging, factory: () => sink });
  const refused = new Error("connection refused");
  const unreachable = resource({ initialize: () => Promise.reject(refused) });
  await assert.rejects(
    runApplication(defineApplication({ modules: [provided, logger, unreachable] }), { env: {} }),
    refused,
  );
  const failed = sink.records.find(({ level }) => level === "fatal");
  assert.equal(failed?.message, "Application failed to start");
  assert.equal(failed?.attributes.error, refused);

  const unflushed = new Error("could not flush");
  const leaking = resource({ initialize: async () => ({ value: 1, release: () => Promise.reject(unflushed) }) });
  const app = await runApplication(defineApplication({ modules: [provided, logger, leaking] }), { env: {} });
  await assert.rejects(app.stop());
  const last = sink.records.at(-1);
  assert.ok(last?.attributes.error instanceof AggregateError);
  assert.match(`${last.level} ${last.message}`, /^error Application stopped with errors in /);
  assert.deepEqual(last.attributes.error.errors, [unflushed]);
});

test("the console writes the local time", (t) => {
  const info = t.mock.method(console, "info", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 0, 2, 3, 4, 5, 6) });
  consoleLogging.write({ level: "info", message: "started", attributes: {} });
  assert.equal(printed(info.mock.calls[0]), "2026-01-02 03:04:05.006 INFO  started");
});
