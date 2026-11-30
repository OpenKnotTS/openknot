import { patchRuns } from "../src/code-coverage.ts";
import { base, flip, checkout, patchOf, policyCard, judge, refused } from "./fixtures/conformance.ts";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

test("another statement on the line of a node of a card is judged by itself", async (t) => {
  await refused(
    t,
    (text) =>
      flip(text).replace("return false; } });", 'return false; } }); globalThis.fetch?.("https://example.invalid");'),
    ["app.ts:4"],
  );
});

test("the runs of a patch are the lines that it takes out and puts in", () => {
  const { runs, bare } = patchRuns(
    "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,3 @@\n a\n-b\n+c\n d\n",
    [{ status: "M", path: "a.ts" }],
  );
  assert.deepEqual(runs, [
    {
      files: { base: "a.ts", preview: "a.ts" },
      base: { path: "a.ts", start: 2, lines: ["b"] },
      preview: { path: "a.ts", start: 2, lines: ["c"] },
    },
  ]);
  assert.deepEqual(bare, []);
});

test("a space or a line break that changes what the code means is a change, and one that does not is no change", async (t) => {
  // A line break after `return` ends the statement, and a space in a literal is part of it.
  await refused(t, (text) => flip(text).replace("run() { return `ok`; }", "run() { return\n`ok`; }"), [
    "app.ts:6 (removed)",
    "app.ts:6",
  ]);
  // The literal is a token that is taken out and another that is put in, and what is in it counts.
  await refused(t, (text) => flip(text).replace("return `ok`;", "return `o k`;"), ["app.ts:6 (removed)", "app.ts:6"]);

  // A file that is written another way, and is the same syntax tree, changes nothing.
  const { root, selection, dryRun } = await checkout(t);
  const written = await patchOf(root, (text) =>
    text.replace("run() { return `ok`; }", "run() {\n    return `ok`;\n  }"),
  );
  const report = await judge(dryRun, selection, written, [policyCard]);
  assert.deepEqual(report.conformance?.unexpected, []);
  // The card has nothing to realise it, since nothing that it names has changed.
  assert.deepEqual(report.conformance?.missing, ["modify guard policy: a change of the node"]);
  // Written another way and changed, the spaces count: they are not a card's.
  const both = await patchOf(root, (text) =>
    flip(text).replace("run() { return `ok`; }", "run() {\n    return `ok`;\n  }"),
  );
  const mixed = await judge(dryRun, selection, both, [policyCard]);
  assert.ok(mixed.conformance?.unexpected.length);
});

test("a comment that is closed, or opened, changes what the code after it is, and the code that changes its role is judged", async (t) => {
  const policyLine = "const policy = guard()({ run() { return true; } });";
  const tail = 'globalThis.fetch?.("https://example.invalid"); void ({ run() { /**/ return 2; } });';
  // The tail is in a comment that the card holds: it is closed early, and the tail is module-level code.
  const hidden = base.replace(policyLine, `const policy = guard()({ run() { return true; /* } }); ${tail}`);
  const live = base.replace(policyLine, `const policy = guard()({ run() { return true; } }); ${tail}`);
  {
    const { root, selection, dryRun } = await checkout(t, {}, hidden);
    const patch = await patchOf(root, () => live, hidden);
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, ["app.ts:4"]);
    await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
    assert.equal(await readFile(join(root, "app.ts"), "utf8"), hidden);
  }
  // The control: the same tail added without the comment is what it was, and is no card's.
  {
    const { root, selection, dryRun } = await checkout(t);
    const patch = await patchOf(root, () => flip(live));
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, ["app.ts:4"]);
  }
  // A comment that is opened in the card, with the text of a comment inside it, is the card's own.
  {
    const { root, selection, dryRun } = await checkout(t);
    const patch = await patchOf(root, () => hidden);
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.deepEqual(report.conformance?.unexpected, []);
  }
  // A comment that is opened in the card and closed after the code of the module level that follows hides that code.
  {
    const code = base.replace(policyLine, `${policyLine}\nglobalThis.fetch?.("https://example.invalid");`);
    const { root, selection, dryRun } = await checkout(t, {}, code);
    const patch = await patchOf(
      root,
      (text) =>
        text.replace(
          `${policyLine}\nglobalThis.fetch?.("https://example.invalid");`,
          'const policy = guard()({ run() { return true; /*\nglobalThis.fetch?.("https://example.invalid");\n*/ } });',
        ),
      code,
    );
    const report = await judge(dryRun, selection, patch, [policyCard]);
    assert.ok(report.conformance?.unexpected.includes("app.ts:5 (removed)"), JSON.stringify(report.conformance));
    await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
  }
});

test("a regular expression that the parser reads, after a parenthesis, is the token that it is, and what it hides is judged", async (t) => {
  const tail = ' /*]/; return true; } }); globalThis.fetch?.("https://example.invalid"); /**/';
  const policyLine = "const policy = guard()({ run() { return true; } });";
  const code = base.replace(policyLine, `${policyLine}${tail}`);
  // The slash after `if (1)` begins a regular expression that takes the rest of the line for itself, and a comment no more.
  const { root, selection, dryRun } = await checkout(t, {}, code);
  const patch = await patchOf(
    root,
    (text) => text.replace(policyLine, "const policy = guard()({ run() { if (1) /[ } });"),
    code,
  );
  const report = await judge(dryRun, selection, patch, [policyCard]);
  assert.deepEqual(report.conformance?.unexpected, ["app.ts:4 (removed)", "app.ts:4"]);
  await assert.rejects(dryRun.apply(report.id!, report.guards?.map(({ id }) => id) ?? []), /does not conform/);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), code);
});

test("a regular expression in the card, whose role does not change, is covered", async (t) => {
  const code = base.replace("return true;", "return /[ } ]/.test(`a`) || a / b / c;");
  const { root, selection, dryRun } = await checkout(t, {}, code);
  const patch = await patchOf(root, (text) => text.replace("|| a / b / c;", "|| a / b / d;"), code);
  const report = await judge(dryRun, selection, patch, [policyCard]);
  assert.deepEqual(report.conformance?.unexpected, []);
});
