import type { Graph, GraphNode, Source } from "../../graph.ts";
import { workspaceFile } from "../../identity.ts";
import { nodeIdentities } from "./identity.ts";
import { proposedFile } from "./shared.ts";
import type { Definitions } from "./types.ts";

/** Where the nodes of a graph are, as the knots say it: by the path from the workspace, which a patch has too. */
export function placesOf(graph: Graph) {
  const definitions: Definitions = new Map(graph.definitions.map((node) => [node.id, node]));
  // A knot names its file by the path from the workspace, which is the path that the files of a patch have.
  const relative = (file: string) => workspaceFile(graph.root, file);
  const where = (node: GraphNode) =>
    node.location && node.location.file !== proposedFile ? `${relative(node.location.file)}:${node.location.line}` : "";
  /** What a node is by what holds across a Refresh, which the IDs of the nodes do not (see identity.ts). */
  const { identityOf, ambiguous } = nodeIdentities(graph);
  const sourceOf = (node: GraphNode) =>
    node.location?.source
      ? {
          source: {
            path: relative(node.location.file),
            line: node.location.line,
            text: node.location.source,
            uri: node.location.uri,
          },
        }
      : {};
  /** The code that a section entry declares, as the source of its knot: from where it is. */
  const entrySourceOf = ({ value, source }: NonNullable<GraphNode["sections"]>[number]["entries"][number]) =>
    value !== undefined && source?.uri
      ? { source: { path: relative(source.file), line: source.line, text: value, uri: source.uri } }
      : {};
  const placeOf = (source: Source | undefined) => (source ? `${relative(source.file)}:${source.line}` : undefined);
  return { definitions, where, identityOf, ambiguous, sourceOf, entrySourceOf, placeOf };
}

export type Places = ReturnType<typeof placesOf>;
