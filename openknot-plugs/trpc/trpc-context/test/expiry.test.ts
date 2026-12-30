import { createTrpcContext } from "../src/index.ts";
import type { ActorResolver } from "@openknot-ts/flow";
import assert from "node:assert/strict";
import { test } from "node:test";

const day = 86_400_000;
const lasting =
  (ms: number): ActorResolver<string> =>
  async (token, options) => {
    options?.expiresAt?.(Date.now() + ms);
    return token === "unknown" ? undefined : token;
  };

/** A context as tRPC's WebSocket adapter creates it, or its HTTP adapters when it has a URL. */
async function connect(url: URL | null = null, token = "alice") {
  const closed: unknown[][] = [];
  const connection = new AbortController();
  const ctx = await createTrpcContext()({
    req: { headers: url === null ? {} : { authorization: `Bearer ${token}` } },
    res: { close: (...args: unknown[]) => closed.push(args) },
    info: { signal: connection.signal, connectionParams: { token }, url },
  });
  return { ctx, closed, connection };
}

test("a WebSocket closes when its token ends, however far that is", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { ctx, closed } = await connect();
  assert.equal(await ctx.authenticate(lasting(30 * day)), "alice");
  t.mock.timers.tick(29 * day);
  assert.deepEqual(closed, []);
  t.mock.timers.tick(day);
  assert.deepEqual(closed, [[1008, "The credentials expired"]]);
});

test("nothing closes without an actor, over HTTP, or once the client left", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const refused = await connect(null, "unknown");
  await refused.ctx.authenticate(lasting(day));
  const http = await connect(new URL("http://localhost/me"));
  await http.ctx.authenticate(lasting(day));
  const left = await connect();
  await left.ctx.authenticate(lasting(day));
  left.connection.abort();
  t.mock.timers.tick(2 * day);
  assert.deepEqual([refused.closed, http.closed, left.closed], [[], [], []]);
});
