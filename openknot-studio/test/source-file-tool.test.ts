import { texts } from "../src/texts/index.ts";
import { connectStudioIn, temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";

const tool = "studio_source_file";
const text = `import { command } from "@openknot-ts/flow";\n\nexport const handler = command()({ run: () => 1 });\n`;

/** A workspace with a file in it, a file outside it, and a link in it that leads to the file outside. */
async function workspace(t: TestContext) {
  const root = await temporaryWorkspace(t, "studio-source-file-");
  const outside = await temporaryWorkspace(t, "studio-source-outside-");
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "handler.ts"), text);
  await writeFile(join(outside, "secret.txt"), "not for the page");
  await symlink(join(outside, "secret.txt"), join(root, "src", "leak.txt"));
  await symlink(join(outside, "secret.txt"), join(root, "src", "link-inside.txt"));
  return { root, outside };
}

/** What the real server answers to the tool, started in the workspace that it describes. */
async function call(root: string, path: string, planId?: string) {
  const { client } = await connectStudioIn(root);
  try {
    return await client.callTool({ name: tool, arguments: { path, ...(planId === undefined ? {} : { planId }) } });
  } finally {
    await client.close();
  }
}
const failure = (result: Awaited<ReturnType<typeof call>>) =>
  (result.content as { type: string; text: string }[]).map((block) => block.text).join("\n");

test("the tool is for the page only, and says that it reads", async (t) => {
  const { root } = await workspace(t);
  const { client } = await connectStudioIn(root);
  try {
    const listed = (await client.listTools()).tools.find((candidate) => candidate.name === tool);
    assert.ok(listed, "the server lists the tool");
    assert.deepEqual(listed._meta, { ui: { visibility: ["app"] } });
    assert.equal(listed.annotations?.readOnlyHint, true);
  } finally {
    await client.close();
  }
});

test("the tool returns the whole text of a file of the workspace and its absolute path, by a path from the workspace or by an absolute one", async (t) => {
  const { root } = await workspace(t);
  const real = join(await realpath(root), "src", "handler.ts");

  const relative = await call(root, "src/handler.ts");
  assert.equal(relative.isError, undefined, failure(relative));
  assert.deepEqual(relative.structuredContent, { path: real, uri: pathToFileURL(real).href, text });
  assert.deepEqual(relative.content, [{ type: "text", text }]);

  const absolute = await call(root, join(root, "src", "handler.ts"));
  assert.deepEqual(absolute.structuredContent, { path: real, uri: pathToFileURL(real).href, text });
});

test("the tool reads a file for a plan only when the plan is there", async (t) => {
  const { root } = await workspace(t);
  const unknown = await call(root, "src/handler.ts", "no-such-plan");
  assert.equal(unknown.isError, true);
  assert.equal(failure(unknown), texts.plans.unknown);
});

test("the tool does not read a file that is outside the workspace, whichever way the path leads out", async (t) => {
  const { root, outside } = await workspace(t);

  // Up out of the workspace, to an absolute path outside it, and through a link in it that leads out.
  for (const path of [
    `../${outside.split("/").pop()}/secret.txt`,
    join(outside, "secret.txt"),
    "src/leak.txt",
    "src/../src/link-inside.txt",
  ]) {
    const result = await call(root, path);
    assert.equal(result.isError, true, path);
    assert.match(failure(result), /is not in the workspace/, path);
    assert.equal(failure(result).includes("not for the page"), false, path);
    assert.equal(result.structuredContent, undefined, path);
  }
});

test("the tool says that a file does not exist, and that a folder is not a file", async (t) => {
  const { root } = await workspace(t);

  const missing = await call(root, "src/missing.ts");
  assert.equal(missing.isError, true);
  assert.match(failure(missing), /src\/missing\.ts does not exist/);

  const folder = await call(root, "src");
  assert.equal(folder.isError, true);
  assert.match(failure(folder), /src is not a file/);

  // The workspace itself is not a file of it.
  const itself = await call(root, ".");
  assert.equal(itself.isError, true);
  assert.match(failure(itself), /is not in the workspace/);
});
