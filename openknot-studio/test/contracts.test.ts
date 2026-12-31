import { conformance } from "../src/architecture.ts";
import { blueprintDiff } from "../src/blueprint-diff.ts";
import { contractDifferences, openParts, sameType, signalDifferences } from "../src/contracts.ts";
import { texts } from "../src/texts/index.ts";
import { git } from "./fixtures/conformance.ts";
import { targetSelection } from "./fixtures/containers.ts";
import { resolveIn } from "./fixtures/plan.ts";
import type { AskedKnot } from "./fixtures/plan.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { cp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { suite, test } from "node:test";
import type { TestContext } from "node:test";

suite("The contracts of knots", () => {
  test("a type is the same however it is laid out, and is another when it says something else", () => {
    const same = [
      ["{ id: string; name: string }", "{\n  id: string,\n  name: string;\n}"],
      ['"a" | "b"', "\n  | 'a'\n  | 'b'"],
      ["Map<string, [number, string]>", "Map< string, [ number, string, ] >"],
      ["(value: string) => Promise<void>", "( value : string )=>Promise<void>"],
      ["{ id: string /* the user */ }", "{ id: string }"],
    ];
    for (const [one, other] of same) {
      assert.equal(sameType(one!), sameType(other!));
    }
    for (const [one, other] of [
      ["{ id: string }", "{ id?: string }"],
      ["[string, number]", "[string; number]"],
      ["User", "Users"],
      ['"a b"', '"ab"'],
    ]) {
      assert.notEqual(sameType(one!), sameType(other!));
    }
  });

  test("a part that takes or gives nothing is the same as one that is not said", () => {
    for (const input of ["void", "()", "{}"]) {
      assert.deepEqual(contractDifferences("command", { input, output: "User" }, { output: "User" }), [], input);
    }
    assert.deepEqual(contractDifferences("command", { input: "Id", output: "User" }, { output: "User" }), [
      { part: "input", agreed: "Id", found: undefined },
    ]);
  });

  test("a new knot is asked for what its declaration has to say, and for nothing that is inferred", () => {
    assert.deepEqual(openParts({ kind: "command", links: [] }, { input: "Id" }), ["output"]);
    assert.deepEqual(openParts({ kind: "operation", links: [] }), ["input", "output"]);
    assert.deepEqual(openParts({ kind: "writer", links: [{ rel: "model" }] }), []);
    assert.deepEqual(openParts({ kind: "writer", links: [] }), ["input", "output"]);
    assert.deepEqual(openParts({ kind: "expose", links: [] }), []);
    assert.deepEqual(openParts({ kind: "scheduler", links: [] }), []);
  });

  test("events and errors are told when they are missing and when they are not agreed", () => {
    assert.deepEqual(
      signalDifferences({ publishes: ["Made"] }, { publishes: ["Gone"], raises: ["NotFound"] }, [
        "publishes",
        "raises",
      ]),
      [
        { relation: "publishes", name: "Made", missing: true },
        { relation: "publishes", name: "Gone", missing: false },
        { relation: "raises", name: "NotFound", missing: false },
      ],
    );
  });
});

const before = `import { command, listener, publisher } from "@openknot-ts/flow";
export type Made = { type: "Made"; id: string };
export const makeCommand = command<{ id: string }, string>()({ requirements: {}, run(input) { return input.id; } });
export const madePublisher = publisher<Made>();
export const receiver = listener<{ id: string }>()({ handler: makeCommand });
`;

suite("The contracts of a plan in the code", () => {
  async function judge(
    t: TestContext,
    edit: (text: string) => string,
    knots: AskedKnot[],
    wiring = false,
  ): Promise<string[]> {
    const base = await temporaryWorkspace(t, "studio-contracts-");
    await writeFile(join(base, "app.ts"), before);
    await writeFile(join(base, ".gitignore"), "node_modules\n");
    git(base, "init", "--quiet");
    git(base, "add", ".");
    git(base, "commit", "--quiet", "-m", "Base");
    const preview = await temporaryWorkspace(t, "studio-contracts-");
    await cp(base, preview, { recursive: true, filter: (path) => !path.includes("node_modules") });
    await writeFile(join(preview, "app.ts"), edit(before));
    const { applicationId } = await targetSelection(base);
    const { judged } = await blueprintDiff(
      base,
      preview,
      base,
      applicationId,
      [{ status: "M", path: "app.ts" }],
      undefined,
      (observed) => {
        const resolved = resolveIn(observed.base.graph, knots);
        assert.ok("knots" in resolved, JSON.stringify(resolved));
        return conformance(resolved, observed, git(preview, "diff"), [{ status: "M", path: "app.ts" }], wiring);
      },
    );
    return judged!.missing;
  }
  const modify = (kind: string, name: string, rest: Partial<AskedKnot>): AskedKnot => ({
    action: "modify",
    kind,
    name,
    target: { kind, name },
    description: "Changes.",
    ...rest,
  });
  const missing = (kind: string, name: string, part: string) =>
    texts.architecture.missing("modify", kind, name, part, "app.ts");
  const { contractDiffers, unplannedLink, missingChange, missingLink } = texts.architecture;

  test("a knot that takes something else than agreed is told with both types", async (t) => {
    const found = await judge(
      t,
      (text) => text.replace("command<{ id: string }, string>", "command<{ id: string; at: Date }, string>"),
      [modify("command", "makeCommand", { contract: { input: "{ id: string; by: string }" } })],
    );
    assert.deepEqual(found, [
      missing(
        "command",
        "makeCommand",
        contractDiffers("input", "{ id: string; by: string }", "{ id: string; at: Date }"),
      ),
    ]);
  });

  test("a contract that is not said to change has to stay as it was", async (t) => {
    const found = await judge(t, (text) => text.replace("}, string>", "}, string | undefined>"), [
      modify("command", "makeCommand", {}),
    ]);
    assert.deepEqual(found, [
      missing("command", "makeCommand", contractDiffers("output", "string", "string | undefined")),
    ]);
  });

  test("a contract that is as agreed is no difference, however it is written", async (t) => {
    const found = await judge(
      t,
      (text) => text.replace("command<{ id: string }, string>", "command<{\n  id: string;\n  by: string;\n}, string>"),
      [modify("command", "makeCommand", { contract: { input: "{ id: string, by: string }" } })],
    );
    assert.deepEqual(found, []);
  });

  test("an event that a publisher publishes and nobody agreed is told", async (t) => {
    const edit = (text: string) =>
      text.replace('type: "Made"; id: string }', 'type: "Made"; id: string } | { type: "Gone" }');
    const found = await judge(t, edit, [
      modify("publisher", "madePublisher", { signals: { publishes: ["Made", "Kept"] } }),
    ]);
    assert.deepEqual(found.slice(-2), [
      missing("publisher", "madePublisher", missingLink("publishes", "Kept")),
      missing("publisher", "madePublisher", unplannedLink("publishes", "Gone")),
    ]);
  });

  test("a body that is not written yet is asked for at the end and not after the wiring", async (t) => {
    const edit = (text: string) => `${text}export const other = 1;\n`;
    const knots = [modify("command", "makeCommand", {})];
    assert.deepEqual(await judge(t, edit, knots, true), []);
    assert.deepEqual(await judge(t, edit, knots), [missing("command", "makeCommand", missingChange)]);
  });
});
