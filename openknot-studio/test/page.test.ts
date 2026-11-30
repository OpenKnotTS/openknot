import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("the page template is the Blueprint, with the picker and Refresh of the host among its controls", async () => {
  const shell = await readFile(new URL("../src/ui/studio.html", import.meta.url), "utf8");
  const partials = await Promise.all(
    [...shell.matchAll(/<!-- include (\S+) -->/g)].map(([, path]) =>
      readFile(new URL(`../src/ui/${path}`, import.meta.url), "utf8"),
    ),
  );
  const template = [shell, ...partials].join("\n");
  const views = [...template.matchAll(/<option value="([a-z]+)">([A-Za-z]+)<\/option>/g)].map(([, , name]) => name);

  assert.deepEqual(views.slice(0, 6), ["Architecture", "Events", "Infrastructure", "Models", "Errors", "Composition"]);
  for (const id of [
    "application",
    "refresh",
    "graph-view",
    "change-toggle",
    "back",
    "overview",
    "source-preview",
    "node-menu",
  ]) {
    assert.equal(template.split(`id="${id}"`).length, 2, id);
  }
  assert.match(template, /<!-- script -->/);
  assert.doesNotMatch(template, /User Management|DEMO DATA|DEMO FILE/);
});
