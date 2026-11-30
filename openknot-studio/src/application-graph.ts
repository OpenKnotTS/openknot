import { cardReference, cardSchema } from "./card.ts";
import type { Card } from "./card.ts";
import { nodeName, selectionKey, targetKinds } from "./graph.ts";
import type { Graph, Launch } from "./graph.ts";
import { pairLayers } from "./pairing.ts";
import type { Layer, Pair } from "./pairing.ts";
import type { SourceInspection, Target } from "./static-graph.ts";
import { withStaticTargets } from "./static-graph.ts";
import { texts } from "./texts/index.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

/** Where a launch is and what it says, which names it in every process whatever was added or removed around it. */
const launchSchema = z.object({ file: z.string(), anchor: z.string(), name: z.string(), text: z.string() });

/** A selection: the ID the catalogue gave and, for a launch, the launch that the ID named. */
export const selectionSchema = z.object({ applicationId: z.string(), launch: launchSchema.optional() });

/** The structured content of the `graph` tool: the applications, and the selected one's card with its graph or error. */
export const graphSchema = cardSchema.partial().extend({
  applications: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(targetKinds),
      name: z.string(),
      file: z.string(),
      line: z.number(),
      ambiguous: z.literal(true).optional(),
      launch: launchSchema.optional(),
    }),
  ),
  selectedApplicationId: z.string().optional(),
  descriptionGraph: z.unknown().optional(),
  selectionMissing: z.literal(true).optional(),
});

/** The graph of a described target, with its links to source and, for an App, the node that stands for the App. */
function targetGraph(root: string, staticTarget: Target, description: Graph): Graph {
  const selected = staticTarget.application;
  const uri = `${pathToFileURL(resolve(root, selected.file))}#L${selected.line}`;
  const graph: Graph = {
    ...description,
    root,
    definitions: description.definitions.map((node) => ({
      ...node,
      ...(node.location
        ? { location: { ...node.location, uri: `${pathToFileURL(node.location.file)}#L${node.location.line}` } }
        : {}),
    })),
  };
  if (selected.launch && graph.inputs) {
    const inputs = graph.inputs.map((id) => ({
      id,
      name: nodeName(graph.definitions.find((node) => node.id === id)!),
    }));
    graph.app = {
      id: 0,
      kind: "app",
      names: [selected.name],
      binding: "unknown",
      lifetime: "unknown",
      dependencies: [],
      references: [],
      decorations: [],
      sections: [{ name: "inputs", entries: inputs }],
      location: {
        file: resolve(root, selected.file),
        line: selected.line,
        uri,
        declaration: selectionKey(selected),
        ...(staticTarget.startupBody !== undefined ? { body: staticTarget.startupBody } : {}),
        ...(staticTarget.startupSource !== undefined ? { source: staticTarget.startupSource } : {}),
        ...staticTarget.startupRange,
      },
    };
  }
  return graph;
}

/**
 * The target that a selection names among the targets of a snapshot. An ID counts launches under a declaration, so
 * it names another launch once one is added or removed above it. A launch is therefore found by what it is, as the
 * Blueprint diff pairs the targets of two snapshots, and never by an ID that now names something else.
 */
export function resolveTarget<T extends Matchable>(
  { applicationId, launch }: { applicationId: string; launch?: Launch | undefined },
  targets: T[],
): T | undefined {
  const same = targets.find(({ id }) => id === applicationId);
  if (!launch || (same && selectionKey(same) === selectionKey({ id: applicationId, launch }))) {
    return same;
  }
  const named: Matchable = { id: applicationId, kind: "app", file: launch.file, name: launch.name, launch };
  return matchTargets([named], targets, new Map())[0]?.after;
}

/**
 * The result of the `graph` tool for the requested application, or the first one found, given with the compiler's view
 * of the snapshot while it is open to `use`. The applications are always listed. An analysis that fails is thrown, and
 * the MCP server reports it as a tool error.
 */
export function withApplicationGraph<T>(
  root: string,
  applicationId: string | undefined,
  launch: Launch | undefined,
  use: (result: ReturnType<typeof graphResult>, inspect: SourceInspection) => T,
): Promise<T> {
  return withStaticTargets(root, undefined, (targets, describe, _importers, inspect) =>
    use(graphResult(root, applicationId, launch, targets, describe), inspect),
  );
}

/** The result of the `graph` tool for the requested application, or the first one found. */
export function applicationGraph(root: string, applicationId?: string, launch?: Launch) {
  return withApplicationGraph(root, applicationId, launch, (result) => result);
}

function graphResult(
  root: string,
  applicationId: string | undefined,
  launch: Launch | undefined,
  targets: Target[],
  describe: (target: Target) => Graph,
) {
  const sorted = [...targets].sort(
    (a, b) => targetKinds.indexOf(a.application.kind) - targetKinds.indexOf(b.application.kind),
  );
  const applications = sorted.map((target) => target.application);
  const requested =
    applicationId === undefined ? applications[0] : resolveTarget({ applicationId, launch }, applications);
  if (applicationId !== undefined && !requested) {
    return {
      content: [{ type: "text" as const, text: texts.server.unknownApplication }],
      structuredContent: { applications, selectionMissing: true as const },
    };
  }
  const staticTarget = sorted.find(({ application }) => application === requested);
  if (!staticTarget) {
    return {
      content: [{ type: "text" as const, text: texts.problems.noApplications }],
      structuredContent: { applications },
    };
  }
  const selected = staticTarget.application;
  const card: Card = {
    kind: selected.kind,
    name: selected.name,
    file: selected.file,
    line: selected.line,
    uri: `${pathToFileURL(resolve(root, selected.file))}#L${selected.line}`,
    description: texts.server.applicationComposition,
  };
  const descriptionGraph = targetGraph(root, staticTarget, describe(staticTarget));
  return {
    content: [{ type: "text" as const, text: cardReference(card) }],
    structuredContent: { ...card, applications, selectedApplicationId: selected.id, descriptionGraph },
  };
}

export type ApplicationTarget = Target["application"] & { describe: () => Graph };

/** What identifies a target across two snapshots of a workspace. */
type Matchable = Pick<ApplicationTarget, "id" | "kind" | "file" | "name" | "launch">;

/** Pair the targets of one snapshot with those of another, whatever moved, was edited or renamed in between. */
export function matchTargets<A extends Matchable, B extends Matchable>(
  before: A[],
  after: B[],
  renames: Map<string, string>,
): Pair<A, B>[] {
  const localId = (target: Matchable) => target.id.slice(`static:${target.kind}:${target.file}:`.length);
  const layer = (identity: (target: Matchable) => string, equivalent = false): Layer<A, B> => ({
    key: (target, old) =>
      JSON.stringify([target.kind, (old && renames.get(target.file)) || target.file, identity(target)]),
    equivalent,
  });
  return pairLayers(before, after, [
    // Match unchanged launches by their invocation, before pairing edited launches under a unique anchor.
    layer(
      (target) => (target.launch ? JSON.stringify([target.launch.anchor, target.launch.text]) : localId(target)),
      true,
    ),
    layer((target) => (target.launch ? JSON.stringify([target.launch.anchor, target.name]) : localId(target))),
    layer((target) => (target.launch ? JSON.stringify([target.launch.anchor]) : localId(target))),
    // A renamed binding leaves the call itself unchanged, so of the launches still unpaired the one that is unique by
    // its text pairs across it.
    layer((target) => (target.launch ? target.launch.text : localId(target))),
  ]);
}

/** Use one snapshot for the catalogue, affected targets and selected graphs. */
export function withApplicationGraphs<T>(
  root: string,
  changed: string[],
  use: (targets: ApplicationTarget[], affected: Set<string>, inspect: SourceInspection) => T | Promise<T>,
): Promise<T> {
  return withStaticTargets(root, undefined, (targets, describe, importers, inspect) => {
    const affected = importers(changed.map((file) => resolve(root, file)));
    return use(
      targets.map((target) => ({
        ...target.application,
        describe: () => targetGraph(root, target, describe(target)),
      })),
      affected,
      inspect,
    );
  });
}
