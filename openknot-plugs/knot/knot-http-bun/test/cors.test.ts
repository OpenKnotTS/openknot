import { http, httpCors, httpHandler, httpServer, bunCorsMiddleware } from "../src/index.ts";
import type { CorsPolicy, HttpHandler } from "../src/index.ts";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import { test } from "bun:test";
import assert from "node:assert/strict";

const app = "https://app.example.com";
const handled: string[] = [];
const handler = unit({
  provides: httpHandler,
  factory: (): HttpHandler => (request) => {
    handled.push(request.method);
    return new Response("ok");
  },
});
const preflight = (origin: string) => ({
  method: "OPTIONS",
  headers: {
    origin,
    "access-control-request-method": "PATCH",
    "access-control-request-headers": "authorization,content-type",
  },
});
const corsHeaders = (response: Response) =>
  Object.fromEntries([...response.headers].filter(([name]) => name.startsWith("access-control-") || name === "vary"));

test("environment settings answer preflights and let only the named origins read responses", async () => {
  const running = await runApplication(defineApplication({ modules: [http, httpCors, providePlugs([handler])] }), {
    env: {
      PORT: "0",
      HTTP_CORS_ORIGINS: `${app}, http://localhost:5173`,
      HTTP_CORS_CREDENTIALS: "true",
      HTTP_CORS_EXPOSED_HEADERS: "x-total, etag",
      HTTP_CORS_MAX_AGE_SECONDS: "600",
    },
    stopOn: [],
  });
  const { url } = running.resolve(httpServer);
  try {
    handled.length = 0;
    const allowed = await fetch(url, preflight(app));
    assert.equal(allowed.status, 204);
    assert.deepEqual(corsHeaders(allowed), {
      "access-control-allow-origin": app,
      "access-control-allow-credentials": "true",
      "access-control-allow-methods": "PATCH",
      "access-control-allow-headers": "authorization,content-type",
      "access-control-max-age": "600",
      vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
    });
    const refused = await fetch(url, preflight("https://evil.example.com"));
    assert.equal(refused.status, 204);
    assert.deepEqual(corsHeaders(refused), {
      vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
    });
    assert.deepEqual(handled, []);

    assert.deepEqual(corsHeaders(await fetch(url, { headers: { origin: "http://localhost:5173" } })), {
      "access-control-allow-origin": "http://localhost:5173",
      "access-control-allow-credentials": "true",
      "access-control-expose-headers": "x-total, etag",
      vary: "Origin",
    });
    assert.deepEqual(corsHeaders(await fetch(url)), { vary: "Origin" });
    // Without the preflight headers it is a request of the application's own.
    await fetch(url, { method: "OPTIONS" });
    assert.deepEqual(handled, ["GET", "GET", "OPTIONS"]);
  } finally {
    await running.stop();
  }
});

test("a policy from a requirement replaces the environment and may open the host to every origin", async () => {
  const policy = unit({ factory: (): CorsPolicy => ({ origins: "*" }) });
  const cors = bunCorsMiddleware({ requirements: { policy }, policy: ({ policy }) => policy });
  const running = await runApplication(defineApplication({ modules: [http, providePlugs([cors, handler])] }), {
    env: { PORT: "0" },
    stopOn: [],
  });
  try {
    assert.deepEqual(corsHeaders(await fetch(running.resolve(httpServer).url, { headers: { origin: app } })), {
      "access-control-allow-origin": "*",
    });
  } finally {
    await running.stop();
  }
});

test("missing, malformed and unsafe policies stop startup", async () => {
  const application = defineApplication({ modules: [http, httpCors, providePlugs([handler])] });
  for (const [env, message] of [
    [{}, /HTTP_CORS_ORIGINS/],
    [{ HTTP_CORS_ORIGINS: " , " }, /HTTP_CORS_ORIGINS/],
    [{ HTTP_CORS_ORIGINS: app, HTTP_CORS_CREDENTIALS: "yes" }, /HTTP_CORS_CREDENTIALS/],
    [{ HTTP_CORS_ORIGINS: app, HTTP_CORS_MAX_AGE_SECONDS: "-1" }, /HTTP_CORS_MAX_AGE_SECONDS/],
    [{ HTTP_CORS_ORIGINS: `${app}/` }, /'https:\/\/app\.example\.com\/' must look like/],
    [{ HTTP_CORS_ORIGINS: "app.example.com" }, /must look like/],
    [{ HTTP_CORS_ORIGINS: "*", HTTP_CORS_CREDENTIALS: "true" }, /credentials needs named origins/],
  ] as const) {
    await assert.rejects(
      runApplication(application, { env: { PORT: "0", ...env }, stopOn: [] }).then((running) => running.stop()),
      message,
    );
  }
});
