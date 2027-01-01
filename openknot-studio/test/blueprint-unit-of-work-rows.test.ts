import { definition, openPage } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { apart, settled } from "./fixtures/blueprint-scene.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

describe("The Units of Work are as far apart as their knots are tall", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  type Opened = Awaited<ReturnType<typeof openPage>>;
  // An exposure of a command for each Unit of Work, which the command runs in.
  const scopes = (count: number) =>
    Array.from({ length: count }, (_, i) => [
      definition(200 + i, "unit-of-work", `uow${i}`),
      definition(100 + i, "command", `cmd${i}`, [200 + i]),
      definition(i + 1, "expose", `route${i}`, [100 + i]),
    ]).flat();
  const clear = async (opened: Opened, count: number) => {
    await opened.studio.locator(".node:not(.inactive)", { hasText: `uow${count - 1}` }).waitFor();
    const { knots, frames } = await settled(opened);
    const scoped = knots.filter(({ name }) => name.startsWith("uow"));
    assert.equal(scoped.length, count);
    for (const [i, a] of knots.entries()) {
      for (const b of knots.slice(i + 1)) {
        assert.ok(apart(a, b), `${a.name} and ${b.name} cover each other`);
      }
    }
    for (const [i, a] of frames.entries()) {
      for (const b of frames.slice(i + 1)) {
        assert.ok(apart(a, b), `${a.label} is over ${b.label}`);
      }
    }
  };

  for (const count of [2, 4]) {
    test(`${count} Units of Work are clear of each other in the Application`, async (t) => {
      const opened = await openPage(started, t, { definitions: scopes(count) });
      await clear(opened, count);
    });

    test(`${count} Units of Work are clear of each other in Flow · Unit of work`, async (t) => {
      const opened = await openPage(started, t, { definitions: scopes(count) });
      await opened.studio.locator("#graph-view").selectOption("flow");
      await choosePick(opened.studio, "unit-of-work");
      await opened.studio.locator("#headline").filter({ hasText: "Flow · Unit of work" }).waitFor();
      await clear(opened, count);
    });
  }
});
