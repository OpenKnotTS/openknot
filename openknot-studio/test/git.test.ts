import { checkoutFiles, git, GitFailure, gitText } from "../src/git.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

test("a Git that ends before it has read its input fails with what it says", async (t) => {
  const folder = await temporaryWorkspace(t, "studio-git-");
  await assert.rejects(
    git(folder, ["update-index", "--index-info"], { input: Buffer.alloc(1 << 24) }),
    (error) => error instanceof GitFailure && error.code === 128 && /not a git repository/.test(error.stderr),
  );
});

test("a file that a merge left in conflict is listed once", async (t) => {
  const root = await temporaryWorkspace(t, "studio-git-");
  await git(root, ["init", "-q"]);
  const blob = await gitText(root, ["hash-object", "-w", "--stdin"], { input: "one" });
  const stages = [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\tmain.ts\n`).join("");
  await git(root, ["update-index", "--index-info"], { input: stages });
  assert.deepEqual(
    (await checkoutFiles(root)).filter((file) => file === "main.ts"),
    ["main.ts"],
  );
});
