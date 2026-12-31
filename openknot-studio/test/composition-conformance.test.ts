import { nodeName } from "../src/graph.ts";
import { inspectSelection } from "../src/plan-analysis.ts";
import { texts } from "../src/texts/index.ts";
import { checkout, judge, patchOf, strays } from "./fixtures/conformance.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const app = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose } from "@openknot-ts/flow";
const handler = command()({ run() { return 1; } });
const one = expose({ handler });
const two = expose({ handler });
const group = expose.compose({ one, two });
runApplication(defineApplication({ inputs: [group] }));
`;
const declaration = "const two = expose({ handler });\n";
const withoutMember = (text: string) => text.replace("{ one, two }", "{ one }");
const without = (text: string) => withoutMember(text).replace(declaration, "");
const compositionKnot = (...members: (string | { knot: string })[]) => ({
  action: "modify",
  kind: "composition",
  name: "group",
  description: "Groups the exposures that remain.",
  target: { kind: "composition", name: "group" },
  links: members.map((member) => ({
    relation: "members",
    to: typeof member === "string" ? { kind: "expose", name: member } : member.knot,
  })),
});

test("a patch that takes a member out of its composition, and its declaration, realises the knots of both", async (t) => {
  const { root, selection } = await checkout(t, {}, app);
  const report = await judge(root, selection, await patchOf(root, without, app), [
    compositionKnot("one"),
    {
      action: "remove",
      kind: "expose",
      name: "two",
      description: "Removes the exposure.",
      target: { kind: "expose", name: "two" },
    },
  ]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
  assert.deepEqual(
    report.conformance.knots?.map(({ action, kind, status }) => [action, kind, status]),
    [
      ["modify", "composition", "realised"],
      ["remove", "expose", "realised"],
    ],
  );
});

test("a patch that adds a member and its declaration to a composition realises the knots of both", async (t) => {
  const before = without(app);
  const { root, selection } = await checkout(t, {}, before);
  const added = (text: string) =>
    text.replace("{ one }", "{ one, two }").replace("const group", `${declaration}const group`);
  const report = await judge(root, selection, await patchOf(root, added, before), [
    {
      action: "add",
      kind: "expose",
      name: "two",
      description: "Serves the handler.",
      links: [{ to: { kind: "command", name: "handler" }, relation: "handler" }],
    },
    compositionKnot("one", { knot: "two" }),
  ]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
  assert.deepEqual(
    report.conformance.knots?.map(({ action, kind, status }) => [action, kind, status]),
    [
      ["add", "expose", "realised"],
      ["modify", "composition", "realised"],
    ],
  );
});

test("a composition can lose a member while its declaration remains", async (t) => {
  const { root, selection } = await checkout(t, {}, app);
  const report = await judge(root, selection, await patchOf(root, withoutMember, app), [compositionKnot("one")]);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
});

test("a comment on the composition cannot realise removing a member", async (t) => {
  const { root, selection } = await checkout(t, {}, app);
  const comment = (text: string) =>
    text.replace("expose.compose({ one, two })", "expose.compose({ one, two /* old */ })");
  const report = await judge(root, selection, await patchOf(root, comment, app), [compositionKnot("one")]);
  assert.deepEqual(report.conformance.missing, [
    texts.architecture.missing(
      "modify",
      "composition",
      "group",
      texts.architecture.unplannedLink("members", "two"),
      "app.ts",
    ),
  ]);
});

test("a comment cannot realise adding an existing declaration to the composition", async (t) => {
  const before = withoutMember(app);
  const { root, selection } = await checkout(t, {}, before);
  const comment = (text: string) => text.replace("expose.compose({ one })", "expose.compose({ one /* kept */ })");
  const report = await judge(root, selection, await patchOf(root, comment, before), [compositionKnot("one", "two")]);
  assert.deepEqual(report.conformance.missing, [
    texts.architecture.missing(
      "modify",
      "composition",
      "group",
      texts.architecture.missingLink("members", "two"),
      "app.ts",
    ),
  ]);
});

test("an input listed through a composition and directly still has independent application wiring", async (t) => {
  const before = app.replace("inputs: [group]", "inputs: [group, two]");
  const { root, selection } = await checkout(t, {}, before);
  const { graph } = await inspectSelection(root, selection);
  const names = (ids: number[] | undefined) =>
    ids?.map((id) => nodeName(graph.definitions.find((node) => node.id === id)!));
  assert.deepEqual(names(graph.inputs), ["one", "two"]);
  assert.deepEqual(names(graph.declaredInputs), ["group", "two"]);

  const removal = await judge(root, selection, await patchOf(root, withoutMember, before), [compositionKnot("one")]);
  assert.deepEqual(removal.conformance?.missing, []);
  assert.deepEqual(strays(removal.conformance), []);

  const edit = (text: string) => withoutMember(text).replace("inputs: [group, two]", "inputs: [group]");
  const report = await judge(root, selection, await patchOf(root, edit, before), [compositionKnot("one")]);
  assert.ok(strays(report.conformance).some((message) => message.includes("modified app")));

  const onlyDirect = (text: string) => text.replace("inputs: [group, two]", "inputs: [group]");
  const hidden = await judge(root, selection, await patchOf(root, onlyDirect, before), [compositionKnot("one", "two")]);
  assert.ok(strays(hidden.conformance).some((message) => message.includes("modified app")));
});

test("removing the final composition leaves the App's separately listed input", async (t) => {
  const before = withoutMember(app).replace("inputs: [group]", "inputs: [group, two]");
  const { root, selection } = await checkout(t, {}, before);
  const { graph } = await inspectSelection(root, selection);
  const appName = nodeName(graph.app!);
  const knots = [
    {
      action: "remove",
      kind: "composition",
      name: "group",
      description: "Removes the group, whose only member is removed.",
      target: { kind: "composition", name: "group" },
    },
    {
      action: "modify",
      kind: "app",
      name: appName,
      description: "Keeps the other input.",
      target: { kind: "app", name: appName },
      links: [{ relation: "inputs", to: { kind: "expose", name: "two" } }],
    },
  ];
  const edit = (text: string) =>
    text.replace("const group = expose.compose({ one });\n", "").replace("inputs: [group, two]", "inputs: [two]");
  // What is left is `compose({})`, which OpenKnot rejects: it is no removal of the group.
  const empty = (text: string) => text.replace("{ one }", "{ /* removed */ }");
  const falseRemoval = await judge(root, selection, await patchOf(root, empty, before), knots);
  assert.ok(falseRemoval.conformance?.missing.some((message) => message.includes(texts.architecture.missingRemoval)));
  const report = await judge(root, selection, await patchOf(root, edit, before), knots);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
});

test("removing the final composition can leave an empty App input list", async (t) => {
  const before = withoutMember(app);
  const { root, selection } = await checkout(t, {}, before);
  const { graph } = await inspectSelection(root, selection);
  const appName = nodeName(graph.app!);
  const knots = [
    {
      action: "remove",
      kind: "composition",
      name: "group",
      description: "Removes the group, whose only member is removed.",
      target: { kind: "composition", name: "group" },
    },
    {
      action: "modify",
      kind: "app",
      name: appName,
      description: "Removes the input.",
      target: { kind: "app", name: appName },
      links: [],
    },
  ];
  const edit = (text: string) =>
    text.replace("const group = expose.compose({ one });\n", "").replace("inputs: [group]", "inputs: []");
  // What is left is `compose({})`, which OpenKnot rejects: it is no removal of the group.
  const empty = (text: string) => text.replace("{ one }", "{ /* removed */ }");
  const falseRemoval = await judge(root, selection, await patchOf(root, empty, before), knots);
  assert.ok(falseRemoval.conformance?.missing.some((message) => message.includes(texts.architecture.missingRemoval)));
  const report = await judge(root, selection, await patchOf(root, edit, before), knots);
  assert.deepEqual(report.conformance.missing, []);
  assert.deepEqual(strays(report.conformance), []);
});

test("an App knot that removes a group does not approve retaining its declared input", async (t) => {
  const before = withoutMember(app).replace("inputs: [group]", "inputs: [group, two]");
  const { root, selection } = await checkout(t, {}, before);
  const { graph } = await inspectSelection(root, selection);
  const appName = nodeName(graph.app!);
  const knots = [
    {
      action: "modify",
      kind: "app",
      name: appName,
      description: "Keeps only the other input.",
      target: { kind: "app", name: appName },
      links: [{ relation: "inputs", to: { kind: "expose", name: "two" } }],
    },
  ];
  const comment = (text: string) => text.replace("inputs: [group, two]", "inputs: [group, two /* kept */]");
  const report = await judge(root, selection, await patchOf(root, comment, before), knots);
  assert.ok(
    report.conformance.missing.some((message) => message.includes(texts.architecture.unplannedLink("inputs", "group"))),
  );
});
