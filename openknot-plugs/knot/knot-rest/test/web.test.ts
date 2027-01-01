import type { RestCookie, RestResponse, RestUpload, RouteResponse } from "../src/index.ts";
import { restAnswer, restRouter, restRoutes } from "../src/index.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import { command, expose, query, writer } from "@openknot-ts/flow";
import { actorResolver } from "@openknot-ts/flow/wire";
import type { LogRecord } from "@openknot-ts/logging";
import { logging } from "@openknot-ts/logging/wire";
import type { Definition } from "@openknot-ts/wire";
import { composeModule, defineApplication, plug, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

const origin = "https://api.example.com";

interface Sent {
  readonly headers?: Record<string, string>;
  readonly body?: AsyncIterable<Uint8Array>;
}

/** An application with these routes, answering as its hosts do. */
async function serving(definitions: readonly Definition[], env: Record<string, string> = {}) {
  const answer = restAnswer();
  const records: LogRecord[] = [];
  const recorded = unit({
    provides: logging,
    factory: () => ({ write: (record: LogRecord) => void records.push(record) }),
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        composeModule({ providers: [...definitions, answer, restRouter, recorded].map((source) => ({ source })) }),
      ],
    }),
    { env, stopOn: [] },
  );
  return {
    app,
    records,
    send: (method: string, path: string, { headers = {}, body }: Sent = {}): Promise<RestResponse> =>
      app.resolve(answer)({
        method,
        url: new URL(path, origin),
        headers: new Headers({ host: "api.example.com", ...headers }),
        body: body ?? null,
        signal: new AbortController().signal,
      }),
  };
}

/** A route that answers what each test describes. */
function answering(respond: () => RouteResponse, extra: object = {}) {
  const port = expose({ handler: query({ run: () => success({ id: "r1" }) }) });
  return [restRoutes({ port, routes: { get: "/", respond, ...extra } }), port];
}

async function* chunks(...texts: readonly string[]): AsyncGenerator<Uint8Array, void> {
  for (const text of texts) {
    yield new TextEncoder().encode(text);
  }
}

const read = (body: RestResponse["body"]) => new Response(body ?? null).text();

test("a route answers with its own headers, cookies and redirect, built from its exposure's value", async () => {
  const signIn = expose({
    handler: command<{ readonly name: string }, { readonly token: string }>()({
      run: ({ name }) => success({ token: `${name}; é` }),
    }),
  });
  const home = expose({ handler: query({ run: () => success("/roles/new") }) });
  const routes = restRoutes({
    port: expose.compose({ signIn, home }),
    routes: {
      signIn: {
        post: "/session",
        input: z.object({ name: z.string() }),
        status: 201,
        respond: ({ token }, { cookies }) => ({
          headers: { "Cache-Control": "no-store" },
          cookies: [
            { name: "session", value: token, maxAgeSeconds: 60 },
            { name: "theme", value: "", maxAgeSeconds: 0, httpOnly: false, secure: false, sameSite: "strict" },
          ],
          body: { previous: cookies.session },
        }),
      },
      home: { get: "/", respond: (location) => ({ status: 303, headers: { location } }) },
    },
  });
  const { app, send } = await serving([routes, signIn, home]);
  try {
    assert.deepEqual(
      await send("POST", "/session", {
        headers: { "content-type": "application/json", cookie: "a=1; session=old%3B%20%C3%A9; session=other; bad=%" },
        body: chunks('{"name":"ada"}'),
      }),
      {
        status: 201,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
        cookies: [
          "session=ada%3B%20%C3%A9; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax",
          "theme=; Path=/; Max-Age=0; SameSite=Strict",
        ],
        body: '{"previous":"old; é"}',
      },
    );
    assert.deepEqual(await send("GET", "/"), { status: 303, headers: { location: "/roles/new" } });
  } finally {
    await app.stop();
  }
});

test("an error's response also carries headers and cookies", async () => {
  const Busy = error("Busy");
  const port = expose({ handler: command({ run: () => failure(Busy()) }) });
  const routes = restRoutes({
    port,
    routes: {
      post: "/",
      errors: {
        Busy: () => ({
          status: 429,
          headers: { "retry-after": "5" },
          cookies: [{ name: "session", value: "", maxAgeSeconds: 0 }],
        }),
      },
    },
  });
  const { app, send } = await serving([routes, port]);
  try {
    assert.deepEqual(await send("POST", "/"), {
      status: 429,
      headers: { "retry-after": "5" },
      cookies: ["session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax"],
    });
  } finally {
    await app.stop();
  }
});

test("a response its route describes wrongly answers 500 and is logged", async () => {
  const cookie = (fields: Partial<RestCookie>) => ({ cookies: [{ name: "a", value: "", ...fields }] });
  for (const [response, message] of [
    [{ status: 404 }, /neither 2xx nor 3xx/],
    [{ body: 1, content: new Blob([]) }, /both a body and content/],
    [{ status: 204, content: new Blob([]) }, /204, which has no body/],
    [{ status: 303 }, /without a location header/],
    [{ headers: { "x-name": "Γ" } }, /Header 'x-name'/],
    [{ headers: { "x name": "a" } }, /Header 'x name'/],
    [cookie({ name: "a b" }), /not a cookie name/],
    [cookie({ path: "/; Domain=evil" }), /invalid path or domain/],
    [cookie({ maxAgeSeconds: 1.5 }), /must be an integer/],
    [cookie({ sameSite: "none", secure: false }), /must be secure/],
  ] as const) {
    const { app, records, send } = await serving(answering(() => response));
    const { status, body } = await send("GET", "/");
    assert.deepEqual([status, body], [500, '{"type":"InternalError"}']);
    await app.stop();
    const [logged] = records.filter(({ level }) => level === "error");
    assert.match(String(logged?.attributes.error), message);
  }
});

const tokens: string[] = [];
const identity = actorResolver({
  resolve: (token) => {
    tokens.push(token);
    return token === "good" ? { userId: "u1" } : undefined;
  },
});

test("a cookie authenticates as a bearer token does, and no page of another origin writes", async () => {
  const whoAmI = expose({ handler: query({ run: (_input, { actor }) => success({ actor }) }) });
  const rename = expose({ handler: command({ run: () => success() }) });
  const bearerOnly = expose({ handler: query({ run: () => success() }) });
  const signIn = expose({ handler: command({ run: () => success() }) });
  const routes = restRoutes({
    port: expose.compose({ whoAmI, rename, bearerOnly, signIn }),
    authenticate: { cookie: "session" },
    routes: {
      whoAmI: { get: "/me" },
      rename: { post: "/name" },
      bearerOnly: { get: "/bearer", authenticate: true },
      signIn: { post: "/session", authenticate: false },
    },
  });
  const { app, send } = await serving([routes, whoAmI, rename, bearerOnly, signIn, identity], {
    HTTP_TRUSTED_ORIGINS: "https://app.example.com",
  });
  const cookie = "session=good";
  const status = async (method: string, path: string, headers: Record<string, string>) =>
    (await send(method, path, { headers })).status;
  try {
    assert.equal(await status("GET", "/me", { cookie, "sec-fetch-site": "cross-site" }), 200);
    assert.equal(await status("GET", "/me", { cookie: "session=bad" }), 401);
    assert.equal(await status("GET", "/me", {}), 401);
    assert.equal(await status("GET", "/me", { cookie: "session=" }), 401);
    assert.deepEqual(tokens, ["good", "bad"]);
    assert.equal(await status("GET", "/bearer", { cookie }), 401);
    for (const [expected, headers] of [
      [204, { "sec-fetch-site": "same-origin", origin }],
      [204, { "sec-fetch-site": "none" }],
      [204, { "sec-fetch-site": "same-site", origin: "https://app.example.com" }],
      [204, { origin }],
      // No browser leaves both out of a write.
      [204, {}],
      [403, { "sec-fetch-site": "same-site", origin: "https://other.example.com" }],
      [403, { "sec-fetch-site": "cross-site", origin: "https://evil.example" }],
      [403, { origin: "https://evil.example" }],
      [403, { origin: "null" }],
    ] as const) {
      assert.equal(await status("POST", "/name", { cookie, ...headers }), expected, JSON.stringify(headers));
      // Nor may it sign its visitor in to an account of its own.
      assert.equal(await status("POST", "/session", headers), expected, JSON.stringify(headers));
    }
    // A page must be given the token to send it, so the header proves what the cookie does not.
    const bearer = { authorization: "Bearer good", cookie: "session=bad", origin: "https://evil.example" };
    assert.equal(await status("POST", "/name", bearer), 204);
  } finally {
    await app.stop();
  }
  await assert.rejects(
    serving([routes, whoAmI, rename, bearerOnly, signIn, identity], { HTTP_TRUSTED_ORIGINS: "app.example.com/" }),
    /HTTP_TRUSTED_ORIGINS/,
  );
});

test("JSON a client may keep is validated by its content, and a route's own validators are used", async () => {
  const cached = { "cache-control": "private, no-cache" };
  const { app, send } = await serving(answering(() => ({ headers: cached, body: { id: "r1" } })));
  const first = await send("GET", "/");
  const etag = first.headers?.etag ?? "";
  assert.match(etag, /^W\/"[\w-]+"$/);
  assert.deepEqual(await send("GET", "/", { headers: { "if-none-match": `"x", ${etag}` } }), {
    status: 304,
    headers: { ...cached, etag },
  });
  assert.equal((await send("GET", "/", { headers: { "if-none-match": '"x"' } })).status, 200);
  assert.equal((await send("HEAD", "/", { headers: { "if-none-match": "*" } })).status, 304);
  await app.stop();

  for (const headers of [undefined, { "cache-control": "no-store" }]) {
    const plain = await serving(answering(() => ({ ...(headers === undefined ? {} : { headers }), body: 1 })));
    assert.equal((await plain.send("GET", "/")).headers?.etag, undefined);
    await plain.app.stop();
  }

  const modified = "Wed, 30 Dec 2026 10:00:00 GMT";
  const dated = await serving(answering(() => ({ headers: { "last-modified": modified }, body: 1 })));
  const since = (date: string) => dated.send("GET", "/", { headers: { "if-modified-since": date } });
  assert.equal((await since(modified)).status, 304);
  assert.equal((await since("Wed, 30 Dec 2026 09:59:59 GMT")).status, 200);
  assert.equal((await since("yesterday")).status, 200);
  await dated.app.stop();
});

test("a file answers whole, in the range a client asks for, and to HEAD without its content", async () => {
  const content = new Blob(["0123456789"], { type: "application/pdf" });
  const etag = '"v1"';
  const file = answering(() => ({ headers: { etag }, content, download: 'Τιμο"λόγιο.pdf' }));
  const { app, send } = await serving(file);
  const headers = {
    "content-type": "application/pdf",
    "x-content-type-options": "nosniff",
    "content-disposition": `attachment; filename="____________.pdf"; filename*=UTF-8''%CE%A4%CE%B9%CE%BC%CE%BF%22%CE%BB%CF%8C%CE%B3%CE%B9%CE%BF.pdf`,
    "content-length": "10",
    "accept-ranges": "bytes",
    etag,
  };
  const whole = await send("GET", "/");
  assert.deepEqual(
    { ...whole.headers, "content-disposition": undefined },
    { ...headers, "content-disposition": undefined },
  );
  assert.match(
    whole.headers?.["content-disposition"] ?? "",
    /^attachment; filename="_+\.pdf"; filename\*=UTF-8''%CE%A4/,
  );
  assert.equal(await read(whole.body), "0123456789");
  const head = await send("HEAD", "/", { headers: { range: "bytes=0-1" } });
  assert.deepEqual([head.status, head.headers?.["content-length"], head.body], [200, "10", undefined]);

  for (const [range, status, contentRange, text] of [
    ["bytes=2-4", 206, "bytes 2-4/10", "234"],
    ["bytes=7-", 206, "bytes 7-9/10", "789"],
    ["bytes=-2", 206, "bytes 8-9/10", "89"],
    ["bytes=8-99", 206, "bytes 8-9/10", "89"],
    ["bytes=-99", 206, "bytes 0-9/10", "0123456789"],
    ["bytes=10-", 416, "bytes */10", ""],
    ["bytes=-0", 416, "bytes */10", ""],
    ["bytes=4-2", 200, undefined, "0123456789"],
    ["bytes=0-1,3-4", 200, undefined, "0123456789"],
    ["lines=0-1", 200, undefined, "0123456789"],
  ] as const) {
    const answered = await send("GET", "/", { headers: { range } });
    assert.deepEqual(
      [answered.status, answered.headers?.["content-range"], await read(answered.body)],
      [status, contentRange, text],
      range,
    );
  }
  for (const [version, status] of [
    [etag, 206],
    ['"v0"', 200],
  ] as const) {
    assert.equal((await send("GET", "/", { headers: { range: "bytes=0-1", "if-range": version } })).status, status);
  }
  await app.stop();
});

test("a stream answers as it comes, is let go when it is not sent, and reports its failure", async () => {
  const reset = new Error("storage went away");
  const cancelled: string[] = [];
  let failing = false;
  const source = () =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (failing) {
          controller.error(reset);
        } else {
          failing = true;
          controller.enqueue(new TextEncoder().encode("part"));
        }
      },
      cancel: () => void cancelled.push("cancelled"),
    });
  const { app, records, send } = await serving(
    answering(() => ({ headers: { etag: '"s"', "content-type": "text/csv" }, content: source() })),
  );
  const head = await send("HEAD", "/");
  assert.deepEqual([head.status, head.headers?.["content-type"], head.body], [200, "text/csv", undefined]);
  assert.equal((await send("GET", "/", { headers: { "if-none-match": '"s"' } })).status, 304);
  assert.deepEqual(cancelled, ["cancelled", "cancelled"]);

  failing = false;
  const wrong = await serving(answering(() => ({ headers: { "x-name": "Γ" }, content: source() })));
  assert.equal((await wrong.send("GET", "/")).status, 500);
  assert.equal(cancelled.length, 3);
  await wrong.app.stop();

  failing = false;
  const { body } = await send("GET", "/");
  await assert.rejects(read(body), (failed) => failed === reset);
  assert.deepEqual(
    records.filter(({ level }) => level === "error").map(({ message, attributes }) => [message, attributes.error]),
    [["openknot.rest failed", reset]],
  );
  await app.stop();
});

const storeFile = writer<(content: ReadableStream<Uint8Array>) => Promise<string>>();
const upload = expose({
  handler: command<
    {
      readonly id: string;
      readonly name: string;
      readonly body: {
        readonly content: ReadableStream<Uint8Array>;
        readonly type: string;
        readonly size?: number | undefined;
      };
    },
    { readonly id: string; readonly name: string; readonly type: string; readonly size: unknown; readonly text: string }
  >()({
    requirements: { storeFile },
    run: async ({ id, name, body }, ctx) =>
      success({ id, name, type: body.type, size: body.size, text: await ctx.storeFile(body.content) }),
  }),
});

test("an upload reaches its writer as a stream under the route's own limit", async () => {
  const routes = restRoutes({
    port: upload,
    routes: {
      put: "/files/:id",
      body: "stream",
      maxBodySize: 8,
      input: z.object({
        id: z.string(),
        name: z.string(),
        body: z.custom<RestUpload>().refine(({ type }) => type !== "text/html"),
      }),
    },
  });
  // Its driver wraps what it meets, as a storage client does.
  const storage = plug({
    port: storeFile,
    bind: () => async (content) => {
      try {
        return await new Response(content).text();
      } catch (cause) {
        throw new Error("upload failed", { cause });
      }
    },
  });
  const { app, send } = await serving([routes, storage, upload], { REST_MAX_BODY_SIZE: "1" });
  const put = (body: AsyncIterable<Uint8Array>, headers: Record<string, string> = {}) =>
    send("PUT", "/files/f1?name=a.txt", { body, headers });
  try {
    const stored = await put(chunks("1234", "5678"), { "content-type": "text/plain", "content-length": "8" });
    assert.deepEqual(JSON.parse(String(stored.body)), {
      id: "f1",
      name: "a.txt",
      type: "text/plain",
      size: 8,
      text: "12345678",
    });
    assert.deepEqual(JSON.parse(String((await put(chunks("1"))).body)), {
      id: "f1",
      name: "a.txt",
      type: "application/octet-stream",
      text: "1",
    });
    assert.equal((await put(chunks("1"), { "content-type": "text/html" })).status, 400);
    assert.deepEqual(await put(chunks("1234", "56789")), { status: 413 });
    assert.deepEqual(await put(chunks(), { "content-length": "9" }), { status: 413 });
  } finally {
    await app.stop();
  }

  // One that keeps what came before the limit does not make a success of it.
  const lenient = plug({
    port: storeFile,
    bind: () => (content) => new Response(content).text().catch(() => "a part"),
  });
  const cut = await serving([routes, lenient, upload]);
  assert.deepEqual(await cut.send("PUT", "/files/f1?name=a.txt", { body: chunks("1234", "56789") }), { status: 413 });
  await cut.app.stop();
});

test("a form's fields and files are the route's input", async () => {
  const port = expose({
    handler: command<{ readonly id: string; readonly tags: string[]; readonly file: File }, unknown>()({
      run: async ({ id, tags, file }) => success([id, tags, file.name, file.type, await file.text()]),
    }),
  });
  const routes = restRoutes({
    port,
    routes: {
      post: "/roles/:id",
      body: "form",
      input: z.object({ id: z.string(), tags: z.array(z.string()), file: z.instanceof(File) }),
    },
  });
  const { app, send } = await serving([routes, port], { REST_MAX_BODY_SIZE: "1000" });
  const form = new FormData();
  form.append("tags", "a");
  form.append("tags", "b");
  form.append("file", new File(["hello"], "é.txt", { type: "text/plain" }));
  const encoded = new Response(form);
  const type = encoded.headers.get("content-type") ?? "";
  const text = await encoded.text();
  const post = (contentType: string, body: string) =>
    send("POST", "/roles/r1", { headers: { "content-type": contentType }, body: chunks(body) });
  try {
    const answered = await post(type, text);
    assert.deepEqual(JSON.parse(String(answered.body)), ["r1", ["a", "b"], "é.txt", "text/plain", "hello"]);
    assert.equal((await post(type, "junk")).status, 400);
    assert.equal((await post("application/x-www-form-urlencoded", "tags=a&tags=b")).status, 400);
    assert.equal((await post("application/json", "{}")).status, 415);
    assert.equal((await post(type, "x".repeat(1_001))).status, 413);
  } finally {
    await app.stop();
  }
});

test("restRoutes() rejects body, respond and authentication options that cannot work", () => {
  const port = expose({ handler: command({ run: () => success() }) });
  const create = (route: object) => () => Reflect.apply(restRoutes, undefined, [{ port, routes: route }]);
  const input = z.object({});
  assert.throws(create({ post: "/", input, body: "xml" }), /json, form or stream/);
  assert.throws(create({ get: "/", input, body: "form" }), /only with post, put or patch and an input/);
  assert.throws(create({ post: "/", maxBodySize: 1 }), /only with post, put or patch and an input/);
  assert.throws(create({ post: "/", input, maxBodySize: -1 }), /non-negative safe integer/);
  assert.throws(create({ post: "/", respond: () => ({}), output: input }), /replaces the output schema/);
  assert.throws(create({ post: "/", authenticate: { cookie: "a b" } }), /a boolean or name a cookie/);
});
