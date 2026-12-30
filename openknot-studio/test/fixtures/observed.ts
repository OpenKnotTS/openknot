import type { ArchitectureKnot } from "../../src/architecture.ts";
import { conformance } from "../../src/architecture.ts";
import type { ObservedLink, ObservedNode } from "../../src/blueprint-diff.ts";

// What a patch makes of the graph, as `conformance` is given it: nodes with the status that the diff gave them, and the links
// between them. The patch has no lines of its own: what is judged here is the graph.
const place = (identity: string) => ({
  path: "src/role.ts",
  start: 1,
  end: 3,
  startOffset: 0,
  endOffset: 40,
  identity,
});
export const seen = (
  key: string,
  kind: string,
  name: string,
  status: ObservedNode["status"],
  identity: string,
): ObservedNode => ({
  key,
  kind,
  name,
  status,
  ...(status === "added" ? {} : { before: place(identity) }),
  ...(status === "deleted" ? {} : { after: place(identity) }),
});
const inspection = {
  root: "/work",
  workspace: [],
  inspect: undefined as never,
  graph: { definitions: [], problems: [] },
  readerKeys: new Map<number, string>(),
};
export const judge = (
  knots: ArchitectureKnot[],
  nodes: ObservedNode[],
  links: ObservedLink[] = [],
  beforeLinks: ObservedLink[] = [],
) => conformance({ knots }, { nodes, links, beforeLinks, base: inspection, preview: inspection }, "", []);
