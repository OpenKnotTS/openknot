import { readSettings, settingsPath, writeSettings } from "../src/settings-file.ts";
import { appearanceOf, defaultSettings } from "../src/settings.ts";
import { connectStudio, serverPath } from "./fixtures/studio.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repositoryPath = fileURLToPath(new URL("../..", import.meta.url));

/** A server whose settings are in a directory of the test. */
async function connect(t: { after(run: () => unknown): void }, capabilities?: object) {
  const config = await mkdtemp(join(tmpdir(), "studio-settings-"));
  const file = join(config, "openknot-studio", "settings.json");
  const start = {
    command: process.execPath,
    args: [serverPath],
    cwd: repositoryPath,
    env: { XDG_CONFIG_HOME: config },
  };
  const { client, errors } = await connectStudio(start, capabilities);
  t.after(() => client.close());
  return { client, errors, file, start };
}
const call = (
  client: Awaited<ReturnType<typeof connect>>["client"],
  name: string,
  args: Record<string, unknown> = {},
) => client.callTool({ name, arguments: args });

test("the settings are the defaults until the user changes one, and reading them writes nothing", async (t) => {
  const { client, errors, file } = await connect(t);

  const read = await call(client, "studio_settings_get");

  assert.equal(read.isError, undefined);
  assert.deepEqual(read.structuredContent, defaultSettings);
  assert.deepEqual(defaultSettings, {
    appearance: {
      graphLight: "light",
      graphDark: "dark",
      codeLight: "default",
      codeDark: "default",
      syncWithHost: true,
      mode: "dark",
    },
  });
  await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" });
  assert.deepEqual(errors, []);
});

test("a change is written as JSON whole and in one step, and the next reader has it, whichever server it reads from", async (t) => {
  const { client, file, start } = await connect(t);

  const first = await call(client, "studio_settings_set", { appearance: { graphLight: "blueprint" } });
  const second = await call(client, "studio_settings_set", { appearance: { syncWithHost: false, mode: "light" } });

  const expected = {
    appearance: { ...defaultSettings.appearance, graphLight: "blueprint", syncWithHost: false, mode: "light" },
  };
  assert.equal(first.isError, undefined);
  assert.deepEqual(second.structuredContent, expected);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), expected);
  // The file is the whole, and the directory holds nothing of the step that wrote it.
  assert.deepEqual(await readdir(join(file, "..")), ["settings.json"]);
  const other = await connectStudio(start);
  t.after(() => other.client.close());
  assert.deepEqual((await call(other.client, "studio_settings_get")).structuredContent, expected);
});

test("a change that is not settings is refused and writes nothing", async (t) => {
  const { client, file } = await connect(t);

  for (const appearance of [
    { graphLight: "dark" },
    { graphDark: "light" },
    { codeLight: "other" },
    { mode: "blueprint" },
    { syncWithHost: "yes" },
    { unknown: 1 },
  ]) {
    const refused = await call(client, "studio_settings_set", { appearance });
    assert.equal(refused.isError, true, JSON.stringify(appearance));
  }
  assert.equal((await call(client, "studio_settings_set", { other: {} })).isError, true);

  await assert.rejects(readFile(file, "utf8"), { code: "ENOENT" });
});

test("a file that is not valid settings is an error that names it, and nothing resets it", async (t) => {
  const { client, file } = await connect(t);
  await mkdir(join(file, ".."), { recursive: true });

  for (const text of [
    "{ not json",
    JSON.stringify({ appearance: { graphLight: "dark" } }),
    JSON.stringify({ other: 1 }),
  ]) {
    await writeFile(file, text);
    for (const [name, args] of [
      ["studio_settings_get", {}],
      ["studio_settings_set", { appearance: { mode: "light" } }],
    ] as const) {
      const refused = await call(client, name, args);
      assert.equal(refused.isError, true, `${name} ${text}`);
      assert.match(JSON.stringify(refused.content), /settings\.json/);
    }
    assert.equal(await readFile(file, "utf8"), text);
  }

  // The file of the user may name only the rows that it changes.
  await writeFile(file, JSON.stringify({ appearance: { mode: "light" } }));
  assert.deepEqual((await call(client, "studio_settings_get")).structuredContent, {
    appearance: { ...defaultSettings.appearance, mode: "light" },
  });
});

test("the settings are for the page: a client that declares no MCP Apps extension is listed their tools and can call them", async (t) => {
  const { client } = await connect(t, { roots: { listChanged: true } });

  const { tools } = await client.listTools();

  assert.deepEqual(
    tools.filter(({ name }) => name.startsWith("studio_settings")).map(({ name, _meta }) => [name, _meta?.ui]),
    [
      ["studio_settings_get", { visibility: ["app"] }],
      ["studio_settings_set", { visibility: ["app"] }],
    ],
  );
  const read = await call(client, "studio_settings_get", {});
  assert.notEqual(read.isError, true);
  const written = await call(client, "studio_settings_set", { appearance: {} });
  assert.notEqual(written.isError, true);
});

test("the file is in the configuration directory of the user", () => {
  const before = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = join(tmpdir(), "config-home");
    assert.equal(settingsPath(), join(tmpdir(), "config-home", "openknot-studio", "settings.json"));
  } finally {
    if (before === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = before;
    }
  }
});

test("the mode is the host's when it is followed and the host says it, and the themes are those of the mode", () => {
  const settings = { ...defaultSettings.appearance, graphLight: "blueprint", graphDark: "blueprint" } as const;

  assert.deepEqual(appearanceOf(settings, "light"), { mode: "light", graph: "blueprint", code: "default-light" });
  assert.deepEqual(appearanceOf(defaultSettings.appearance, "light"), {
    mode: "light",
    graph: "light",
    code: "default-light",
  });
  assert.deepEqual(appearanceOf(defaultSettings.appearance, "dark"), {
    mode: "dark",
    graph: "dark",
    code: "default-dark",
  });
  // Not followed, the host does not decide; and a host that does not say its theme leaves the user's mode.
  assert.equal(
    appearanceOf({ ...defaultSettings.appearance, syncWithHost: false, mode: "light" }, "dark").mode,
    "light",
  );
  assert.equal(appearanceOf(defaultSettings.appearance, undefined).mode, "dark");
  assert.equal(appearanceOf({ ...defaultSettings.appearance, mode: "light" }, undefined).mode, "light");
});

test("writes of one file made at once are made one after the other, and every change stays", async () => {
  for (let round = 0; round < 20; round++) {
    const path = join(await mkdtemp(join(tmpdir(), "studio-race-")), "openknot-studio", "settings.json");
    await writeSettings({ appearance: {} }, path);

    const written = await Promise.all([
      writeSettings({ appearance: { graphLight: "blueprint" } }, path),
      writeSettings({ appearance: { syncWithHost: false } }, path),
      writeSettings({ appearance: { mode: "light" } }, path),
    ]);

    const expected = {
      appearance: { ...defaultSettings.appearance, graphLight: "blueprint", syncWithHost: false, mode: "light" },
    };
    assert.deepEqual(await readSettings(path), expected, `round ${round}`);
    assert.deepEqual(written[2], expected);
    assert.deepEqual(await readdir(join(path, "..")), ["settings.json"]);
  }
});

test("a write that fails does not stop the writes after it", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "studio-race-")), "openknot-studio", "settings.json");
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, "{ not json");

  const refused = writeSettings({ appearance: { mode: "light" } }, path);
  await assert.rejects(refused, /settings\.json/);
  await writeFile(path, JSON.stringify({ appearance: {} }));

  assert.equal((await writeSettings({ appearance: { mode: "light" } }, path)).appearance.mode, "light");
});
