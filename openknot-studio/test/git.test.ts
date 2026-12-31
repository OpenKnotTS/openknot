import { git, GitFailure } from "../src/git.ts";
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
