import type { HttpUpgrade } from "../src/index.ts";
import { http, httpHandler, httpServer, httpUpgrade, nodeHttpServer } from "../src/index.ts";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, RequestListener } from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import { test } from "node:test";

const options = { env: { PORT: "0" }, stopOn: [] };
const handler = unit({
  provides: httpHandler,
  factory: (): RequestListener => (request, response) => response.end(`request ${request.url}`),
});

const handshake = (path: string) =>
  `GET ${path} HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`;

/** The WebSocket opening handshake, which a server such as `ws` answers in an application. */
function accept(request: IncomingMessage, socket: Duplex): void {
  const key = createHash("sha1")
    .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`,
  );
}

test("a listed upgrade takes its own path and says goodbye to its clients as the host stops", async () => {
  const sockets = new Set<Duplex>();
  const upgrade = unit({
    provides: httpUpgrade,
    factory: (): HttpUpgrade => ({
      path: "/socket",
      upgrade(request, socket) {
        accept(request, socket);
        sockets.add(socket);
      },
      async close() {
        await Promise.all(
          [...sockets].map(async (socket) => {
            const closed = once(socket.resume(), "close");
            // A close frame with 1001, going away; the client answers with its own.
            socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe9]));
            await closed;
          }),
        );
      },
    }),
  });
  const app = await runApplication(defineApplication({ modules: [http, providePlugs([handler, upgrade])] }), options);
  const { url } = app.resolve(httpServer);
  const client = new WebSocket(`${url.replace("http:", "ws:")}/socket?room=1`);
  await new Promise((resolve, reject) => {
    client.onopen = resolve;
    client.onerror = () => reject(new Error("WebSocket failed"));
  });
  const closed = new Promise<number>((resolve) => (client.onclose = ({ code }) => resolve(code)));

  const other = connect(Number(new URL(url).port), "127.0.0.1");
  other.write(handshake("/other"));
  assert.match(String((await once(other, "data"))[0]), /^HTTP\/1\.1 200 OK[^]*request \/other/);

  await app.stop();
  assert.equal(await closed, 1001);
});

test("an upgrade that fails is reported and closes only its own connection", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const failures = [new Error("throws"), new Error("rejects"), new Error("close")];
  const reports: ErrorReport[] = [];
  const reporter = unit({ provides: errorReporter, factory: () => (report: ErrorReport) => reports.push(report) });
  const throwing = unit({
    provides: httpUpgrade,
    factory: (): HttpUpgrade => ({
      path: "/throws",
      upgrade() {
        throw failures[0];
      },
      close() {
        throw failures[2];
      },
    }),
  });
  const rejecting = unit({
    provides: httpUpgrade,
    factory: (): HttpUpgrade => ({ path: "/rejects", upgrade: () => Promise.reject(failures[1]), close() {} }),
  });
  const app = await runApplication(
    defineApplication({ modules: [http, providePlugs([handler, throwing, rejecting, reporter])] }),
    options,
  );
  const { url } = app.resolve(httpServer);
  for (const path of ["/throws", "/rejects"]) {
    const client = connect(Number(new URL(url).port), "127.0.0.1");
    const closed = once(client, "close");
    client.resume().write(handshake(path));
    await closed;
  }
  assert.equal(await (await fetch(`${url}/healthy`)).text(), "request /healthy");
  await app.stop();
  assert.deepEqual(
    reports.map(({ error, source }) => [error, source]),
    failures.map((failure) => [failure, "openknot.http"]),
  );
});

test("a connection its protocol leaves open does not hold the stop", { timeout: 5_000 }, async () => {
  const server = nodeHttpServer({ handler });
  const app = await runApplication(defineApplication({ modules: [providePlugs([server])] }), options);
  const { native, url } = app.resolve(server);
  // An adapter attached to the native server, without a contract the host could close it by.
  native.on("upgrade", accept);
  const client = connect(Number(new URL(url).port), "127.0.0.1");
  client.on("error", (error: NodeJS.ErrnoException) => assert.equal(error.code, "ECONNRESET"));
  client.write(handshake("/native"));
  assert.match(String((await once(client, "data"))[0]), /^HTTP\/1\.1 101 /);
  const closed = new Promise((resolve) => client.once("close", resolve));
  await app.stop();
  await closed;
});

test("an ambiguous or relative upgrade path stops startup", async () => {
  const upgrade = (path: string) =>
    unit({ provides: httpUpgrade, factory: (): HttpUpgrade => ({ path, upgrade() {}, close() {} }) });
  await assert.rejects(
    runApplication(
      defineApplication({ modules: [http, providePlugs([handler, upgrade("/a"), upgrade("/a")])] }),
      options,
    ),
    /Two HTTP upgrades take the path '\/a'/,
  );
  await assert.rejects(
    runApplication(defineApplication({ modules: [http, providePlugs([handler, upgrade("a")])] }), options),
    /'a' must start with \//,
  );
});
