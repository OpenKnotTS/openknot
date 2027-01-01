import { readJsonBody } from "../src/body.ts";
import type { RestRequest, RestResponse } from "../src/index.ts";
import { RestBodyError, restRouter, restRoutes } from "../src/index.ts";
import { restFailure, restHeaders } from "../src/router.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import { ActorAuthenticationError, command, expose, guard, query, writer } from "@openknot-ts/flow";
import { actorResolver } from "@openknot-ts/flow/wire";
import type { TraceSpan, Tracing } from "@openknot-ts/tracing";
import { trace } from "@openknot-ts/tracing/wire";
import type { Definition } from "@openknot-ts/wire";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";

async function rejection(attempt: Promise<unknown>): Promise<unknown> {
  try {
    await attempt;
  } catch (failed) {
    return failed;
  }
  return assert.fail("Expected a rejection.");
}
import { z } from "zod";

const RoleNameTaken = error("RoleNameTaken", (role: string) => ({ message: `Role ${role} exists`, role }));
const AccessDenied = error("AccessDenied");
/** A capability's own failure: a plug throws it, and no exposure declares it. */
const WriteConflict = error("WriteConflict", (id: string) => ({ message: `Write conflict on ${id}`, id }));
const WriteRefused = error("WriteRefused");
/** Plugs may name their own errors like the framework's; the framework still answers only its own. */
const LookalikeInput = error("InvalidInput", (message: string) => ({ message, issues: ["internal detail"] }));
const LookalikeBody = error("RestBodyError", (message: string) => ({ message, status: 413 }));
const access = guard<string | undefined>()({
  run: (token) => (token === "allow" ? success() : failure(AccessDenied())),
});
const saveRole = writer<(role: { readonly id: string; readonly name: string }) => Promise<void>>();

const createRole = expose({
  handler: command<
    { readonly name: string },
    { readonly id: string; readonly name: string; readonly actor: unknown }
  >()({
    run: (input, ctx) => {
      if (input.name === "taken") {
        return failure(RoleNameTaken(input.name));
      }
      if (input.name === "explode") {
        throw new Error("database password in a message");
      }
      return success({ id: "r1", name: input.name, actor: ctx.actor });
    },
  }),
  guards: { access },
});
const getRole = expose({
  handler: query<{ readonly id: string; readonly verbose?: string | undefined }, { readonly id: string }>()({
    run: (input) => success({ id: input.id, verbose: input.verbose }),
  }),
});
const newRole = expose({ handler: query({ run: () => success("new") }) });
const removeRole = expose({ handler: command<{ readonly id: string }>()({ run: () => success() }) });
const renameRole = expose({
  handler: command<{ readonly id: string; readonly name: string }>()({
    requirements: { saveRole },
    run: async (input, ctx) => {
      await ctx.saveRole(input);
      return success();
    },
  }),
});

const roleRoutes = restRoutes({
  port: expose.compose({ createRole, getRole, newRole, removeRole, renameRole }),
  errors: { AccessDenied: 403, WriteConflict: 409 },
  routes: {
    createRole: {
      post: "/roles",
      input: z.object({ name: z.string().min(1) }),
      status: 201,
      authenticate: true,
      guards: (request) => ({ access: request.headers.get("x-access") ?? undefined }),
      errors: { RoleNameTaken: (failed) => ({ status: 409, body: { taken: failed.role } }) },
    },
    getRole: {
      get: "/roles/:id",
      input: z.object({ id: z.string(), verbose: z.string().optional() }),
      output: z.object({ id: z.string() }),
    },
    newRole: { get: "/roles/new" },
    removeRole: { delete: "/roles/:id", input: z.object({ id: z.string() }) },
    renameRole: { put: "/roles/:id", input: z.object({ id: z.string(), name: z.string() }) },
  },
});

const identity = actorResolver({ resolve: (token) => (token === "good" ? { userId: "u1" } : undefined) });
const spans: TraceSpan[] = [];
const tracing: Tracing = {
  propagationFields: ["traceparent"],
  run: (span, work) => {
    spans.push(span);
    return work();
  },
  capture: () => undefined,
  bind: (work) => work,
};

function start(providers: readonly Definition[] = []) {
  return runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [
            createRole,
            getRole,
            newRole,
            removeRole,
            renameRole,
            roleRoutes,
            restRouter,
            identity,
            unit({ provides: trace, factory: () => tracing }),
            plug({
              port: saveRole,
              bind: () => (role) =>
                Promise.reject(
                  {
                    refused: WriteRefused("not mapped"),
                    lookalike: LookalikeInput("password in a message"),
                    body: LookalikeBody("password in a message"),
                  }[role.name] ?? WriteConflict(role.id),
                ),
            }),
            ...providers,
          ].map((source) => ({ source })),
        }),
      ],
    }),
  );
}

function request(
  method: string,
  url: string,
  options: { readonly body?: unknown; readonly headers?: Record<string, string>; readonly signal?: AbortSignal } = {},
): RestRequest {
  const parsed = new URL(url, "http://localhost");
  return {
    method,
    path: parsed.pathname,
    query: parsed.searchParams,
    headers: new Headers(options.headers),
    readBody: () => (options.body instanceof Error ? Promise.reject(options.body) : Promise.resolve(options.body)),
    signal: options.signal ?? new AbortController().signal,
  };
}

/** The text of an answer in JSON, which is not a file or a stream. */
function textOf({ body = "" }: RestResponse): string {
  assert.ok(typeof body === "string");
  return body;
}

const authorized = { authorization: "Bearer good", "x-access": "allow" };

test("routes answer with their exposure's value, status and input from path, query and body", async () => {
  const app = await start();
  try {
    const router = app.resolve(restRouter);
    assert.deepEqual(await router.handle(request("POST", "/roles", { body: { name: "admin" }, headers: authorized })), {
      status: 201,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "r1", name: "admin", actor: { userId: "u1" } }),
    });
    const fetched = await router.handle(request("GET", "/roles/r%201?verbose=yes"));
    assert.deepEqual([fetched.status, fetched.body], [200, JSON.stringify({ id: "r 1" })]);
    assert.equal((await router.handle(request("GET", "/roles/new"))).body, JSON.stringify("new"));
    assert.deepEqual(await router.handle(request("DELETE", "/roles/r1")), { status: 204 });
    assert.deepEqual(await router.handle(request("GET", "/missing")), { status: 404 });
    assert.deepEqual(await router.handle(request("PATCH", "/roles/r1")), {
      status: 405,
      headers: { allow: "GET, HEAD, DELETE, PUT" },
    });
    // HEAD answers as GET does; the host leaves its body out.
    assert.deepEqual(
      await router.handle(request("HEAD", "/roles/r1")),
      await router.handle(request("GET", "/roles/r1")),
    );
    assert.ok(spans.some((span) => span.attributes?.["http.request.method"] === "HEAD"));
    assert.equal((await router.handle(request("HEAD", "/roles"))).status, 405);
    // An empty segment is no value of a parameter.
    assert.deepEqual(await router.handle(request("GET", "/roles/")), { status: 404 });
    await router.handle(request("GET", "/roles/r1", { headers: { traceparent: "00-trace" } }));
    assert.ok(
      spans.some(
        (span) => span.propagation?.traceparent === "00-trace" && span.attributes?.["http.route"] === "/roles/:id",
      ),
    );
  } finally {
    await app.stop();
  }
});

test("input, authentication and guard inputs are checked before the exposure runs", async () => {
  const app = await start();
  try {
    const router = app.resolve(restRouter);
    const invalid = await router.handle(request("POST", "/roles", { body: { name: "" }, headers: authorized }));
    assert.equal(invalid.status, 400);
    assert.deepEqual(JSON.parse(textOf(invalid)), {
      type: "InvalidInput",
      message: "The input is invalid.",
      issues: [{ message: JSON.parse(textOf(invalid)).issues[0].message, path: ["name"] }],
    });
    const shared = await router.handle(request("PUT", "/roles/r1", { body: { id: "r2", name: "x" } }));
    assert.equal(shared.status, 400);
    assert.match(JSON.parse(textOf(shared)).message, /'id' is both a path parameter and a request field/);
    assert.equal((await router.handle(request("PUT", "/roles/r1", { body: ["x"] }))).status, 400);
    for (const headers of [{}, { authorization: "Basic good" }, { authorization: "Bearer bad" }]) {
      const denied = await router.handle(request("POST", "/roles", { body: { name: "admin" }, headers }));
      assert.deepEqual([denied.status, JSON.parse(textOf(denied)).type], [401, "ActorAuthenticationError"]);
      assert.equal(denied.headers?.["www-authenticate"], "Bearer");
    }
    const forbidden = await router.handle(
      request("POST", "/roles", { body: { name: "admin" }, headers: { authorization: "Bearer good" } }),
    );
    assert.deepEqual(
      [forbidden.status, JSON.parse(textOf(forbidden))],
      [403, { type: "AccessDenied", message: "AccessDenied" }],
    );
  } finally {
    await app.stop();
  }
});

test("a router's own failure rejects to the host, while a failed execution answers 500", async () => {
  const app = await start();
  try {
    const router = app.resolve(restRouter);
    const reset = new Error("connection reset while reading");
    await assert.rejects(router.handle(request("PUT", "/roles/r1", { body: reset })), (error) => error === reset);
    // The same failure of a client that went away is its cancellation, which nothing reports.
    const gone = request("PUT", "/roles/r1", { body: reset, signal: AbortSignal.abort() });
    assert.deepEqual(await router.handle(gone), { status: 499 });
    const internal = await router.handle(request("POST", "/roles", { body: { name: "explode" }, headers: authorized }));
    assert.deepEqual([internal.status, internal.body], [500, JSON.stringify({ type: "InternalError" })]);
  } finally {
    await app.stop();
  }
});

test("errors answer through the route's map and framework defaults, without internal details", async () => {
  const reports: ErrorReport[] = [];
  const reporting = unit({ provides: errorReporter, factory: () => (report: ErrorReport) => reports.push(report) });
  const app = await start([reporting]);
  const router = app.resolve(restRouter);
  try {
    const taken = await router.handle(request("POST", "/roles", { body: { name: "taken" }, headers: authorized }));
    assert.deepEqual([taken.status, JSON.parse(textOf(taken))], [409, { taken: "taken" }]);
    const internal = await router.handle(request("POST", "/roles", { body: { name: "explode" }, headers: authorized }));
    assert.deepEqual([internal.status, internal.body], [500, JSON.stringify({ type: "InternalError" })]);
    const conflict = await router.handle(request("PUT", "/roles/r1", { body: { name: "x" } }));
    assert.deepEqual(
      [conflict.status, JSON.parse(textOf(conflict))],
      [409, { type: "WriteConflict", message: "Write conflict on r1" }],
    );
    // A typed error a plug threw and no route maps answers 500 without its message. Flow has already reported it,
    // as unexpected since its factory did not declare it expected, so the router adds no second report. That holds
    // for a plug's error named like the framework's own, which never takes the framework's answer.
    reports.length = 0;
    for (const name of ["refused", "lookalike", "body"]) {
      const answered = await router.handle(request("PUT", "/roles/r1", { body: { name } }));
      assert.deepEqual([answered.status, answered.body], [500, JSON.stringify({ type: "InternalError" })], name);
    }
    assert.deepEqual(
      reports.map((report) => [(report.error as { readonly type: string }).type, report.expected]),
      [
        ["WriteRefused", false],
        ["InvalidInput", false],
        ["RestBodyError", false],
      ],
    );
    const tooLarge = RestBodyError(413, "too large");
    assert.deepEqual(await router.handle(request("PUT", "/roles/r1", { body: tooLarge })), { status: 413 });
    const malformed = await router.handle(request("PUT", "/roles/r1", { body: RestBodyError(400, "malformed JSON") }));
    assert.deepEqual(
      [malformed.status, JSON.parse(textOf(malformed))],
      [400, { type: "InvalidInput", message: "malformed JSON" }],
    );
    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(await router.handle(request("DELETE", "/roles/r1", { signal: controller.signal })), {
      status: 499,
    });
  } finally {
    await app.stop();
  }
  assert.deepEqual(await router.handle(request("DELETE", "/roles/r1")), { status: 503 });
});

test("one exposure takes its route directly, as plug() takes one port's implementation", async () => {
  const single = restRoutes({
    port: removeRole,
    routes: { delete: "/single/:id", input: z.object({ id: z.string() }) },
  });
  const app = await start([single]);
  try {
    assert.deepEqual(await app.resolve(restRouter).handle(request("DELETE", "/single/r1")), { status: 204 });
  } finally {
    await app.stop();
  }
});

test("startup rejects overlapping routes and authentication without an actor resolver", async () => {
  const twice = restRoutes({
    port: expose.compose({ removeRole }),
    routes: { removeRole: { delete: "/roles/:id", input: z.object({ id: z.string() }) } },
  });
  await assert.rejects(start([twice]), /both serve DELETE \/roles\/:id/);
  const renamed = restRoutes({
    port: expose.compose({ getRole }),
    routes: {
      getRole: {
        put: "/roles/:roleId",
        input: z.object({ roleId: z.string() }).transform(({ roleId }) => ({ id: roleId })),
      },
    },
  });
  await assert.rejects(start([renamed]), /names ':roleId' where another route names ':id'/);
  const authenticated = restRoutes({
    port: expose.compose({ newRole }),
    authenticate: true,
    routes: { newRole: { get: "/whoami" } },
  });
  await assert.rejects(
    runApplication(
      defineApplication({
        modules: [composeModule({ providers: [newRole, authenticated, restRouter].map((source) => ({ source })) })],
      }),
    ),
    /authenticates, but no executionActorResolver is bound/,
  );
});

test("restRoutes() rejects declarations its types also reject", () => {
  const create = (options: object) => Reflect.apply(restRoutes, undefined, [options]);
  const port = expose.compose({ removeRole });
  assert.throws(() => create({ port, routes: {} }), /no route for 'removeRole'/);
  assert.throws(() => create({ port: "removeRole", routes: {} }), /an exposure or an expose\.compose\(\) composition/);
  const route = { delete: "/roles/:id", input: z.object({ id: z.string() }) };
  assert.throws(() => create({ port, routes: { removeRole: route, other: route } }), /'other' is not a member/);
  assert.throws(() => create({ port: removeRole, routes: { removeRole: route } }), /unknown option 'removeRole'/);
  assert.throws(() => create({ port, routes: { removeRole: { ...route, get: "/x" } } }), /exactly one of/);
  assert.throws(
    () => create({ port, routes: { removeRole: { delete: "/roles/:id" } } }),
    /path parameters but no input/,
  );
  assert.throws(() => create({ port, routes: { removeRole: { ...route, delete: "roles" } } }), /starts with \//);
  assert.throws(() => create({ port, routes: { removeRole: { ...route, cache: true } } }), /unknown option 'cache'/);
  assert.throws(
    () => create({ port, errors: { AccessDenied: 200 }, routes: { removeRole: route } }),
    /4xx\/5xx status/,
  );
});

test("readJsonBody keeps characters split across chunks whole and stops at the limit while reading", async () => {
  const bytes = new TextEncoder().encode('{"name":"Zoë"}');
  // Splits the two bytes of "ë" between the chunks.
  const split = bytes.indexOf(0xc3) + 1;
  async function* chunks() {
    yield bytes.subarray(0, split);
    yield bytes.subarray(split);
  }
  const headers = restHeaders({ "content-type": "application/json" });
  assert.deepEqual(await readJsonBody(headers, chunks(), bytes.byteLength), { name: "Zoë" });
  await assert.rejects(readJsonBody(headers, chunks(), bytes.byteLength - 1), { status: 413 });
  assert.equal(
    restHeaders({ accept: ["text/plain", "application/json"] }).get("Accept"),
    "text/plain, application/json",
  );
});

test("an exposure's own error named like one of Flow's is declared and mapped like any other", async () => {
  const Own = error("UnitOfWorkError", (message: string) => ({ message }));
  const clashing = expose({ handler: command({ run: () => failure(Own("declared by the exposure")) }) });
  for (const routes of [
    restRoutes({ port: clashing, routes: { post: "/clashing", errors: { UnitOfWorkError: 409 } } }),
    restRoutes({ port: clashing, errors: { UnitOfWorkError: 409 }, routes: { post: "/clashing" } }),
  ]) {
    const app = await runApplication(
      defineApplication({
        modules: [composeModule({ providers: [clashing, routes, restRouter].map((source) => ({ source })) })],
      }),
    );
    try {
      const answered = await app.resolve(restRouter).handle(request("POST", "/clashing"));
      assert.deepEqual(
        [answered.status, JSON.parse(textOf(answered))],
        [409, { type: "UnitOfWorkError", message: "declared by the exposure" }],
      );
    } finally {
      await app.stop();
    }
  }
});

test("the router answers a failed credential and an exposure's own input error, and never a plug's lookalike", async () => {
  /** An exposure's own authored error, which shares a name with the router's input failure. */
  const DeclaredInput = error("InvalidInput", (message: string) => ({ message }));
  const ResolverInput = error("InvalidInput", (message: string) => ({ message, issues: ["internal detail"] }));
  const denying = guard({ requirements: {}, run: () => failure(ActorAuthenticationError()) });
  const guarded = expose({ handler: command({ run: () => success() }), guards: { denying } });
  const declaring = expose({ handler: command({ run: () => failure(DeclaredInput("declared by the exposure")) }) });
  const resolved = expose({ handler: command({ run: () => success() }) });
  const routes = restRoutes({
    port: expose.compose({ guarded, declaring, resolved }),
    routes: {
      guarded: { post: "/guarded", errors: { ActorAuthenticationError: 401 } },
      declaring: { post: "/declaring", errors: { InvalidInput: 409 } },
      resolved: { post: "/resolved", authenticate: true },
    },
  });
  const resolver = actorResolver({
    resolve: (token) => {
      if (token === "lookalike") {
        throw ResolverInput("password in a message");
      }
      return { userId: "u1" };
    },
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({
          providers: [guarded, declaring, resolved, routes, restRouter, resolver].map((source) => ({ source })),
        }),
      ],
    }),
  );
  try {
    const router = app.resolve(restRouter);
    const unauthorized = await router.handle(request("POST", "/guarded"));
    assert.deepEqual([unauthorized.status, JSON.parse(textOf(unauthorized)).type], [401, "ActorAuthenticationError"]);
    const authored = await router.handle(request("POST", "/declaring"));
    assert.deepEqual(
      [authored.status, JSON.parse(textOf(authored))],
      [400, { type: "InvalidInput", message: "declared by the exposure" }],
    );
    const lookalike = request("POST", "/resolved", { headers: { authorization: "Bearer lookalike" } });
    const failed = await rejection(router.handle(lookalike));
    assert.ok(ResolverInput.is(failed));
    const answered = restFailure(() => undefined, failed);
    assert.deepEqual([answered.status, answered.body], [500, JSON.stringify({ type: "InternalError" })]);
  } finally {
    await app.stop();
  }
});

test("a plug's error named like the router's own is taken for the declared one only where the application maps that name", async () => {
  const DeclaredInput = error("InvalidInput", (message: string) => ({ message }));
  const PlugInput = error("InvalidInput", (message: string) => ({ message }));
  const save = writer<(value: string) => Promise<void>>();
  const declaring = expose({ handler: command({ run: () => failure(DeclaredInput("declared")) }) });
  const plugged = expose({
    handler: command({
      requirements: { save },
      run: async (_, ctx) => {
        await ctx.save("x");
        return success();
      },
    }),
  });
  const port = expose.compose({ declaring, plugged });
  const answer = async (routes: Definition) => {
    const app = await runApplication(
      defineApplication({
        modules: [
          composeModule({
            providers: [
              declaring,
              plugged,
              routes,
              restRouter,
              plug({ port: save, bind: () => () => Promise.reject(PlugInput("plug detail")) }),
            ].map((source) => ({ source })),
          }),
        ],
      }),
    );
    try {
      const router = app.resolve(restRouter);
      return (await router.handle(request("POST", "/plugged"))).status;
    } finally {
      await app.stop();
    }
  };
  // Mapped on the declaring route alone, the name is not mapped for the route whose plug threw it.
  const own = restRoutes({
    port,
    routes: { declaring: { post: "/declaring", errors: { InvalidInput: 409 } }, plugged: { post: "/plugged" } },
  });
  assert.equal(await answer(own), 500, "An unmapped plug failure answers 500.");
  // Mapped for the whole router, the name is the router's for every route, so a plug's error takes the input answer.
  const shared = restRoutes({
    port,
    errors: { InvalidInput: 409 },
    routes: { declaring: { post: "/declaring" }, plugged: { post: "/plugged" } },
  });
  assert.equal(await answer(shared), 400);
});

test("a client that goes away while its actor resolves is a cancellation, answered 499 and not reported", async () => {
  const resolved = expose({ handler: command({ run: () => success() }) });
  const routes = restRoutes({ port: resolved, routes: { post: "/resolved", authenticate: true } });
  const resolver = actorResolver({
    resolve: (_token, { signal }) =>
      new Promise((_, reject) => {
        if (signal.aborted) {
          return reject(signal.reason);
        }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
  });
  const app = await runApplication(
    defineApplication({
      modules: [composeModule({ providers: [resolved, routes, restRouter, resolver].map((source) => ({ source })) })],
    }),
  );
  try {
    const client = new AbortController();
    const pending = app
      .resolve(restRouter)
      .handle(request("POST", "/resolved", { headers: { authorization: "Bearer slow" }, signal: client.signal }));
    client.abort(new Error("the client went away"));
    const answered = await pending;
    assert.deepEqual(answered, { status: 499 });
  } finally {
    await app.stop();
  }
});
