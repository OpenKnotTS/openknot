import { planContext } from "../src/plan.ts";
import { relationRule } from "../src/relations.ts";
import { applicationGraph, flowGraph } from "./fixtures/containers.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

for (const example of ["modular", "quick-start"]) {
  test(`every relation that the analysis finds in the ${example} example is one that a plan may have`, async () => {
    const root = fileURLToPath(new URL(`../../example/${example}`, import.meta.url));
    const { applications } = (await applicationGraph(root)).structuredContent;
    assert.ok(applications.length);
    for (const { id } of applications) {
      const target = await flowGraph(root, id);
      for (const graph of [target, ...target.containers.map((container) => container.graph)]) {
        const links = planContext(graph).linkIndex;
        assert.ok(links.length);
        assert.deepEqual(
          links.flatMap(({ node, relation, target }) =>
            relationRule(node.kind, relation, target.kind) ? [] : [`${node.kind} ${relation} ${target.kind}`],
          ),
          [],
        );
      }
    }
  });
}
