import { nodeTrpcHandler, trpcHttp } from "../src/index.ts";
import { error, failure, success } from "@openknot-ts/behavior";
import type { ErrorReport } from "@openknot-ts/error-reporting";
import { errorReporter } from "@openknot-ts/error-reporting/wire";
import { expose, query } from "@openknot-ts/flow";
import { actorResolver, provideFlow } from "@openknot-ts/flow/wire";
import { http, httpServer, nodeHttpServer } from "@openknot-ts/knot-http-node";
import { trpcAuthentication } from "@openknot-ts/trpc-context/wire";
import { trpcRouter } from "@openknot-ts/trpc-router";
import { defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
import { TRPCError } from "@trpc/server";
import assert from "node:assert/strict";
import { test } from "node:test";

const secret = "select * from users at 10.0.0.5";
const RoleNameTaken = error("RoleNameTaken", () => ({ message: "Role admin exists" }));

const broken = expose({
  handler: query({
    run: () => {
      throw new Error(secret);
    },
  }),
});
const taken = expose({ handler: query({ run: () => failure(RoleNameTaken()) }) });
const fine = expose({ handler: query({ run: () => success("fine") }) });

const router = trpcRouter({
  requirements: { authentication: trpcAuthentication, broken, taken, fine },
  routes: ({ trpc, authentication, broken, taken, fine }) => ({
    fine: trpc.procedure.query(fine),
    /** Its failures belong to Flow executions, which Flow logs and reports. */
    broken: trpc.procedure.query(broken),
    taken: trpc.procedure.query(taken),
    /** Its failure belongs to no execution. */
    native: trpc.procedure.query(() => {
      throw new Error(secret);
    }),
    protected: trpc.procedure.use(authentication).query(() => "protected"),
    mapped: trpc.procedure.query(() => {
      throw new TRPCError({ code: "CONFLICT", message: "Role admin exists" });
    }),
  }),
});
const identity = actorResolver({
  resolve: async (): Promise<{ readonly subject: string }> => {
    throw new Error(secret);
  },
});

/** The application's answers to each path, and what it reported. */
async function answers(
  definition: Parameters<typeof runApplication>[0],
  url: (app: Awaited<ReturnType<typeof runApplication>>) => string,
  reports: ErrorReport[],
) {
  const app = await runApplication(definition, { env: { PORT: "0" }, stopOn: [] });
  const responses: Record<string, readonly [status: number, message: string | undefined]> = {};
  const reported: Record<string, readonly string[]> = {};
  try {
    for (const path of ["fine", "broken", "taken", "native", "protected", "mapped"]) {
      reports.length = 0;
      const response = await fetch(`${url(app)}/trpc/${path}`, { headers: { authorization: "Bearer token" } });
      const text = await response.text();
      assert.ok(!text.includes(secret), path);
      const body = JSON.parse(text) as { readonly error?: { readonly message: string } };
      responses[path] = [response.status, body.error?.message];
      reported[path] = reports.map((report) => `${report.source}${report.expected ? " expected" : ""}`);
    }
  } finally {
    await app.stop();
  }
  return { responses, reported };
}

const reporting = (reports: ErrorReport[]) =>
  unit({ provides: errorReporter, factory: () => (report: ErrorReport) => void reports.push(report) });

test("a server error keeps its message from the client and is reported once, by Flow or by the handler", async () => {
  const reports: ErrorReport[] = [];
  const { responses, reported } = await answers(
    defineApplication({
      modules: [
        http,
        trpcHttp,
        provideFlow([broken, taken, fine, identity]),
        providePlugs([router, reporting(reports)]),
      ],
    }),
    (app) => app.resolve(httpServer).url,
    reports,
  );
  assert.deepEqual(responses, {
    fine: [200, undefined],
    broken: [500, "Internal server error"],
    taken: [500, "Internal server error"],
    native: [500, "Internal server error"],
    protected: [500, "Internal server error"],
    mapped: [409, "Role admin exists"],
  });
  assert.deepEqual(reported, {
    fine: [],
    broken: ["openknot.expose"],
    taken: ["openknot.expose expected"],
    native: ["openknot.trpc"],
    protected: ["openknot.trpc"],
    mapped: [],
  });
});

test("a handler with native options reports too, and still calls the application's onError", async () => {
  const reports: ErrorReport[] = [];
  const seen: (string | undefined)[] = [];
  const handler = nodeTrpcHandler({
    options: () => ({ basePath: "/trpc/", onError: ({ path }) => void seen.push(path) }),
  });
  const server = nodeHttpServer({ handler });
  const { reported } = await answers(
    defineApplication({
      modules: [provideFlow([broken, taken, fine, identity]), providePlugs([server, router, reporting(reports)])],
    }),
    (app) => app.resolve(server).url,
    reports,
  );
  assert.deepEqual(reported.native, ["openknot.trpc"]);
  assert.deepEqual(seen, ["broken", "taken", "native", "protected", "mapped"]);
});
