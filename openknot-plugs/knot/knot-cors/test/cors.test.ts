import { corsAnswer } from "../src/index.ts";
import type { CorsPolicy } from "../src/index.ts";
import { defineApplication, providePlugs, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

const page = "https://app.example.com";

async function answering(policy: CorsPolicy) {
  const answer = corsAnswer({ policy: () => policy });
  const app = await runApplication(defineApplication({ modules: [providePlugs([answer])] }), { stopOn: [] });
  const resolved = app.resolve(answer);
  await app.stop();
  return (method: string, headers: Record<string, string> = {}) =>
    resolved({ method, header: (name) => headers[name] ?? null });
}

test("a named origin may read a response, and a preflight's request is allowed for it alone", async () => {
  const answer = await answering({ origins: [page], credentials: true, exposedHeaders: ["etag"], maxAgeSeconds: 0 });
  const preflight = {
    "access-control-request-method": "PATCH",
    "access-control-request-headers": "content-type",
  };
  const varies = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers";

  assert.deepEqual(answer("GET", { origin: page }), {
    preflight: false,
    vary: "Origin",
    headers: {
      "access-control-allow-origin": page,
      "access-control-allow-credentials": "true",
      "access-control-expose-headers": "etag",
    },
  });
  assert.deepEqual(answer("OPTIONS", { origin: page, ...preflight }), {
    preflight: true,
    vary: varies,
    headers: {
      "access-control-allow-origin": page,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "PATCH",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "0",
    },
  });
  assert.deepEqual(answer("OPTIONS", { origin: "https://evil.example.com", ...preflight }), {
    preflight: true,
    vary: varies,
    headers: {},
  });
  assert.deepEqual(answer("GET"), { preflight: false, vary: "Origin", headers: {} });
});

test("every origin gets the same answer, which varies on nothing", async () => {
  const answer = await answering({ origins: "*" });
  assert.deepEqual(answer("GET", { origin: page }), {
    preflight: false,
    vary: undefined,
    headers: { "access-control-allow-origin": "*" },
  });
});
