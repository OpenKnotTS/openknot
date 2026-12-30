import type { HttpMiddleware } from "../src/index.ts";
import { http, httpAccessLog, httpHandler, httpMiddleware, httpServer } from "../src/index.ts";
import type { LogRecord } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { RequestListener } from "node:http";
import { test } from "node:test";

test("each request is logged with its outcome, without its query or what an earlier middleware answered", async () => {
  const records: LogRecord[] = [];
  const recorded = unit({
    provides: logging,
    factory: () => ({ write: (record: LogRecord) => void records.push(record) }),
  });
  const probe = unit({
    provides: httpMiddleware,
    factory: (): HttpMiddleware => (request, response, next) => {
      if (request.url === "/livez") {
        response.end();
      } else {
        next();
      }
    },
  });
  const closed = Promise.withResolvers<void>();
  const client = new AbortController();
  const handler = unit({
    provides: httpHandler,
    factory: (): RequestListener => async (request, response) => {
      if (request.url === "/fails") {
        throw new Error("private failure");
      }
      if (request.url === "/aborted") {
        response.once("close", closed.resolve);
        client.abort();
        await once(response, "close");
        return;
      }
      response.writeHead(201).end();
    },
  });
  const app = await runApplication(
    defineApplication({ modules: [providePlugs([recorded, probe]), httpAccessLog, http, providePlugs([handler])] }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  const { url } = app.resolve(httpServer);
  await fetch(`${url}/livez`);
  await fetch(`${url}/roles?token=secret`, { method: "POST" });
  await fetch(`${url}/fails`);
  await assert.rejects(fetch(`${url}/aborted`, { signal: client.signal }));
  await closed.promise;
  await app.stop();

  const entries = records.filter(({ attributes }) => "path" in attributes);
  assert.deepEqual(
    entries.map(({ level, message, attributes: { durationMs, ...attributes } }) => {
      assert.equal(typeof durationMs, "number");
      return [level, message, attributes];
    }),
    [
      ["info", "POST /roles 201", { method: "POST", path: "/roles", status: 201 }],
      ["info", "GET /fails 500", { method: "GET", path: "/fails", status: 500 }],
      ["info", "GET /aborted 200", { method: "GET", path: "/aborted", status: 200, aborted: true }],
    ],
  );
});
