import { withApplicationGraphs } from "./application-graph.ts";
import type { Graph } from "./graph.ts";
import { texts } from "./texts/index.ts";
import { drawnOf } from "./ui/blueprint-data.ts";
import { resolve } from "node:path";

/**
 * Prints the violations of every target and container of the folder that it is given, or else of the one that it runs in, and fails
 * when there are any. They are those that the panel of the Blueprint lists.
 */
const { title, rows } = texts.blueprint.violations;

/** The violations of a graph, each as a line that says where its knot is. */
function linesOf(graph: Graph) {
  const { N, violations } = drawnOf(graph);
  return violations.map(({ rule, node, subject }) => {
    const { name, source } = N[node]!;
    const row = rows[rule](name, N[subject]!.name);
    return source ? texts.located(row, source.path, source.line) : row;
  });
}

const graphs = await withApplicationGraphs(
  resolve(process.argv[2] ?? "."),
  [],
  (targets, _affected, _inspect, launches) => [...targets, ...launches].map((target) => target.describe()),
);
if (graphs.length) {
  // A knot that several targets share is one violation.
  const lines = [...new Set(graphs.flatMap(linesOf))];
  console.log([title(lines.length), ...lines].join("\n"));
  process.exitCode = lines.length ? 1 : 0;
} else {
  console.error(texts.problems.noApplications);
  process.exitCode = 1;
}
