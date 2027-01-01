import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";

interface Manifest {
  readonly name: string;
  readonly private?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
}

const root = join(import.meta.dirname, "../..");
const installed = (path: string) => path.endsWith("node_modules");
const manifests = globSync("openknot*/**/package.json", { cwd: root, exclude: installed }).map((path) => ({
  directory: join(root, dirname(path)),
  manifest: JSON.parse(readFileSync(join(root, path), "utf8")) as Manifest,
}));

/** The packages that a built file names; Node and Bun bring their own modules. */
function packagesIn(file: string): string[] {
  const code = readFileSync(file, "utf8").replaceAll(/\/\*[\s\S]*?\*\//g, "");
  return [...code.matchAll(/\b(?:from|import)\s*\(?\s*"([^"]+)"/g)]
    .map(([, specifier]) => specifier!)
    .filter((specifier) => !specifier.startsWith(".") && !isBuiltin(specifier) && specifier !== "bun")
    .map((specifier) => /^(?:@[^/]+\/)?[^/]+/.exec(specifier)![0]);
}

// The compiler writes a type that it infers with the package it comes from, also one that the package does not depend
// on. An application then reads it as `any`, and its composition no longer compiles.
test("every package depends on what its published code and types name", () => {
  const published = manifests.filter(({ manifest }) => manifest.private !== true);
  assert.ok(published.length > 40, `${published.length} packages`);
  const missing = published.flatMap(({ directory, manifest: { name, dependencies, peerDependencies } }) => {
    const files = globSync("dist/**/*.{js,d.ts}", { cwd: directory });
    assert.ok(files.length > 0, `${name} is not built`);
    const declared = new Set([name, ...Object.keys({ ...dependencies, ...peerDependencies })]);
    return [...new Set(files.flatMap((file) => packagesIn(join(directory, file))))]
      .filter((named) => !declared.has(named))
      .map((named) => `${name} -> ${named}`);
  });
  assert.deepEqual(missing, []);
});
