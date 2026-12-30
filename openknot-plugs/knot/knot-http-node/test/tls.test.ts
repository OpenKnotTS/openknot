import { nodeHttpServer } from "../src/index.ts";
import { composeModule, defineApplication, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { Server, get } from "node:https";
import { connect } from "node:net";
import { text } from "node:stream/consumers";
import { test } from "node:test";

// Public, test-only TLS identity, trusted explicitly by the test clients.
const key = await readFile(new URL("./fixtures/localhost.key", import.meta.url));
const cert = await readFile(new URL("./fixtures/localhost.crt", import.meta.url));
const env = { PORT: "0" };

test(
  "tls from a requirement serves HTTPS and drains the admitted response completely",
  { timeout: 5_000 },
  async (t) => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const body = "x".repeat(4 * 1024 * 1024);
    const certificates = unit({ factory: () => ({ key, cert }) });
    const handler = unit({
      factory: (): RequestListener => async (_request, response) => {
        entered.resolve();
        await finish.promise;
        response.end(body);
      },
    });
    const server = nodeHttpServer({
      handler,
      requirements: { certificates },
      options: { keepAliveTimeout: 12_000 },
      tls: ({ certificates }) => certificates,
    });
    const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { server } })] }), {
      env,
      stopOn: [],
    });
    const { native, url } = app.resolve(server);
    assert.ok(native instanceof Server);
    assert.equal(native.keepAliveTimeout, 12_000);
    assert.match(url, /^https:\/\/127\.0\.0\.1:\d+$/);

    const response = once(get(url, { ca: cert }), "response");
    await entered.promise;
    const close = native.close;
    t.mock.method(native, "close", function (this: Server, callback?: (error?: Error) => void) {
      // The response finishes only after intake closes and the host marks it for draining.
      finish.resolve();
      return close.call(this, callback);
    });
    const stopping = app.stop();
    const [message] = await response;
    assert.equal(message.headers.connection, "close");
    assert.equal((await text(message)).length, body.length);
    await stopping;
  },
);

test("a client that never finishes its TLS handshake does not hold the stop", { timeout: 5_000 }, async () => {
  const handler = unit({ factory: (): RequestListener => (_request, response) => response.end() });
  const server = nodeHttpServer({ handler, tls: { key, cert } });
  const app = await runApplication(defineApplication({ modules: [composeModule({ providers: { server } })] }), {
    env,
    stopOn: [],
  });
  const { native, url } = app.resolve(server);
  const accepted = once(native, "connection");
  const client = connect(Number(new URL(url).port), "127.0.0.1");
  client.on("error", (error: NodeJS.ErrnoException) => assert.equal(error.code, "ECONNRESET"));
  await accepted;
  const closed = new Promise((resolve) => client.once("close", resolve));
  client.resume();
  await app.stop();
  await closed;
});
