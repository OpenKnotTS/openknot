import { corsAnswer, headerOf, httpOriginConfig, isForged, parseCookies } from "../src/index.ts";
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

async function trusting(env: Record<string, string>) {
  const app = await runApplication(defineApplication({ modules: [providePlugs([httpOriginConfig])] }), {
    env,
    stopOn: [],
  });
  const { HTTP_TRUSTED_ORIGINS: origins } = app.resolve(httpOriginConfig);
  await app.stop();
  return origins;
}

test("trusted origins are named as a browser sends them", async () => {
  assert.deepEqual(await trusting({ HTTP_TRUSTED_ORIGINS: ` ${page}, http://localhost:5173,` }), [
    page,
    "http://localhost:5173",
  ]);
  assert.deepEqual(await trusting({}), []);
  for (const malformed of [`${page}/`, "app.example.com", "https://App.example.com", "*"]) {
    await assert.rejects(trusting({ HTTP_TRUSTED_ORIGINS: malformed }), /HTTP_TRUSTED_ORIGINS: must look like/);
  }
});

test("a write is forged when a browser sends it for a page of another origin that is not trusted", () => {
  const evil = "https://evil.example";
  for (const [forged, method, headers] of [
    [false, "GET", { origin: evil, "sec-fetch-site": "cross-site" }],
    [true, "POST", { origin: evil, "sec-fetch-site": "cross-site" }],
    [true, "POST", { origin: evil }],
    [true, undefined, { origin: evil }],
    [false, "POST", { origin: page, "sec-fetch-site": "same-site" }],
    [false, "POST", { origin: "https://api.example.com", "sec-fetch-site": "same-origin" }],
    [false, "POST", { origin: "https://api.example.com" }],
    [false, "POST", {}],
  ] as const) {
    for (const host of ["host", ":authority"]) {
      const header = headerOf({ [host]: "api.example.com", ...headers });
      assert.equal(isForged({ method, header }, [page]), forged, JSON.stringify([method, headers]));
    }
  }
});

test("the first cookie of a name wins, decoded when it can be", () => {
  assert.deepEqual(parseCookies("a=1; session=old%3B%20%C3%A9; session=other; bad=%; =x; y"), {
    a: "1",
    session: "old; é",
    bad: "%",
  });
  assert.deepEqual(parseCookies(undefined), {});
});
