import { trpcContextFactory, trpcCookieAuthentication } from "../src/wire.ts";
import { actorResolver } from "@openknot-ts/flow/wire";
import { defineApplication, providePlugs, runApplication } from "@openknot-ts/wire";
import { initTRPC, TRPCError } from "@trpc/server";
import { createHTTPHandler } from "@trpc/server/adapters/standalone";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";

const page = "https://app.example.com";
const evil = "https://evil.example";

/** The procedures of an application whose users sign in with a cookie, and the tokens its resolver was asked about. */
async function application(env: Record<string, string> = {}) {
  const tokens: string[] = [];
  const identity = actorResolver({
    resolve: (token) => {
      tokens.push(token);
      return token === "good" ? { userId: "u1" } : undefined;
    },
  });
  const authentication = trpcCookieAuthentication("session");
  const app = await runApplication(
    defineApplication({ modules: [providePlugs([identity, authentication, trpcContextFactory])] }),
    { env, stopOn: [] },
  );
  const createContext = app.resolve(trpcContextFactory);
  const trpc = initTRPC.context<Awaited<ReturnType<typeof createContext>>>().create();
  const signedIn = trpc.procedure.use(app.resolve(authentication));
  const router = trpc.router({
    me: signedIn.query(({ ctx }) => ctx.actor),
    rename: signedIn.mutation(() => "renamed"),
  });
  return { app, createContext, router, tokens };
}

test("a cookie authenticates procedures over HTTP, and no mutation from a page of another origin", async () => {
  const { app, createContext, router, tokens } = await application({ HTTP_TRUSTED_ORIGINS: page });
  const server = createServer(createHTTPHandler({ router, createContext })).listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const status = async (path: string, headers: Record<string, string>) => {
    const init = path === "/rename" ? { method: "POST", body: "{}" } : {};
    const response = await fetch(url + path, { ...init, headers: { "content-type": "application/json", ...headers } });
    await response.body?.cancel();
    return response.status;
  };
  const cookie = "theme=dark; session=good";
  try {
    assert.equal(await status("/me", { cookie, origin: evil }), 200);
    assert.equal(await status("/me", {}), 401);
    assert.equal(await status("/me", { cookie: "session=bad" }), 401);
    assert.equal(await status("/rename", { cookie, origin: url }), 200);
    assert.equal(await status("/rename", { cookie, origin: page }), 200);
    assert.equal(await status("/rename", { cookie }), 200);
    assert.equal(await status("/rename", { cookie, origin: evil }), 403);
    // The page must be given a token to send it, which wins over the cookie.
    tokens.length = 0;
    assert.equal(await status("/rename", { cookie: "session=bad", authorization: "Bearer good", origin: evil }), 200);
    assert.equal(await status("/me", { cookie, authorization: "Bearer bad" }), 401);
    assert.deepEqual(tokens, ["good", "bad"]);
  } finally {
    server.close();
    server.closeAllConnections();
    await app.stop();
  }
});

test("a WebSocket's cookie counts only for the application's own pages, whatever it carries", async () => {
  const { app, createContext, router } = await application();
  const me = async (origin: string, token?: string) => {
    const ctx = await createContext({
      req: { method: "GET", headers: { host: "api.example.com", cookie: "session=good", origin } },
      info: {
        signal: new AbortController().signal,
        connectionParams: token === undefined ? null : { token },
        url: null,
      },
    });
    return router.createCaller(ctx).me();
  };
  try {
    assert.deepEqual(await me("https://api.example.com"), { userId: "u1" });
    await assert.rejects(me(evil), (error) => error instanceof TRPCError && error.code === "FORBIDDEN");
    assert.deepEqual(await me(evil, "good"), { userId: "u1" });
  } finally {
    await app.stop();
  }
});

test("a cookie needs a name that HTTP takes", () => {
  assert.throws(() => trpcCookieAuthentication("a b"), /requires the name of a cookie/);
});
