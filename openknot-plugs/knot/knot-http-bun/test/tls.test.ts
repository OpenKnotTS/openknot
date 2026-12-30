import type { HttpHandler } from "../src/index.ts";
import { bunHttpServer } from "../src/index.ts";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

// Public, test-only TLS identity, trusted explicitly by the test client.
const fixture = (name: string) => Bun.file(fileURLToPath(new URL(`./fixtures/localhost.${name}`, import.meta.url)));

test("native tls from a requirement serves HTTPS", async () => {
  const certificates = unit({ factory: () => ({ key: fixture("key"), cert: fixture("crt") }) });
  const handler = unit({ factory: (): HttpHandler => () => new Response("secure") });
  const host = bunHttpServer({
    handler,
    requirements: { certificates },
    options: ({ certificates }) => ({ port: 0, hostname: "127.0.0.1", tls: certificates }),
  });
  const app = await runApplication(defineApplication({ modules: [providePlugs([host])] }), { env: {}, stopOn: [] });
  try {
    const { url } = app.resolve(host);
    assert.match(url, /^https:\/\/127\.0\.0\.1:\d+\/$/);
    const response = await fetch(url, { tls: { ca: fixture("crt") } });
    assert.equal(await response.text(), "secure");
  } finally {
    await app.stop();
  }
});
