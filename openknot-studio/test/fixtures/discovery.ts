import { packageManifest, staticTargets } from "./workspace.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
  await mkdir(join(root, "node_modules/@openknot-ts"), { recursive: true });
  for (const name of ["wire", "flow", "behavior"]) {
    await symlink(
      fileURLToPath(new URL(`../../../openknot-${name}`, import.meta.url)),
      join(root, `node_modules/@openknot-ts/${name}`),
    );
  }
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
  const listed = await staticTargets(root, undefined, null);
  const found = listed.find((target) => target.application.id.startsWith(prefix) && target.application.file === file);
  assert.ok(found, `${prefix} ${file} is listed: ${listed.map((target) => target.application.id).join(", ")}`);
  const selected = await staticTargets(root, undefined, found.application.id);
  return selected.find((target) => target.application.id === found.application.id)!;
};
