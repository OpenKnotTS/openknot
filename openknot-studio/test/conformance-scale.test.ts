import { shortest } from "../src/code-coverage.ts";
import { base, flip, git, checkout, patchOf, policyCard, judge } from "./fixtures/conformance.ts";
import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

test("the time that a patch takes to be judged grows with what it changes and not with the square of the file: a new file of 100 KB, and a small edit in one", async (t) => {
  const withAudit = base
    .replace(
      'import { guard } from "@openknot-ts/flow";',
      'import { audit } from "./audit.ts";\nimport { guard } from "@openknot-ts/flow";',
    )
    .replace("access: policy }", "access: policy, audit }");
  const body = (count: number) => Array.from({ length: count }, (_, at) => `    const a${at} = ${at};`).join("\n");
  const auditFile = (count: number, value: string) =>
    `import { guard } from "@openknot-ts/flow";\nexport const audit = guard()({\n  run() {\n${body(count)}\n    return ${value};\n  },\n});\n`;
  const count = 4600;
  assert.ok(auditFile(count, "true").length > 100_000);
  const budget = 10_000;

  // A card of 100 KB that is new: the file is added, and the app takes it.
  const added = [
    { action: "add", kind: "guard", name: "audit", description: "Audits the exposure." },
    {
      action: "modify",
      kind: "expose",
      name: "endpoint",
      description: "Guards it.",
      target: { kind: "expose", name: "endpoint" },
      links: [{ to: "audit", relation: "guards" }],
    },
  ];
  {
    const { root, selection, dryRun } = await checkout(t);
    await writeFile(join(root, "app.ts"), withAudit);
    await writeFile(join(root, "audit.ts"), auditFile(count, "true"));
    git(root, "add", "-A");
    const patch = git(root, "diff", "--cached");
    git(root, "reset", "--quiet");
    git(root, "checkout", "--quiet", "--", "app.ts");
    await rm(join(root, "audit.ts"));
    const started = Date.now();
    const report = await judge(dryRun, selection, patch, added);
    const took = Date.now() - started;
    assert.deepEqual(report.conformance?.unexpected, []);
    assert.deepEqual(report.conformance?.missing, []);
    assert.ok(took < budget, `a new file of 100 KB took ${took} ms`);
  }
  // A small edit of a card in a file of 100 KB.
  {
    const { root, selection, dryRun } = await checkout(t, { "audit.ts": auditFile(count, "true") }, withAudit);
    await writeFile(join(root, "audit.ts"), auditFile(count, "false"));
    const patch = git(root, "diff");
    git(root, "checkout", "--quiet", "--", "audit.ts");
    const card = {
      action: "modify",
      kind: "guard",
      name: "audit",
      description: "Refuses.",
      target: { kind: "guard", name: "audit" },
    };
    const started = Date.now();
    const report = await judge(dryRun, selection, patch, [card]);
    const took = Date.now() - started;
    assert.deepEqual(report.conformance?.unexpected, []);
    assert.ok(took < budget, `a small edit in a file of 100 KB took ${took} ms`);
  }
});

test("a patch that changes 8000 lines is judged in time and in memory that grow with the lines, not with their square", async (t) => {
  const app = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
import { total } from "./table.ts";
const handler = command()({ run() { return total; } });
const endpoint = expose({ handler });
runApplication(defineApplication({ inputs: [endpoint] }));
`;
  const card = {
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
    const { root, selection, dryRun } = await checkout(t, { "table.ts": table(() => "") }, app);
    await writeFile(
      join(root, "table.ts"),
      table(() => " + 1"),
    );
    const patch = git(root, "diff");
    git(root, "checkout", "--quiet", "table.ts");

    const memory = process.memoryUsage().rss;
    const started = Date.now();
    const report = await judge(dryRun, selection, patch, [card]);
    const took = Date.now() - started;
    const grew = (process.memoryUsage().rss - memory) / 1e6;
    // No card has the file: every line that changed is not covered.
    assert.deepEqual(report.conformance?.unexpected, [`table.ts:1-${lines}`]);
    return { took, grew };
  }

  // The time is judged against the time of a quarter of the lines, taken under the same load: four times the lines take
  // about four times as long, and sixteen times as long is the square. A time in seconds says what the machine does.
  const small = await judged(2000);
  const large = await judged(8000);

  assert.ok(
    large.took < Math.max(small.took, 500) * 8,
    `2000 changed lines took ${small.took} ms, and 8000 took ${large.took} ms`,
  );
  assert.ok(large.grew < 300, `8000 changed lines grew the memory by ${large.grew.toFixed(0)} MB`);
});

test("an unterminated comment before a long table of rows is judged in time that grows with the rows, not their square", async (t) => {
  async function judged(rows: number) {
    const table = `export const table = [\n${Array.from({ length: rows }, (_, at) => `  { id: ${at}, name: "row ${at}", value: ${at} * 2 },`).join("\n")}\n];\n`;
    const app = base + table;
    const { root, selection, dryRun } = await checkout(t, {}, app);
    const patch = await patchOf(
      root,
      (text) =>
        text
          .replace("return true;", "return Date.now() > 0;")
          .replace("export const table", "/* note\nexport const table"),
      app,
    );
    const started = Date.now();
    const report = await judge(dryRun, selection, patch, [policyCard]);
    const took = Date.now() - started;
    // What the comment takes in is code that changes meaning: no card has it.
    assert.ok(report.conformance?.unexpected.length, JSON.stringify(report.conformance));
    return took;
  }

  // The time is judged against the time of a quarter of the rows, taken under the same load: four times the rows take about
  // four times as long, and sixteen times as long is the square. A time in seconds says what the machine does.
  const small = await judged(750);
  const large = await judged(3000);

  assert.ok(
    large < Math.max(small, 500) * 8,
    `an unterminated comment before 750 rows took ${small} ms, and before 3000 rows ${large} ms`,
  );
});

test("the way between two sequences is the same whichever way is found, and a short one against a long one is quick", () => {
  // The way that Myers' finds, as it was found before the table of distances was used for sequences of lengths that differ.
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
    // Some are long enough for the table to be kept in rows and its band to be made again where the way back leaves it.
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
  for (const length of [5000, 40_000]) {
    const long = Array.from({ length }, (_, at) => `t${at % 97}`);
    const started = Date.now();
    const found = shortest(long, ["comment"]);
    const took = Date.now() - started;
    assert.equal(found.removed.length, length);
    assert.deepEqual(found.inserted, [0]);
    assert.ok(took < 1000, `${length} tokens against 1 took ${took} ms`);
  }
});

test("a patch that adds, or takes out, a file of 15,000 lines is judged, and does not overflow the stack", async (t) => {
  const data = `${Array.from({ length: 15_000 }, (_, at) => `export const v${at} = ${at};`).join("\n")}\n`;
  // The file is added by the patch.
  {
    const { root, selection, dryRun } = await checkout(t);
    await writeFile(join(root, "app.ts"), flip(base));
    await writeFile(join(root, "data.ts"), data);
    git(root, "add", "-A");
    const patch = git(root, "diff", "--cached");
    git(root, "reset", "--quiet");
    git(root, "checkout", "--quiet", "--", "app.ts");
    await rm(join(root, "data.ts"));
    const report = await judge(dryRun, selection, patch, [policyCard]);
    // No card has the file: every line of it is not covered, and the card of the policy is.
    assert.deepEqual(report.conformance?.unexpected, ["data.ts:1-15000"]);
  }
  // The file is taken out by the patch.
  {
    const { root, selection, dryRun } = await checkout(t, { "data.ts": data });
    await writeFile(join(root, "app.ts"), flip(base));
    await rm(join(root, "data.ts"));
    const patch = git(root, "diff");
    git(root, "checkout", "--quiet", "--", ".");
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, ["data.ts:1-15000 (removed)"]);
  }
});

test("a short sequence against a long one is found in time, and the table that finds it is not kept", () => {
  const long = Array.from({ length: 100_000 }, (_, at) => `t${at % 97}`);
  const short = Array.from({ length: 200 }, (_, at) => `t${(at * 7) % 97}`);
  const started = Date.now();
  const found = shortest(long, short);
  const took = Date.now() - started;
  assert.equal(found.removed.length + found.inserted.length >= long.length - short.length, true);
  assert.ok(took < 2000, `100000 tokens against 200 took ${took} ms`);
});

test("a table of 4000 rows that a loader of 10 lines replaces is judged in time and in memory that do not grow with the square", async (t) => {
  const rows = 4000;
  const table = `export const table = [\n${Array.from({ length: rows }, (_, at) => `  { id: ${at}, name: "row ${at}", value: ${at} * 2 },`).join("\n")}\n];\n`;
  const loader = [
    "export const table = await (async () => {",
    '  const { readFile } = await import("node:fs/promises");',
    '  const text = await readFile(new URL("./table.json", import.meta.url), "utf8");',
    "  return JSON.parse(text) as { id: number; name: string; value: number }[];",
    "})();",
    "",
  ].join("\n");
  const app = base + table;
  const { root, selection, dryRun } = await checkout(t, {}, app);
  const patch = await patchOf(
    root,
    (text) => text.replace("return true;", "return Date.now() > 0;").replace(table, loader),
    app,
  );
  const before = process.memoryUsage().rss;
  const started = Date.now();
  const report = await judge(dryRun, selection, patch, [policyCard]);
  const took = Date.now() - started;
  const grew = Math.round((process.memoryUsage().rss - before) / 1e6);
  t.diagnostic(
    `4000 rows to 10 lines: ${took} ms, rss +${grew} MB, peak rss ${Math.round(process.resourceUsage().maxRSS / 1e3)} MB`,
  );

  assert.ok(report.conformance?.unexpected.length, JSON.stringify(report.conformance));
  assert.ok(took < 15_000, `4000 rows replaced by a loader took ${took} ms`);
  assert.ok(grew < 1000, `4000 rows replaced by a loader grew the memory by ${grew} MB`);
});
