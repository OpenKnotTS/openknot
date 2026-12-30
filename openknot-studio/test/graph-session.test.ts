import { withApplicationGraphs } from "../src/application-graph.ts";
import type { ContainerEntry } from "../src/graph.ts";
import { analysisIdleMs } from "../src/limits.ts";
import {
  containerInChild,
  containersInChild,
  graphInChild,
  restartAnalysis,
  stopAnalyses,
} from "../src/plan-analysis.ts";
import { texts } from "../src/texts/index.ts";
import { connectStudioIn, declarationOf, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import type { TestContext } from "node:test";

const flow = `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
import { defineApplication, runApplication } from "@openknot-ts/wire";
export const flow = provideFlow([expose({})]);
runApplication(defineApplication({ modules: [flow] }));
`;
const behavior = `import { standalone } from "@openknot-ts/behavior";\nexport const behavior = standalone({});\n`;

/** The processes that read a folder: what the analysis of it started, whichever way it ended up. */
const analysing = (root: string) => {
  try {
    return execFileSync("pgrep", ["-f", "--", `--openknot-plan-analysis ${realpathSync(root)}`], { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)
      .map(Number);
  } catch (error) {
    // pgrep ends with 1 when it finds none.
    if ((error as { status?: number }).status === 1) {
      return [];
    }
    throw error;
  }
};

/** The compiler that a process of an analysis holds: the only process that it has while it waits for a request. */
const compilerOf = (child: number) => {
  const pids = execFileSync("pgrep", ["-P", String(child)], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean);
  assert.equal(pids.length, 1, "the process holds one compiler");
  return Number(pids[0]);
};

const exists = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const gone = async (root: string) => {
  // The end of a process is told to this one by an event: a turn of the loop is waited for at least once.
  let tries = 0;
  do {
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (analysing(root).length && ++tries < 100);
  return analysing(root);
};

const signal = () => new AbortController().signal;
const timed = async <T>(work: Promise<T>) => {
  const start = performance.now();
  const result = await work;
  return { result, ms: performance.now() - start };
};

async function workspace(t: TestContext, files: Record<string, string>) {
  const root = await temporaryWorkspace(t, "graph-session-");
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(root, name), text);
  }
  return root;
}

const declarations = (result: Awaited<ReturnType<typeof graphInChild>>) =>
  result.structuredContent.applications.map(declarationOf);

/** The Flow that a graph request selected, and its graph. */
const selected = ({ structuredContent }: Awaited<ReturnType<typeof graphInChild>>) => {
  assert.ok("selectedApplicationId" in structuredContent, "the workspace has a target");
  return { applicationId: structuredContent.selectedApplicationId, graph: structuredContent.descriptionGraph };
};

test(
  "a second read of an unchanged workspace is answered by the same process from what it holds",
  { timeout: 240_000 },
  async (t) => {
    const root = await workspace(t, { "app.ts": flow });
    const first = await timed(graphInChild(root, undefined, signal()));
    const [child] = analysing(root);
    assert.ok(child, "the workspace has a process of its own");
    const second = await timed(graphInChild(root, undefined, signal()));
    assert.deepEqual(second.result, first.result);
    assert.deepEqual(analysing(root), [child]);
    assert.ok(
      second.ms * 5 < first.ms,
      `the second read (${second.ms} ms) is far faster than the first (${first.ms} ms)`,
    );
  },
);

test("an edited source, a new root and a deleted root are in the next read", { timeout: 240_000 }, async (t) => {
  const root = await workspace(t, { "app.ts": flow });
  assert.deepEqual(declarations(await graphInChild(root, undefined, signal())), ["flow"]);

  await writeFile(
    join(root, "app.ts"),
    flow.replace("export const flow", "export const renamed").replace("modules: [flow]", "modules: [renamed]"),
  );
  assert.deepEqual(declarations(await graphInChild(root, undefined, signal())), ["renamed"]);

  await writeFile(join(root, "other.ts"), behavior);
  assert.deepEqual(declarations(await graphInChild(root, undefined, signal())), ["renamed", "behavior"]);

  await rm(join(root, "other.ts"));
  assert.deepEqual(declarations(await graphInChild(root, undefined, signal())), ["renamed"]);
});

test("a change of the configuration of the compiler is in the next read", { timeout: 240_000 }, async (t) => {
  // The Flow is in a module that the app imports by an alias: it is the app's own, and the container uses it, when `paths` say where.
  const config = (paths: object) =>
    JSON.stringify({
      extends: join(import.meta.dirname, "../../tsconfig.base.json"),
      compilerOptions: { types: [], incremental: false, paths },
      include: ["**/*.ts"],
      exclude: ["node_modules"],
    });
  const root = await workspace(t, {
    "app.ts": `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { flow } from "@lib/flow";
runApplication(defineApplication({ modules: [flow] }));
`,
    "tsconfig.json": config({}),
  });
  await mkdir(join(root, "lib"));
  await writeFile(
    join(root, "lib/flow.ts"),
    `import { expose } from "@openknot-ts/flow";
import { provideFlow } from "@openknot-ts/flow/wire";
export const flow = provideFlow([expose({})]);
`,
  );
  const containers = async () => {
    const { applicationId } = selected(await graphInChild(root, undefined, signal()));
    return (await containersInChild(root, applicationId!, signal())).containers;
  };
  assert.deepEqual(await containers(), []);

  await writeFile(join(root, "tsconfig.json"), config({ "@lib/*": ["./lib/*"] }));
  assert.equal((await containers()).length, 1);
});

test(
  "the containers of a Flow come after its graph, from the same generation, and are what the Flow lists",
  { timeout: 240_000 },
  async (t) => {
    const root = await workspace(t, { "app.ts": flow });
    const expected = await withApplicationGraphs(root, [], (targets) => {
      const target = targets.find((target) => declarationOf(target) === "flow")!;
      return {
        applicationId: target.id,
        containers: target.containers().map(({ id, name, file, line, launch, ambiguous, describe }) => ({
          entry: {
            id,
            name,
            file,
            line,
            launch: launch!,
            ...(ambiguous ? { ambiguous } : {}),
          } satisfies ContainerEntry,
          graph: describe(),
        })),
      };
    });
    assert.equal(expected.containers.length, 1);
    const signalOf = signal();
    const opened = await timed(graphInChild(root, expected.applicationId, signalOf));
    assert.equal(selected(opened.result).applicationId, expected.applicationId);
    // The graph has no container in it: they are asked of the process, which has them ready.
    assert.ok(!("containers" in (selected(opened.result).graph as object)));
    const listed = await timed(containersInChild(root, expected.applicationId, signalOf));
    assert.deepEqual(
      listed.result.containers,
      expected.containers.map(({ entry }) => entry),
    );
    assert.deepEqual(analysing(root).length, 1);

    // A container is read from memory, and is the graph that the Flow describes for it.
    const [{ entry, graph }] = expected.containers as [(typeof expected.containers)[number]];
    const read = await timed(containerInChild(root, expected.applicationId, entry.id, signalOf));
    assert.deepEqual(read.result, graph);
    assert.ok(
      read.ms * 5 < opened.ms,
      `a container (${read.ms} ms) is read from memory, not analysed (${opened.ms} ms)`,
    );
    assert.deepEqual(await containerInChild(root, expected.applicationId, "missing", signalOf), { missing: true });
    assert.deepEqual(await containersInChild(root, "missing", signalOf), { containers: [] });
  },
);

test(
  "the next request starts a new process when the one of the workspace is killed",
  { timeout: 240_000 },
  async (t) => {
    const root = await workspace(t, { "app.ts": flow });
    const before = await graphInChild(root, undefined, signal());
    const [child] = analysing(root);
    assert.ok(child);
    process.kill(child, "SIGKILL");
    assert.deepEqual(await gone(root), []);
    assert.deepEqual(await graphInChild(root, undefined, signal()), before);
    const [again] = analysing(root);
    assert.ok(again && again !== child, "a process of its own was started");
  },
);

test("the workspace is read again when the compiler that held it was killed", { timeout: 240_000 }, async (t) => {
  const root = await workspace(t, { "app.ts": flow });
  const { applicationId } = selected(await graphInChild(root, undefined, signal()));
  const [child] = analysing(root);
  assert.ok(child);
  const compiler = compilerOf(child);
  process.kill(compiler, "SIGKILL");
  // A killed process is there until the one that started it has seen that it ended.
  while (exists(compiler)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  // The containers were not asked for before, so that they are read by the compiler.
  assert.equal((await containersInChild(root, applicationId!, signal())).containers.length, 1);
  assert.deepEqual(analysing(root), [child]);
  assert.notEqual(compilerOf(child), compiler);
});

test("a request that is cancelled leaves the process, and the others, alone", { timeout: 240_000 }, async (t) => {
  const root = await workspace(t, { "app.ts": flow });
  await graphInChild(root, undefined, signal());
  const [child] = analysing(root);
  assert.ok(child);

  const cancelled = new AbortController();
  const doomed = graphInChild(root, undefined, cancelled.signal);
  const survivor = graphInChild(root, undefined, signal());
  cancelled.abort(new Error("cancelled"));
  await assert.rejects(doomed, { message: "cancelled" });
  assert.equal((await survivor).structuredContent.applications.length, 1);
  assert.deepEqual(analysing(root), [child]);
});

test("a request queued behind a crash is answered by a new process", { timeout: 240_000 }, async (t) => {
  const root = await workspace(t, { "app.ts": flow });
  const first = graphInChild(root, undefined, signal());
  const queued = graphInChild(root, undefined, signal());
  const [child] = analysing(root);
  assert.ok(child);
  process.kill(child, "SIGKILL");
  await assert.rejects(first);
  assert.equal((await queued).structuredContent.applications.length, 1);
  assert.notEqual(analysing(root)[0], child);
});

test(
  "a restart replaces a process that works: the request that it works on fails with why, and those that wait are answered",
  { timeout: 240_000 },
  async (t) => {
    const root = await workspace(t, { "app.ts": flow });
    const working = graphInChild(root, undefined, signal());
    const waiting = graphInChild(root, undefined, signal());
    const [child] = analysing(root);
    assert.ok(child);
    restartAnalysis(root);
    await assert.rejects(working, { message: texts.plan.analysisRestarted });
    assert.equal((await waiting).structuredContent.applications.length, 1);
    const [again] = analysing(root);
    assert.ok(again && again !== child, "a process of its own was started");

    // A process that has nothing to do keeps what it read.
    restartAnalysis(root);
    assert.equal((await graphInChild(root, undefined, signal())).structuredContent.applications.length, 1);
    assert.deepEqual(analysing(root), [again]);
  },
);

test(
  "a process that has nothing to do is ended, and the next request starts another",
  { timeout: 240_000 },
  async (t) => {
    const root = await workspace(t, { "app.ts": flow });
    // Only the timers of the analysis are held: `gone` waits with the real ones, once they are restored.
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await graphInChild(root, undefined, signal());
    const [child] = analysing(root);
    assert.ok(child);

    // A request starts the wait again.
    t.mock.timers.tick(analysisIdleMs - 1);
    await graphInChild(root, undefined, signal());
    t.mock.timers.tick(analysisIdleMs - 1);
    assert.deepEqual(analysing(root), [child]);

    // A process that works is not ended, however long it takes.
    const working = graphInChild(root, undefined, signal());
    t.mock.timers.tick(analysisIdleMs * 2);
    assert.equal((await working).structuredContent.applications.length, 1);
    assert.deepEqual(analysing(root), [child]);

    // One that is asked as soon as the idle process is let go of is answered by a new one.
    t.mock.timers.tick(analysisIdleMs);
    assert.equal((await graphInChild(root, undefined, signal())).structuredContent.applications.length, 1);
    t.mock.timers.tick(analysisIdleMs);
    t.mock.timers.reset();
    assert.deepEqual(await gone(root), []);
  },
);

test("a request that is cancelled before it is sent is never sent", { timeout: 240_000 }, async (t) => {
  const root = await workspace(t, { "app.ts": flow });
  stopAnalyses();
  const sent: string[] = [];
  const fork = childProcess.fork;
  const mock = t.mock.method(childProcess, "fork", (...args: Parameters<typeof fork>) => {
    const child = fork(...args);
    const send = child.send.bind(child) as (...message: unknown[]) => boolean;
    child.send = (...message: unknown[]) => {
      sent.push((message[0] as { kind: string }).kind);
      return send(...message);
    };
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  const cancelled = new AbortController();
  const first = graphInChild(root, undefined, signal());
  // The process is busy with the first request: this one waits for it, and is cancelled there.
  const withdrawn = containersInChild(root, "static:flow:none", cancelled.signal);
  cancelled.abort(new Error("withdrawn"));
  await assert.rejects(withdrawn, { message: "withdrawn" });
  await first;
  await graphInChild(root, undefined, signal());
  assert.deepEqual(sent, ["graph", "graph"]);
});

test(
  "a request that is asked while the containers are found is answered before the list is",
  { timeout: 240_000 },
  async (t) => {
    const launch = (name: string) =>
      `import { defineApplication, runApplication } from "@openknot-ts/wire";\nimport { flow } from "./flow.ts";\nexport const ${name} = defineApplication({ modules: [flow] });\nrunApplication(${name});\n`;
    const root = await workspace(t, {
      "flow.ts": `import { expose } from "@openknot-ts/flow";\nimport { provideFlow } from "@openknot-ts/flow/wire";\nexport const flow = provideFlow([expose({})]);\n`,
      "a.ts": launch("a"),
      "b.ts": launch("b"),
      "c.ts": launch("c"),
    });
    const { applicationId } = selected(await graphInChild(root, undefined, signal()));
    const order: string[] = [];
    const listed = containersInChild(root, applicationId!, signal()).then((list) => {
      order.push("containers");
      return list;
    });
    const read = graphInChild(root, undefined, signal()).then((result) => {
      order.push("graph");
      return result;
    });
    const [list] = await Promise.all([listed, read]);
    assert.deepEqual(order, ["graph", "containers"]);
    assert.equal(list.containers.length, 3);
  },
);

test(
  "no process of the analysis is left when the processes are stopped, or when the server is closed",
  { timeout: 240_000 },
  async (t) => {
    const root = await workspace(t, { "app.ts": flow });
    await graphInChild(root, undefined, signal());
    assert.equal(analysing(root).length, 1);
    stopAnalyses();
    assert.deepEqual(await gone(root), []);

    const { client } = await connectStudioIn(root);
    const result = await client.callTool({ name: "studio_graph", arguments: {} }, undefined, { timeout: 180_000 });
    assert.notEqual(result.isError, true);
    assert.equal(analysing(root).length, 1);
    await client.close();
    assert.deepEqual(await gone(root), []);
  },
);

test("a host that connects starts no analysis before the graph is asked for", { timeout: 200_000 }, async (t) => {
  const root = await workspace(t, { "flow.ts": flow });
  const { client } = await connectStudioIn(root);
  t.after(() => client.close());
  const opened = await client.callTool({ name: "graph", arguments: {} });
  assert.notEqual(opened.isError, true);
  assert.deepEqual(analysing(root), []);

  const read = await client.callTool({ name: "studio_graph", arguments: {} }, undefined, { timeout: 180_000 });
  assert.notEqual(read.isError, true);
  assert.equal(analysing(root).length, 1);
});
