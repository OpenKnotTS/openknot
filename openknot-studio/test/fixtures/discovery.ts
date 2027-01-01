import { linkPackages } from "./packages.ts";
import { packageManifest, staticTargets } from "./workspace.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const run = promisify(execFile);
export const tsc = fileURLToPath(new URL("../../node_modules/typescript/bin/tsc", import.meta.url));

/** A temporary workspace in which the OpenKnot packages resolve to this checkout, and no manifest is above its files. */
export async function bareWorkspace(t: TestContext, prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  await linkPackages(root, "wire", "flow", "behavior");
  return root;
}

/** The same, with a manifest in its folder that declares the OpenKnot packages. */
export async function workspace(t: TestContext, prefix: string) {
  const root = await bareWorkspace(t, prefix);
  await writeFile(join(root, "package.json"), packageManifest());
  return root;
}

export const files = async (root: string, sources: Record<string, string>) => {
  for (const [name, code] of Object.entries(sources)) {
    await mkdir(join(root, name, ".."), { recursive: true });
    await writeFile(join(root, name), code);
  }
};

export const pick = async (root: string, prefix: string, file: string) => {
  const targets = await staticTargets(root);
  const found = targets.find(({ application }) => application.id.startsWith(prefix) && application.file === file);
  assert.ok(found, `${prefix} ${file} is listed: ${targets.map(({ application }) => application.id).join(", ")}`);
  return found;
};
