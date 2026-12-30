import { inspectSelection } from "../../src/plan-analysis.ts";
import { applicationGraph } from "./containers.ts";
import { temporaryWorkspace } from "./workspace.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";

/** A package with a model that no node connects, and code of no knot beside a node, which a use of the name refers to. */
export async function unconnectedModel(t: TestContext) {
  const root = await temporaryWorkspace(t, "studio-declared-model-");
  await writeFile(
    join(root, "use.ts"),
    `import { operation } from "@openknot-ts/behavior";
import { Organization } from "./organization.ts";
void Organization;
export const unrelated = operation({});
`,
  );
  await writeFile(
    join(root, "organization.ts"),
    'import { model } from "@openknot-ts/behavior";\nexport const Organization = model()({});\n',
  );
  const { applications } = (await applicationGraph(root)).structuredContent;
  const target = applications[0];
  assert.ok(target);
  const { graph, references } = await inspectSelection(root, { applicationId: target.id });
  const model = graph.definitions.find((node) => node.names.includes("Organization"));
  assert.ok(model, "the model is a node of the graph");
  return { graph, references, model };
}
