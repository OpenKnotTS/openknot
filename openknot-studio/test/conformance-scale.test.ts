import { conformance } from "../src/architecture.ts";
import { blueprintDiff } from "../src/blueprint-diff.ts";
import { shortest } from "../src/code-coverage.ts";
import { base, flip, git, checkout, judge, strays } from "./fixtures/conformance.ts";
import { policyKnot, resolveIn } from "./fixtures/plan.ts";
import type { AskedKnot } from "./fixtures/plan.ts";
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

/** The CPU time that this process has taken since `start`, in ms: the work itself, and not how long the machine took to get to it. */
function cpuMsSince(start: NodeJS.CpuUsage) {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
}

/** What an operation on an input of a size takes, as `cpuMsSince` tells it. */
type Measure = (size: number) => number | Promise<number>;

/**
 * What an operation takes for each of the sizes, which are the largest first: the first runs also compile the code, which is little
 * of the time of the largest and would be most of the smallest's. Times that are not `linear` are measured once more, and the least
 * of each size is what it takes: what the machine was doing meanwhile slows one round, and a cost that is there slows both.
 */
async function leastOf(measure: Measure, sizes: number[], linear: (least: number[]) => boolean) {
  const least = sizes.map(() => Infinity);
  for (let round = 0; round < 2 && !(round && linear(least)); round++) {
    for (const [at, size] of sizes.entries()) {
      least[at] = Math.min(least[at]!, await measure(size));
    }
  }
  return least;
}

/**
 * For an operation that has no fixed cost: the time is judged against the time of a sixteenth of the input. Sixteen times the input
 * takes about sixteen times as long, and its square is 256 times as long. The floor is only there so that a time that rounds to
 * nothing is not divided by.
 */
async function assertLinear(t: TestContext, measure: Measure, size: number, what: string) {
  const linear = ([large = 0, small = 0]: number[]) => large < Math.max(small, 5) * 64;
  const least = await leastOf(measure, [size * 16, size], linear);
  const [large = 0, small = 0] = least;
  const times = `${what}: ${size} and ${size * 16} took ${small.toFixed(1)} and ${large.toFixed(1)} ms CPU`;
  assert.ok(linear(least), times);
  t.diagnostic(times);
}

/** Run the same diff and conformance check as the analysis worker here, where CPU and RSS are measured. */
async function measureJudgment(
  t: TestContext,
  before: Record<string, string>,
  changes: Record<string, string>,
  knots: AskedKnot[],
) {
  const { "app.ts": app, ...extra } = before;
  const { root, selection } = await checkout(t, extra, app);
  const { root: preview } = await checkout(t, extra, app);
  for (const [file, text] of Object.entries(changes)) {
    await writeFile(join(preview, file), text);
  }
  git(preview, "add", "-A");
  const patch = git(preview, "diff", "--cached");
  const files = Object.keys(changes).map((path) => ({ path, status: Object.hasOwn(before, path) ? "M" : "A" }));
  const memory = process.memoryUsage().rss;
  const started = performance.now();
  const cpu = process.cpuUsage();
  const { judged } = await blueprintDiff(
    root,
    preview,
    root,
    selection.applicationId,
    files,
    selection.container,
    (observed) => {
      const plan = resolveIn(observed.base.graph, knots);
      assert.ok("knots" in plan, JSON.stringify(plan));
      return conformance({ knots: plan.knots }, observed, patch, files);
    },
  );
  const timing = { cpuMs: cpuMsSince(cpu), elapsedMs: performance.now() - started };
  const growth = (process.memoryUsage().rss - memory) / 1e6;
  assert.ok(judged);
  return { report: judged, timing, growth };
}

/**
 * For an operation that has a fixed cost, which is most of its time for a small input (the analysis of the workspace that a patch
 * is judged in): the ratio of two times cannot tell it from the growth. The growth is the increment from the smallest input. The
 * times are of a size, four times it and sixteen times it, and the increment to sixteen times is five times the increment to four
 * times when the cost is linear, and seventeen times when it is quadratic: eleven is between them. The ratio uses CPU time
 * in the Studio process, where the diff runs, to exclude scheduling delays and compiler subprocesses. The 5 ms floor keeps
 * timing noise near zero from dominating the ratio. What is returned is the time of four times the size.
 */
async function assertLinearGrowth(t: TestContext, measure: Measure, size: number, what: string) {
  const linear = ([sixteen = 0, four = 0, one = 0]: number[]) => sixteen - one < Math.max(four - one, 5) * 11;
  const least = await leastOf(measure, [size * 16, size * 4, size], linear);
  const [sixteen = 0, four = 0, one = 0] = least;
  const cpu = [one, four, sixteen].map((ms) => ms.toFixed(1)).join(", ");
  const times = `${what}: ${size}, ${size * 4} and ${size * 16} took ${cpu} ms CPU`;
  assert.ok(linear(least), times);
  t.diagnostic(times);
  return four;
}

test("the time that a patch takes to be judged grows with what it changes and not with the square of the file: a new file of 200 KB, and a small edit in one", async (t) => {
  const withAudit = base
    .replace(
      'import { guard } from "@openknot-ts/flow";',
      'import { audit } from "./audit.ts";\nimport { guard } from "@openknot-ts/flow";',
    )
    .replace("access: policy }", "access: policy, audit }");
  const body = (count: number) => Array.from({ length: count }, (_, at) => `    const a${at} = ${at};`).join("\n");
  const auditFile = (count: number, value: string) =>
    `import { guard } from "@openknot-ts/flow";\nexport const audit = guard()({\n  run() {\n${body(count)}\n    return ${value};\n  },\n});\n`;
  assert.ok(auditFile(9600, "true").length > 200_000);

  // A knot that is new: the file is added, and the app takes it.
  const added: AskedKnot[] = [
    { action: "add", kind: "guard", name: "audit", description: "Audits the exposure." },
    {
      action: "modify",
      kind: "expose",
      name: "endpoint",
      description: "Guards it.",
      target: { kind: "expose", name: "endpoint" },
      links: [
        { to: { kind: "guard", name: "policy" }, relation: "guards" },
        { to: "audit", relation: "guards" },
        { to: { kind: "command", name: "handler" }, relation: "handler" },
      ],
    },
  ];
  /** What judging a new file of this many statements takes. */
  async function judgedAdded(count: number) {
    const { report, timing } = await measureJudgment(
      t,
      { "app.ts": base },
      { "app.ts": withAudit, "audit.ts": auditFile(count, "true") },
      added,
    );
    assert.deepEqual(strays(report), []);
    assert.deepEqual(report.missing, []);
    return timing.cpuMs;
  }
  /** What judging a small edit of a knot in a file of this many statements takes. */
  async function judgedEdit(count: number) {
    const knot: AskedKnot = {
      action: "modify",
      kind: "guard",
      name: "audit",
      description: "Refuses.",
      target: { kind: "guard", name: "audit" },
    };
    const { report, timing } = await measureJudgment(
      t,
      { "app.ts": withAudit, "audit.ts": auditFile(count, "true") },
      { "audit.ts": auditFile(count, "false") },
      [knot],
    );
    assert.deepEqual(strays(report), []);
    return timing.cpuMs;
  }

  // The sizes are of 50, 200 and 800 KB. A file of 200 KB (9600 statements) is also judged in a bounded time, whatever the cost
  // that does not grow with it: the CPU time of the process, which is the work that judging takes, and not how long the machine
  // took to get round to it.
  const budget = 10_000;
  const newFile = await assertLinearGrowth(t, judgedAdded, 2400, "judging a new file of statements");
  assert.ok(newFile < budget, `a new file of 200 KB took ${newFile.toFixed(0)} ms CPU`);
  const edit = await assertLinearGrowth(t, judgedEdit, 2400, "judging a small edit in a file of statements");
  assert.ok(edit < budget, `a small edit in a file of 200 KB took ${edit.toFixed(0)} ms CPU`);
});

test("a patch that changes 8000 lines is judged in time and in memory that grow with the lines, not with their square", async (t) => {
  const app = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
import { total } from "./table.ts";
const handler = command()({ run() { return total; } });
const endpoint = expose({ handler });
runApplication(defineApplication({ inputs: [endpoint] }));
`;
  const knot: AskedKnot = {
    action: "modify",
    kind: "command",
    name: "handler",
    description: "Returns it.",
    target: { kind: "command", name: "handler" },
  };
  /** What judging a patch that changes this many lines takes: the time and the memory. */
  async function judged(lines: number) {
    const table = (plus: (line: number) => string) =>
      `${Array.from({ length: lines }, (_, at) => `export const v${at} = ${at}${plus(at)};`).join("\n")}\nexport const total = 0;\n`;
    const { report, timing, growth } = await measureJudgment(
      t,
      { "app.ts": app, "table.ts": table(() => "") },
      { "table.ts": table(() => " + 1") },
      [knot],
    );
    // No knot has the file: every line that changed is not covered.
    assert.deepEqual(strays(report), [`table.ts:1-${lines}`]);
    grew = Math.max(grew, growth);
    return timing.cpuMs;
  }

  let grew = 0;
  await assertLinearGrowth(t, judged, 500, "judging a patch of changed lines");
  // The memory is the most that a run took: a later one finds what the process already has.
  t.diagnostic(`8000 changed lines grew the memory by up to ${grew.toFixed(0)} MB`);
  assert.ok(grew < 300, `8000 changed lines grew the memory by up to ${grew.toFixed(0)} MB`);
});

test("an unterminated comment before a long table of rows is judged in time that grows with the rows, not their square", async (t) => {
  async function judged(rows: number) {
    const table = `export const table = [\n${Array.from({ length: rows }, (_, at) => `  { id: ${at}, name: "row ${at}", value: ${at} * 2 },`).join("\n")}\n];\n`;
    const app = base + table;
    const changed = app
      .replace("return true;", "return Date.now() > 0;")
      .replace("export const table", "/* note\nexport const table");
    const { report, timing } = await measureJudgment(t, { "app.ts": app }, { "app.ts": changed }, [policyKnot]);
    // What the comment takes in is code that changes meaning: no knot has it.
    assert.ok(strays(report).length, JSON.stringify(report));
    return timing.cpuMs;
  }

  await assertLinearGrowth(t, judged, 1000, "judging an unterminated comment before rows");
});

test("within the search bound the edit positions match unbounded Myers", () => {
  const myers = (a: string[], b: string[]) => {
    let from = 0;
    while (from < a.length && from < b.length && a[from] === b[from]) {
      from++;
    }
    let toA = a.length;
    let toB = b.length;
    while (toA > from && toB > from && a[toA - 1] === b[toB - 1]) {
      toA--;
      toB--;
    }
    const x = a.slice(from, toA);
    const y = b.slice(from, toB);
    const max = x.length + y.length;
    const trace: Int32Array[] = [];
    const reach = new Int32Array(2 * max + 2);
    const at = (k: number) => k + max;
    let found = max === 0 ? 0 : -1;
    for (let d = 0; found < 0; d++) {
      trace.push(reach.slice(at(-d), at(d) + 1));
      for (let k = -d; k <= d && found < 0; k += 2) {
        let i =
          k === -d || (k !== d && reach[at(k - 1)]! < reach[at(k + 1)]!) ? reach[at(k + 1)]! : reach[at(k - 1)]! + 1;
        let j = i - k;
        while (i < x.length && j < y.length && x[i] === y[j]) {
          i++;
          j++;
        }
        reach[at(k)] = i;
        if (i >= x.length && j >= y.length) {
          found = d;
        }
      }
    }
    const removed: number[] = [];
    const inserted: number[] = [];
    let i = x.length;
    let j = y.length;
    for (let d = found; d > 0; d--) {
      const before = trace[d]!;
      const k = i - j;
      const down = k === -d || (k !== d && before[k - 1 + d]! < before[k + 1 + d]!);
      const previous = down ? k + 1 : k - 1;
      i = before[previous + d]!;
      j = i - previous;
      if (down) {
        inserted.push(from + j);
      } else {
        removed.push(from + i);
      }
    }
    return { removed: removed.sort((p, q) => p - q), inserted: inserted.sort((p, q) => p - q) };
  };
  let seed = 3;
  const random = (limit: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % limit;
  };
  for (let round = 0; round < 3600; round++) {
    const letters = 1 + random(6);
    const lopsided = round % 3 === 0;
    // Some edit paths cross a checkpoint and require replay during backtracking.
    const long = round % 7 === 0;
    const first = Array.from({ length: long ? 150 + random(300) : lopsided ? 20 + random(80) : random(40) }, () =>
      String(random(letters)),
    );
    const second = Array.from({ length: long ? 3 + random(25) : lopsided ? random(4) : random(40) }, () =>
      String(random(letters)),
    );
    const [a, b] = round % 2 ? [first, second] : [second, first];
    const found = shortest(a, b);
    assert.deepEqual(
      { removed: found.removed.sort((p, q) => p - q), inserted: found.inserted.sort((p, q) => p - q) },
      myers(a, b),
      JSON.stringify({ a, b }),
    );
  }
});

test("a long sequence against one token is found in time that grows with the long one", async (t) => {
  const found = (length: number) => {
    const long = Array.from({ length }, (_, at) => `t${at % 97}`);
    const start = process.cpuUsage();
    const way = shortest(long, ["comment"]);
    const took = cpuMsSince(start);
    assert.equal(way.removed.length, length);
    assert.deepEqual(way.inserted, [0]);
    return took;
  };

  await assertLinear(t, found, 5000, "tokens against 1");
});

test("a patch that adds, or takes out, a file of 15,000 lines is judged, and does not overflow the stack", async (t) => {
  const data = `${Array.from({ length: 15_000 }, (_, at) => `export const v${at} = ${at};`).join("\n")}\n`;
  // The file is added by the patch.
  {
    const { root, selection } = await checkout(t);
    await writeFile(join(root, "app.ts"), flip(base));
    await writeFile(join(root, "data.ts"), data);
    git(root, "add", "-A");
    const patch = git(root, "diff", "--cached");
    git(root, "reset", "--quiet");
    git(root, "checkout", "--quiet", "--", "app.ts");
    await rm(join(root, "data.ts"));
    const report = await judge(root, selection, patch, [policyKnot]);
    // No knot has the file: every line of it is not covered, and the knot of the policy is.
    assert.deepEqual(strays(report.conformance), ["data.ts:1-15000"]);
  }
  // The file is taken out by the patch.
  {
    const { root, selection } = await checkout(t, { "data.ts": data });
    await writeFile(join(root, "app.ts"), flip(base));
    await rm(join(root, "data.ts"));
    const patch = git(root, "diff");
    git(root, "checkout", "--quiet", "--", ".");
    const report = await judge(root, selection, patch, [policyKnot]);
    assert.deepEqual(strays(report.conformance), ["data.ts:1-15000 (removed)"]);
  }
});

test("a way that is longer than the search is bounded to is still a way from one sequence to the other, and sequences that share nothing are quick", () => {
  let seed = 11;
  const random = (limit: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % limit;
  };
  /** What the way leaves of each sequence is the same sequence, and each position is in its sequence once. */
  const assertWay = (a: string[], b: string[]) => {
    const { removed, inserted } = shortest(a, b);
    assert.equal(new Set(removed).size, removed.length);
    assert.equal(new Set(inserted).size, inserted.length);
    assert.ok(removed.every((at) => at >= 0 && at < a.length) && inserted.every((at) => at >= 0 && at < b.length));
    const out = new Set(removed);
    const put = new Set(inserted);
    assert.deepEqual(
      a.filter((_, at) => !out.has(at)),
      b.filter((_, at) => !put.has(at)),
    );
  };
  // Two random sequences of a few letters are some thousands of steps apart: more than the search is bounded to.
  for (const letters of [2, 3, 8]) {
    for (const [first, second] of [
      [3000, 3000],
      [2500, 4100],
    ] as const) {
      assertWay(
        Array.from({ length: first }, () => String(random(letters))),
        Array.from({ length: second }, () => String(random(letters))),
      );
    }
  }
  // The second has an element more after each of the first: forty thousand steps apart, found in time that grows with the length.
  const lines = 40_000;
  const a = Array.from({ length: lines }, (_, at) => `a${at}`);
  const b = a.flatMap((element, at) => [element, `extra${at}`]);
  const started = process.cpuUsage();
  assertWay(a, b);
  const took = cpuMsSince(started);
  assert.ok(took < 5000, `${lines} elements took ${took} ms CPU`);
});

test("a short sequence against a long one is found in time that grows with the long one", async (t) => {
  /** What finding the way between a sequence of 200 tokens and one of this many takes. */
  const found = (length: number) => {
    const long = Array.from({ length }, (_, at) => `t${at % 97}`);
    const short = Array.from({ length: 200 }, (_, at) => `t${(at * 7) % 97}`);
    const start = process.cpuUsage();
    const way = shortest(long, short);
    const took = cpuMsSince(start);
    assert.equal(way.removed.length + way.inserted.length >= long.length - short.length, true);
    return took;
  };

  await assertLinear(t, found, 6250, "tokens against 200");
});

test("a sequence that is a twenty-fifth of another, both growing, is found in time that grows with their length, not with their product", async (t) => {
  /** What finding the way between a sequence of this many tokens and one of a twenty-fifth of that takes. */
  const found = (length: number) => {
    const long = Array.from({ length }, (_, at) => `t${at % 97}`);
    const short = Array.from({ length: length / 25 }, (_, at) => `t${(at * 7) % 97}`);
    const start = process.cpuUsage();
    const way = shortest(long, short);
    const took = cpuMsSince(start);
    const out = new Set(way.removed);
    const put = new Set(way.inserted);
    assert.deepEqual(
      long.filter((_, at) => !out.has(at)),
      short.filter((_, at) => !put.has(at)),
    );
    return took;
  };

  // From here on the two are further apart than the search is bounded to, which is what makes the time grow with the length.
  await assertLinear(t, found, 25_000, "tokens against a twenty-fifth of them");
});

test("a table of 16000 rows that a loader of 10 lines replaces is judged in time and in memory that do not grow with the square", async (t) => {
  const loader = [
    "export const table = await (async () => {",
    '  const { readFile } = await import("node:fs/promises");',
    '  const text = await readFile(new URL("./table.json", import.meta.url), "utf8");',
    "  return JSON.parse(text) as { id: number; name: string; value: number }[];",
    "})();",
    "",
  ].join("\n");
  /** What judging the replacement of a table of this many rows by the loader takes: the time and the memory. */
  async function judged(rows: number) {
    const table = `export const table = [\n${Array.from({ length: rows }, (_, at) => `  { id: ${at}, name: "row ${at}", value: ${at} * 2 },`).join("\n")}\n];\n`;
    const app = base + table;
    const changed = app.replace("return true;", "return Date.now() > 0;").replace(table, loader);
    const { report, timing, growth } = await measureJudgment(t, { "app.ts": app }, { "app.ts": changed }, [policyKnot]);
    const grew = Math.round(growth);
    t.diagnostic(
      `${rows} rows to 10 lines: ${timing.elapsedMs.toFixed(0)} ms, rss change ${grew} MB, peak rss ${Math.round(process.resourceUsage().maxRSS / 1e3)} MB`,
    );
    assert.ok(strays(report).length, JSON.stringify(report));
    mostGrew = Math.max(mostGrew, grew);
    return timing.cpuMs;
  }

  let mostGrew = 0;
  await assertLinearGrowth(t, judged, 1000, "judging the replacement of rows by a loader");
  // The memory is the most that a run took: a later one finds what the process already has.
  assert.ok(mostGrew < 1000, `16000 rows replaced by a loader grew the memory by up to ${mostGrew} MB`);
});
