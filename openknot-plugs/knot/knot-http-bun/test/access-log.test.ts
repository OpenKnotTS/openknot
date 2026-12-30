import type { HttpHandler, HttpMiddleware } from "../src/index.ts";
import { http, httpAccessLog, httpHandler, httpMiddleware, httpServer } from "../src/index.ts";
import type { LogRecord } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import { test } from "bun:test";
import assert from "node:assert/strict";

test("each request is logged with its outcome, without its query or what an earlier middleware answered", async () => {
  const records: LogRecord[] = [];
  const recorded = unit({
    provides: logging,
    factory: () => ({ write: (record: LogRecord) => void records.push(record) }),
  });
  const probe = unit({
    provides: httpMiddleware,
    factory: (): HttpMiddleware => (request, _server, next) =>
      new URL(request.url).pathname === "/livez" ? new Response("up") : next(),
  });
  const client = new AbortController();
  const answered = Promise.withResolvers<void>();
  const handler = unit({
    provides: httpHandler,
    factory: (): HttpHandler => async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/fails") {
        throw new Error("private failure");
      }
      if (path === "/aborted") {
        const aborted = new Promise((resolve) => request.signal.addEventListener("abort", resolve, { once: true }));
        client.abort();
        await aborted;
        answered.resolve();
      }
      return new Response(null, { status: 201 });
    },
  });
  const app = await runApplication(
    defineApplication({ modules: [providePlugs([recorded, probe]), httpAccessLog, http, providePlugs([handler])] }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  const { url } = app.resolve(httpServer);
  await fetch(new URL("/livez", url));
  await fetch(new URL("/roles?token=secret", url), { method: "POST" });
  assert.equal((await fetch(new URL("/fails", url))).status, 500);
  await assert.rejects(fetch(new URL("/aborted", url), { signal: client.signal }));
  await answered.promise;
  await app.stop();

  const entries = records.filter(({ attributes }) => "path" in attributes);
  assert.deepEqual(
    entries.map(({ level, message, attributes: { durationMs, ...attributes } }) => {
      assert.equal(typeof durationMs, "number");
      return [level, message, attributes];
    }),
    [
      ["info", "POST /roles 201", { method: "POST", path: "/roles", status: 201 }],
      ["info", "GET /fails failed", { method: "GET", path: "/fails", failed: true }],
      ["info", "GET /aborted 201", { method: "GET", path: "/aborted", status: 201, aborted: true }],
    ],
  );
});
