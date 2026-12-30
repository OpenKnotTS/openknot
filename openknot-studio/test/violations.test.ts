import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../src/violations.ts", import.meta.url));
const run = (folder: string) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, folder], { encoding: "utf8" });
  return { status, stdout: stdout.trim().split("\n"), stderr: stderr.trim() };
};

const source = (
  dropping: string,
) => `import { created, error, failure, operation, success } from "@openknot-ts/behavior";
import { command, expose, publisher, writer } from "@openknot-ts/flow";
import { defineApplication, runApplication } from "@openknot-ts/wire";
type Opened = { readonly type: "Opened" };
const Locked = error("Locked");
const open = operation<string, string, Opened>()({
  run: (input) => success({ output: created(input), events: [{ type: "Opened" } as const] }),
});
const store = publisher<Opened>();
const save = writer<(input: string) => Promise<string>>();
const opening = command<string, string>()({
${dropping}
});
const endpoint = expose({ handler: opening });
throw new Error("The script runs no code of the workspace.");
runApplication(defineApplication({ inputs: [endpoint] }));
`;

test("the script prints each violation once, with where its knot is, and fails", async (t) => {
  const root = await temporaryWorkspace(t, "studio-violations-");
  await writeFile(
    join(root, "main.ts"),
    source(`  requirements: { open },
  run: async (input, ctx) => {
    const result = await ctx.open(input);
    if (result.isError) {
      throw Locked();
    }
    return success(result.value.output.next);
  },`),
  );

  assert.deepEqual(run(root), {
    status: 1,
    stdout: [
      "Violations 3",
      "main.ts:11 · opening does not publish Opened",
      "main.ts:11 · opening does not persist open",
      "main.ts:11 · opening throws Locked",
    ],
    stderr: "",
  });
});

test("the script succeeds when what an operation returns is handled", async (t) => {
  const root = await temporaryWorkspace(t, "studio-violations-none-");
  await writeFile(
    join(root, "main.ts"),
    source(`  requirements: { open, store, save },
  run: async (input, ctx) => {
    const result = await ctx.open(input);
    if (result.isError) {
      return failure(Locked());
    }
    for (const event of result.value.events) {
      await ctx.store.publish(event);
    }
    return success(await ctx.save(result.value.output.next));
  },`),
  );

  assert.deepEqual(run(root), { status: 0, stdout: ["Violations 0"], stderr: "" });
});

test("a folder without an application is a failure, and not one without violations", async (t) => {
  const root = await temporaryWorkspace(t, "studio-violations-empty-");

  assert.deepEqual(run(root), { status: 1, stdout: [""], stderr: "No OpenKnot applications found." });
});
