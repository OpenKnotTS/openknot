import { blueprintDiff } from "../src/blueprint-diff.ts";
import type { Graph } from "../src/graph.ts";
import { texts } from "../src/texts/index.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import { openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { named, opens, settled } from "./fixtures/blueprint-scene.ts";
import { firstContainer } from "./fixtures/containers.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { TestContext } from "node:test";

type Data = ReturnType<typeof blueprintData>;
type Ref = Data["graphLayouts"][string]["roots"][number];
const entry = { kind: "app", name: "application", file: "main.ts", line: 1 };

/** Two decorations of a unit, with what each requires, as the application lists them. */
const primitives = `import { success } from "@openknot-ts/behavior";
import { command, expose } from "@openknot-ts/flow";
import { decorate, defineApplication, providePlugs, runApplication, unit } from "@openknot-ts/wire";
const clock = unit({ factory: () => 1 });
const audit = unit({ factory: () => 2 });
export const mailer = unit({ factory: () => ({ send: (to: string) => to }) });
const send = command<string, string>()({ requirements: { mailer }, run: async (input) => success(input) });
export const api = expose({ handler: send });
`;
const decorations = `export const logged = decorate(mailer, { requirements: { clock }, wrap: (inner) => inner });
export const audited = decorate(mailer, { requirements: { audit }, wrap: (inner) => inner });
`;
const application = (listed: string) =>
  `runApplication(defineApplication({ inputs: [api], modules: [providePlugs([${listed}])] }));\n`;
const source = primitives + decorations + application("logged, audited");

async function graphOf(t: TestContext, text: string) {
  const root = await temporaryWorkspace(t, "studio-decorations-view-");
  await writeFile(join(root, "main.ts"), text);
  const { graph } = await firstContainer(root);
  assert.ok(graph);
  return { root, graph: graph as Graph };
}
const knot = (data: Data, name: string) => Object.entries(data.N).find(([, found]) => found.name === name)!;

describe("A decoration is a knot of its own, and the knot that it decorates says that it is decorated", () => {
  test("the knot says its decorations in the order that Wire applies them, and the decoration says what it decorates and requires", async (t) => {
    const { graph } = await graphOf(t, source);
    const data = blueprintData(graph, entry);
    const [mailerId, mailer] = knot(data, "mailer");
    assert.deepEqual(
      mailer.decorations?.map((id) => data.N[id]!.name),
      ["logged", "audited"],
    );
    assert.equal(data.N[knot(data, "clock")[0]]!.decorations, undefined);
    assert.deepEqual(
      data.pickers.infrastructure.map(({ pick }) => pick),
      ["decoration", "unit"],
    );
    const logged = data.graphLayouts["infrastructure:decoration"]!.roots.find(
      (root) => data.N[root.id]!.name === "logged",
    )!;
    // What it decorates is a knot at its right, and what it requires is no knot: the knot lists it.
    assert.deepEqual(
      logged.children.map((child) => [child.section, data.N[child.id]!.name]),
      [["decorates", "mailer"]],
    );
    assert.deepEqual(
      data.N[logged.id]!.expandable?.map(({ text }) => text),
      ["clock"],
    );
    assert.ok(logged.children.every((child) => child.children.length === 0));
    assert.equal(mailerId, logged.children[0]!.id);
  });

  test("a decoration wraps its target: the knot that it decorates has no decoration and none of its requirements below it", async (t) => {
    const { graph } = await graphOf(t, source);
    const data = blueprintData(graph, entry);
    const names = (ref: Ref): string[] => [
      data.N[ref.id]!.name,
      ...[...ref.children, ...(ref.members ?? [])].flatMap(names),
    ];
    for (const mode of ["infrastructure:unit", "infrastructure"]) {
      const roots = data.graphLayouts[mode]!.roots;
      const mailer = roots.find((root) => data.N[root.id]!.name === "mailer")!;
      assert.deepEqual(mailer.children, [], `${mode} has nothing below the decorated knot`);
      const all = roots.flatMap(names);
      for (const name of ["logged", "audited", "clock", "audit"]) {
        assert.equal(all.filter((found) => found === name).length, 1, `${mode} has ${name} once`);
      }
      const relations: string[] = [];
      const visit = (refs: Ref[]) => {
        for (const ref of refs) {
          relations.push(ref.relation ?? "");
          visit([...ref.children, ...(ref.members ?? [])]);
        }
      };
      visit(roots);
      assert.ok(!relations.includes("implemented by"), `${mode} has no decoration as an implementation`);
    }
    // What a decoration requires is used by the decoration, and not by the knot that it decorates.
    const clock = data.graphLayouts["infrastructure:unit"]!.roots.find((root) => data.N[root.id]!.name === "clock")!;
    assert.deepEqual(
      clock.children.map((child) => [data.N[child.id]!.name, child.relation]),
      [["logged", "Required by"]],
    );
    // The frames show its decorations: they are no knots below it in the Application.
    const [, mailer] = knot(data, "mailer");
    assert.deepEqual(mailer.children, []);
  });

  test("a decoration that is taken or left is a change of the knot that it decorates, and is no node that comes or goes", async (t) => {
    const before = await temporaryWorkspace(t, "studio-decorations-base-");
    const after = await temporaryWorkspace(t, "studio-decorations-preview-");
    await writeFile(join(before, "main.ts"), primitives + decorations + application("logged"));
    await writeFile(join(after, "main.ts"), primitives + decorations + application("logged, audited"));
    const selected = await firstContainer(before);
    const added = await blueprintDiff(
      before,
      after,
      before,
      selected.applicationId,
      [{ status: "M", path: "main.ts" }],
      selected.container,
    );
    // The decoration is declared before and after, so it is a node of both: it comes to be wired, and does not come as a node.
    assert.deepEqual(
      added.changes.filter(({ label }) => label === "audited").map(({ status, details }) => [status, details]),
      [["modified", [texts.diff.wired]]],
    );
    assert.ok(added.changes.some(({ label, details }) => label === "mailer" && details.includes("decorations")));
    const removed = await blueprintDiff(
      after,
      before,
      after,
      selected.applicationId,
      [{ status: "M", path: "main.ts" }],
      selected.container,
    );
    assert.deepEqual(
      removed.changes.filter(({ label }) => label === "audited").map(({ status, details }) => [status, details]),
      [["modified", [texts.diff.unwired]]],
    );
    assert.ok(removed.changes.some(({ label, details }) => label === "mailer" && details.includes("decorations")));
  });

  test("a change of the body of a wrap is no change of the decoration, as that of a factory is none of its unit, and a change of their order is one of the knot", async (t) => {
    const before = await temporaryWorkspace(t, "studio-decorations-base-");
    const after = await temporaryWorkspace(t, "studio-decorations-body-");
    const reordered = await temporaryWorkspace(t, "studio-decorations-order-");
    await writeFile(join(before, "main.ts"), source);
    await writeFile(
      join(after, "main.ts"),
      source.replaceAll("wrap: (inner) => inner", "wrap: (inner) => ({ ...inner })"),
    );
    await writeFile(join(reordered, "main.ts"), source.replace("logged, audited", "audited, logged"));
    const selected = await firstContainer(before);
    const changed = [{ status: "M", path: "main.ts" }];
    const body = await blueprintDiff(before, after, before, selected.applicationId, changed, selected.container);
    assert.deepEqual(body.changes, []);
    const order = await blueprintDiff(before, reordered, before, selected.applicationId, changed, selected.container);
    assert.ok(order.changes.some(({ label, details }) => label === "mailer" && details.includes("decorations")));
  });

  describe("in the page", { skip }, () => {
    let started: Awaited<ReturnType<typeof startBrowser>>;
    before(async () => {
      started = await startBrowser();
    });
    after(() => started?.browser.close());

    const opening = async (t: TestContext, path = ["api", "send", "mailer"]) => {
      const { graph } = await graphOf(t, source);
      const opened = await openPage(started, t, { definitions: graph.definitions as never });
      for (const name of path) {
        await settled(opened);
        await named(opened, name).click();
        await opens(opened, name);
      }
      return { opened, scene: await settled(opened) };
    };

    test("a knot that is decorated says that it is, and lists its decorations only while it is open, in the order that they are applied", async (t) => {
      const { opened } = await opening(t, ["api", "send"]);
      // The knot is below the one that is open: it says that it is decorated, and not which decorations it has.
      const mailer = named(opened, "mailer");
      assert.equal(await mailer.locator(".node-decorated").textContent(), "decorated");
      assert.equal(await mailer.locator(".node-list-row").count(), 0);
      await mailer.click();
      await opens(opened, "mailer");
      const scene = await settled(opened);
      assert.deepEqual(await named(opened, "mailer").locator(".node-list-row strong").allInnerTexts(), [
        "logged",
        "audited",
      ]);
      // No frame is around it, and no knot is added for them: they are listed in it.
      assert.deepEqual(scene.frames, []);
      assert.equal(
        scene.knots.some(({ name }) => ["logged", "audited"].includes(name)),
        false,
      );
    });

    test("a decoration that the open knot lists is opened from it", async (t) => {
      const { opened } = await opening(t);
      await named(opened, "mailer").locator(".node-list-row", { hasText: "audited" }).click();
      await opens(opened, "audited");
    });

    test("a decoration says, in the view of its kind, what it decorates, and lists what it requires", async (t) => {
      const { graph } = await graphOf(t, source);
      const opened = await openPage(started, t, { definitions: graph.definitions as never });
      await opened.studio.locator("#graph-view").selectOption("infrastructure");
      await choosePick(opened.studio, "decoration");
      await settled(opened);
      await named(opened, "audited").click();
      await opens(opened, "audited");
      const around = await settled(opened);
      const open = around.knots.find(({ name }) => name === "audited")!;
      const target = around.knots.find(({ name }) => name === "mailer")!;
      assert.ok(target.x >= open.x + open.w, "what it decorates is at its right");
      // What it requires is no knot: it is listed in the knot of the decoration, by a link, and is opened from it.
      assert.equal(
        around.knots.some(({ name }) => name === "audit"),
        false,
      );
      const link = named(opened, "audited").locator("[data-expand]");
      assert.equal(await link.innerText(), "Requirements (1)");
      await link.click();
      assert.equal(await named(opened, "audited").getAttribute("aria-expanded"), "true");
      assert.deepEqual(await named(opened, "audited").locator(".node-list-row strong").allInnerTexts(), ["audit"]);
      // The decoration is not decorated, whatever it decorates.
      assert.equal(await named(opened, "audited").locator(".node-decorated").count(), 0);
    });

    test("a knot that has no decoration says none", async (t) => {
      const { opened, scene } = await opening(t, ["api", "send"]);
      assert.equal(await named(opened, "send").locator(".node-decorated").count(), 0);
      assert.deepEqual(scene.frames, []);
    });
  });
});
