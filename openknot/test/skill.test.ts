import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { glob, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const packagePath = fileURLToPath(new URL("..", import.meta.url));
const skill = join(packagePath, "skills/openknot");

const files = (await readdir(skill, { recursive: true })).filter((name) => name.endsWith(".md"));
const documents = await Promise.all(
  files.map(async (name) => ({ name, text: await readFile(join(skill, name), "utf8") })),
);

// https://agentskills.io/specification
test("the skill's frontmatter follows the Agent Skills specification", () => {
  const text = documents.find(({ name }) => name === "SKILL.md")!.text;
  const frontmatter = /^---\n(.*?)\n---\n/s.exec(text)![1]!;

  // One plain YAML scalar per line, which holds neither ": " nor " #".
  const fields = Object.fromEntries(
    frontmatter.split("\n").map((line) => {
      const [, key, value] = /^([a-z]+): ([A-Za-z](?:(?!: | #).)*)$/.exec(line) ?? assert.fail(line);
      return [key!, value!];
    }),
  );

  assert.deepEqual(Object.keys(fields), ["name", "description", "license"]);
  assert.equal(fields.name, basename(skill));
  assert.match(fields.name!, /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);
  assert.ok(fields.description!.length <= 1024, `${fields.description!.length} characters`);
  assert.ok(text.split("\n").length < 500);
});

test("every relative link of the skill leads to a file inside it", async () => {
  for (const { name, text } of documents) {
    for (const [, target] of text.matchAll(/\]\((?!https?:|#)([^)#]+)/g)) {
      const path = resolve(skill, dirname(name), target!);

      assert.ok(!relative(skill, path).startsWith(".."), `${name}: ${target}`);
      assert.ok((await stat(path)).isFile(), `${name}: ${target}`);
    }
  }
});

test("the code the skill shows is the code that compiles and runs", async () => {
  const example = await readFile(new URL("./skill-example.test.ts", import.meta.url), "utf8");
  const blocks = documents.flatMap(({ text }) => [...text.matchAll(/```ts\n(.*?)```/gs)]);

  assert.notEqual(blocks.length, 0);
  for (const [, block] of blocks) {
    assert.ok(example.includes(block!), block);
  }
});

test("every OpenKnot package the skill names exists", async () => {
  const repository = join(packagePath, "..");
  const manifests = glob("openknot*/**/package.json", {
    cwd: repository,
    exclude: (path) => basename(path) === "node_modules",
  });
  const packages = new Set<string | undefined>();
  for await (const path of manifests) {
    const { name } = JSON.parse(await readFile(join(repository, path), "utf8")) as { name?: string };
    packages.add(name);
  }

  for (const { name, text } of documents) {
    for (const [named] of text.matchAll(/@openknot-ts\/[a-z0-9-]+/g)) {
      assert.ok(packages.has(named), `${name}: ${named}`);
    }
  }
});

test("the package ships the whole skill", async () => {
  const { stdout } = await promisify(execFile)("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: packagePath,
  });
  const [{ files: packed }] = JSON.parse(stdout) as [{ files: { path: string }[] }];
  const paths = packed.map(({ path }) => path);

  for (const name of files) {
    assert.ok(paths.includes(`skills/openknot/${name}`), name);
  }
});
