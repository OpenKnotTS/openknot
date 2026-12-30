import type { Selection } from "../../src/application-graph.ts";
import { git, patchOf } from "./conformance.ts";
import { applicationGraph, containerSelections, flowGraph } from "./containers.ts";
import { workspaceTemplates } from "./workspace.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";

/** The app that the tests of the Studio plan and change. */
export const source = `import { defineApplication, plug, providePlugs, runApplication } from "@openknot-ts/wire";
import { command, expose, guard, listener, publisher } from "@openknot-ts/flow";
const policy = guard()({ run() { return true; } });
const outgoing = publisher<string>();
const handler = command()({ requirements: { outgoing }, run() { return 1; } });
const endpoint = expose({ guards: { access: policy }, handler });
const receiver = listener({ handler });
const transport = plug({ port: receiver, bind: () => ({}) });
const output = plug({ port: outgoing, bind: () => ({}) });
runApplication(defineApplication({ inputs: [endpoint, receiver], modules: [providePlugs([transport, output])] }));
`;

/** The checkout of the app, made once for the file, in a workspace where the OpenKnot packages resolve to this checkout. */
const checkouts = workspaceTemplates("studio-checkout-", async (root) => {
  await writeFile(join(root, ".gitignore"), "node_modules\nignored.txt\n");
  await writeFile(join(root, "app.ts"), source);
  git(root, "init", "--quiet");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "Base");
  return containerSelections(root);
});

/**
 * A copy of the checkout of the app, which is the test's own: the selection is the container that the app is, and `flow` the Flow
 * of its package, which the container uses.
 */
export async function checkout(t: TestContext) {
  const { root, made } = await checkouts(t, "app");
  return { root, ...made };
}

/** Two launches of one package, which are the two containers of its Flow: one takes the exposure, the other the listener, and a spare exposure is taken by none. */
export const twoLaunches = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, listener } from "@openknot-ts/flow";
const handler = command()({ run() { return 1; } });
const endpoint = expose({ handler });
const receiver = listener({ handler });
const spare = expose({ handler });
const usersApp = defineApplication({ inputs: [endpoint] });
const workersApp = defineApplication({ inputs: [receiver] });
runApplication(usersApp);
runApplication(workersApp);
`;

/** The checkout of the two launches, and the selections of the Flow and of each of its containers. */
export const containerCheckouts = workspaceTemplates("studio-containers-", async (root) => {
  await writeFile(join(root, ".gitignore"), "node_modules\n");
  await writeFile(join(root, "app.ts"), twoLaunches);
  git(root, "init", "--quiet");
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", "Base");
  const selected = (await applicationGraph(root)).structuredContent;
  assert.ok("selectedApplicationId" in selected && selected.selectedApplicationId);
  const { containers } = await flowGraph(root, selected.selectedApplicationId);
  const named = (name: string) => containers.find((container) => container.name === name)!.id;
  const flow: Selection = { applicationId: selected.selectedApplicationId };
  return {
    flow,
    users: { ...flow, container: named("usersApp · (module)") },
    workers: { ...flow, container: named("workersApp · (module)") },
  };
});

/** The patch that rewrites the app as `edit` says, and adds the files of `extra`. */
export const patchApp = (root: string, edit: (text: string) => string, extra: Record<string, string> = {}) =>
  patchOf(root, edit, source, "app.ts", extra);

export const rename =
  "const rename = command()({ run() { return 2; } });\nconst renameEndpoint = expose({ handler: rename });\n";

export const wire = (text: string, input = "renameEndpoint") =>
  text.replace("inputs: [endpoint, receiver]", `inputs: [endpoint, receiver, ${input}]`);

/** The inputs that the app of the checkout has: a knot of the app links every input that it has after the change. */
export const appInputs = [
  { to: { kind: "expose", name: "endpoint" }, relation: "inputs" },
  { to: { kind: "listener", name: "receiver" }, relation: "inputs" },
] as const;

export const knots = [
  { action: "add", kind: "command", name: "rename", description: "Renames a role." },
  {
    action: "add",
    kind: "expose",
    name: "renameEndpoint",
    description: "Serves the rename.",
    links: [{ to: "rename", relation: "handler" }],
  },
  {
    action: "modify",
    kind: "app",
    name: "app.ts · (module)",
    description: "Takes the endpoint.",
    target: { kind: "app", name: "app.ts · (module)" },
    links: [...appInputs, { to: "renameEndpoint", relation: "inputs" }],
  },
] as const;
