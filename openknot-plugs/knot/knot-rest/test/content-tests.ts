import { success } from "@openknot-ts/behavior";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import { command, expose, query, writer } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import type { RestUpload } from "@openknot-ts/knot-rest";
import { restRoutes } from "@openknot-ts/knot-rest";
import type { ManagedResource, ModuleInput, Provider } from "@openknot-ts/wire";
import { defineApplication, plug, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const megabyte = 1024 * 1024;
const bytes = randomBytes(3 * megabyte);
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const reset = new Error("storage went away");

/** Sends a first part, then waits for ever or fails. */
function source(name: string, cancel: () => void): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode("part"));
        } else if (name === "fails") {
          throw reset;
        } else {
          await new Promise(() => undefined);
        }
      },
      cancel,
    },
    { highWaterMark: 0 },
  );
}

/** What the command needs of an upload; its route fills it. */
interface StoredUpload {
  readonly content: ReadableStream<Uint8Array>;
}

const storeFile = writer<(content: ReadableStream<Uint8Array>) => Promise<string>>();
const signIn = expose({ handler: command({ run: () => success("token") }) });
const home = expose({ handler: query({ run: () => success("/file") }) });
const file = expose({ handler: query({ run: () => success("file.bin") }) });
const stream = expose({ handler: query<{ readonly name: string }, string>()({ run: ({ name }) => success(name) }) });
const upload = expose({
  handler: command<{ readonly body: StoredUpload }, string>()({
    requirements: { storeFile },
    run: async ({ body }, ctx) => success(await ctx.storeFile(body.content)),
  }),
});

/** What differs between the hosts. */
export interface ContentHost {
  readonly modules: readonly ModuleInput[];
  readonly server: Provider<ManagedResource<{ readonly url: string }>, any, "resource">;
  readonly open: (path: string) => Blob | Promise<Blob>;
}

interface Served {
  readonly url: string;
  readonly reports: readonly unknown[];
  /** Resolves once a stream's source is let go. */
  readonly cancelled: Promise<void>;
}

/** Runs a test against a host of its own, over a real file. */
async function served({ modules, server, open }: ContentHost, check: (host: Served) => Promise<void>): Promise<void> {
  const reports: unknown[] = [];
  const cancelled = Promise.withResolvers<void>();
  const directory = await mkdtemp(join(tmpdir(), "openknot-rest-"));
  await writeFile(join(directory, "file.bin"), bytes);
  const blob = await open(join(directory, "file.bin"));
  const routes = restRoutes({
    port: expose.compose({ signIn, home, file, stream, upload }),
    routes: {
      signIn: {
        post: "/session",
        respond: (value) => ({
          cookies: [
            { name: "session", value },
            { name: "theme", value: "dark" },
          ],
        }),
      },
      home: { get: "/home", respond: (location) => ({ status: 303, headers: { location } }) },
      file: { get: "/file", respond: (download) => ({ headers: { etag: '"v1"' }, content: blob, download }) },
      stream: {
        get: "/stream/:name",
        input: z.object({ name: z.string() }),
        respond: (name) => ({ content: source(name, cancelled.resolve) }),
      },
      upload: {
        post: "/upload",
        input: z.object({ body: z.custom<RestUpload>() }),
        body: "stream",
        maxBodySize: 4 * megabyte,
      },
    },
  });
  const storage = plug({
    port: storeFile,
    bind: () => async (content) => {
      const hash = createHash("sha256");
      for await (const chunk of content) {
        hash.update(chunk);
      }
      return hash.digest("hex");
    },
  });
  const reporter = unit({
    provides: errorReporter,
    factory: () => (report: ErrorReport) => reports.push(report.error),
  });
  const app = await runApplication(
    defineApplication({
      modules: [
        ...modules,
        provideFlow([signIn, home, file, stream, upload]),
        providePlugs([routes, storage, reporter]),
      ],
    }),
    { env: { PORT: "0" }, stopOn: [] },
  );
  try {
    await check({ url: app.resolve(server).url, reports, cancelled: cancelled.promise });
  } finally {
    await app.stop();
    await rm(directory, { recursive: true });
  }
}

/** The tests that every host of REST routes passes, given its runner's `test`. */
export function contentTests(test: (name: string, run: () => Promise<void>) => void, host: ContentHost): void {
  test("a route sets several cookies and redirects", () =>
    served(host, async ({ url }) => {
      const signed = await fetch(new URL("/session", url), { method: "POST" });
      assert.equal(signed.status, 204);
      assert.deepEqual(signed.headers.getSetCookie(), [
        "session=token; Path=/; HttpOnly; Secure; SameSite=Lax",
        "theme=dark; Path=/; HttpOnly; Secure; SameSite=Lax",
      ]);
      const moved = await fetch(new URL("/home", url), { redirect: "manual" });
      assert.deepEqual([moved.status, moved.headers.get("location")], [303, "/file"]);
    }));

  test("a file downloads whole or in part, and not again while it is unchanged", () =>
    served(host, async ({ url }) => {
      const request = (init: RequestInit = {}) => fetch(new URL("/file", url), init);
      const whole = await request();
      assert.equal(digest(await whole.bytes()), digest(bytes));
      assert.deepEqual(
        ["content-length", "content-type", "accept-ranges"].map((name) => whole.headers.get(name)),
        [String(bytes.byteLength), "application/octet-stream", "bytes"],
      );
      assert.match(whole.headers.get("content-disposition") ?? "", /^attachment; filename="file\.bin"/);

      const resumed = await request({ headers: { range: "bytes=1000000-" } });
      assert.deepEqual(
        [resumed.status, resumed.headers.get("content-range")],
        [206, `bytes 1000000-${bytes.byteLength - 1}/${bytes.byteLength}`],
      );
      assert.equal(digest(await resumed.bytes()), digest(bytes.subarray(1_000_000)));

      const head = await request({ method: "HEAD" });
      assert.deepEqual([head.status, head.headers.get("content-length")], [200, String(bytes.byteLength)]);
      assert.equal((await request({ headers: { "if-none-match": '"v1"' } })).status, 304);
      assert.equal((await request({ headers: { range: "bytes=9999999-" } })).status, 416);
    }));

  test("a client that goes away ends the stream it was sent, and nothing is reported", () =>
    served(host, async ({ url, reports, cancelled }) => {
      const client = new AbortController();
      const response = await fetch(new URL("/stream/waits", url), { signal: client.signal });
      const reader = response.body!.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), "part");
      client.abort();
      await cancelled;
      assert.deepEqual(reports, []);
    }));

  test("a stream that fails breaks the connection off, since its answer has begun, and is reported", () =>
    served(host, async ({ url, reports }) => {
      await assert.rejects(async () => {
        const response = await fetch(new URL("/stream/fails", url));
        await response.text();
      });
      assert.deepEqual(reports, [reset]);
    }));

  test("an upload streams to its writer, and one above the limit answers 413 and leaves the host serving", () =>
    served(host, async ({ url }) => {
      const send = (body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>, init: object = {}) =>
        fetch(new URL("/upload", url), { method: "POST", body, ...init } as RequestInit);
      assert.equal(await (await send(bytes)).json(), digest(bytes));
      assert.equal((await send(new Uint8Array(5 * megabyte))).status, 413);
      const chunked = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(3 * megabyte));
          controller.enqueue(new Uint8Array(2 * megabyte));
          controller.close();
        },
      });
      assert.equal((await send(chunked, { duplex: "half" })).status, 413);
      assert.equal(await (await send(bytes)).json(), digest(bytes));
    }));
}
