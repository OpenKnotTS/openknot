import { nodeName, targetKinds } from "./graph.ts";
import type { Graph, TargetKind } from "./graph.ts";
import { knotReference, knotSchema } from "./knot.ts";
import type { Knot } from "./knot.ts";
import { pairLayers } from "./pairing.ts";
import type { Pair } from "./pairing.ts";
import type { ContainerMatch, SourceInspection, Target } from "./static-graph.ts";
import { withStaticTargets } from "./static-graph.ts";
import { texts } from "./texts/index.ts";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

/** A selection: the ID of a Flow or Behavior target that the catalogue gave and, for a Flow, the ID of one of its containers. */
export const selectionSchema = z.strictObject({ applicationId: z.string(), container: z.string().optional() });
export type Selection = z.infer<typeof selectionSchema>;

/** The structured content of the `studio_graph` tool: the Flow and Behavior targets, and the selected one's knot with its graph or error. */
export const graphSchema = knotSchema.partial().extend({
  applications: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(targetKinds),
      name: z.string(),
      file: z.string(),
      line: z.number(),
    }),
  ),
  selectedApplicationId: z.string().optional(),
  descriptionGraph: z.unknown().optional(),
  selectionMissing: z.literal(true).optional(),
});

/** The structured content of the `studio_containers` tool: the containers that a Flow lists, each with where it is, and no graph. */
export const containersSchema = z.object({
  containers: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      file: z.string(),
      line: z.number(),
      launch: z.object({ file: z.string(), anchor: z.string(), name: z.string() }),
      ambiguous: z.literal(true).optional(),
    }),
  ),
});

/** The structured content of the `studio_container` tool: the graph of the container, or that the Flow lists none of that ID. */
export const containerSchema = z.looseObject({ missing: z.literal(true).optional() });

/** The structured content of the `studio_kept` tool: what the workspace was read as last for a selection, when it was read. */
export const keptSchema = z.object({
  graph: graphSchema.optional(),
  containers: containersSchema.shape.containers.optional(),
  container: z.unknown().optional(),
  current: z.boolean(),
});

/** The graph of a described target, with its links to source and, for a container, the node that stands for the launch. */
export function targetGraph(root: string, staticTarget: Target, description: Graph): Graph {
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
    const definitions = new Map(graph.definitions.map((node) => [node.id, node]));
    const inputs = graph.inputs.map((id) => ({
      id,
      name: nodeName(definitions.get(id)!),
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
        // The node is its container: what names the container, which is the ID of its target, names it.
        declaration: selected.id,
        ...(staticTarget.startupBody !== undefined ? { body: staticTarget.startupBody } : {}),
        ...(staticTarget.startupSource !== undefined ? { source: staticTarget.startupSource } : {}),
        ...staticTarget.startupRange,
      },
    };
  }
  return graph;
}

/** The container that a Flow lists by its ID. A selection that names another one, or one of a target with none, is refused. */
export function listedContainer<T extends { id: string }>(containers: T[] | undefined, id: string): T {
  const found = containers?.find((container) => container.id === id);
  if (!found) {
    throw new Error(texts.server.unknownContainer);
  }
  return found;
}

/** The Flow and Behavior targets of a snapshot, which are the targets of the picker: a launch is none of them. */
const topLevel = (targets: Target[]) =>
  targets.filter(
    (target): target is Target & { application: Target["application"] & { kind: TargetKind } } =>
      target.application.kind !== "app",
  );

/** What a target is described as, with its containers, which are targets of their own with the graph of their own DI. */
function applicationTarget(
  root: string,
  target: Target,
  describe: (target: Target) => Graph,
  containersOf: (target: Target) => ContainerMatch[],
): ApplicationTarget {
  let containers: ReturnType<ApplicationTarget["containers"]> | undefined;
  return {
    ...target.application,
    describe: () => targetGraph(root, target, describe(target)),
    containers: () =>
      (containers ??= containersOf(target).map(({ target: launch, ambiguous }) => ({
        ...applicationTarget(root, launch, describe, containersOf),
        ...(ambiguous ? { ambiguous: true as const } : {}),
      }))),
  };
}

/** The targets of the picker in its order, which is by their kind. */
const selectableOf = (targets: Target[]) =>
  topLevel(targets).sort((a, b) => targetKinds.indexOf(a.application.kind) - targetKinds.indexOf(b.application.kind));

/** The applications that a snapshot lists: its Flow and Behavior targets, as the picker shows them. */
export const applicationsOf = (targets: Target[]) =>
  selectableOf(targets).map(({ application: { id, kind, name, file, line } }) => ({ id, kind, name, file, line }));

/**
 * The result of the `studio_graph` tool for the requested application, or the first one found. The applications are always listed.
 */
export function graphResult(
  root: string,
  applicationId: string | undefined,
  targets: Target[],
  describe: (target: Target) => Graph,
) {
  const selectable = selectableOf(targets);
  const applications = applicationsOf(targets);
  const requested = applicationId === undefined ? applications[0] : applications.find(({ id }) => id === applicationId);
  if (applicationId !== undefined && !requested) {
    return {
      content: [{ type: "text" as const, text: texts.server.unknownApplication }],
      structuredContent: { applications, selectionMissing: true as const },
    };
  }
  const staticTarget = selectable.find(({ application }) => application.id === requested?.id);
  if (!staticTarget) {
    return {
      content: [{ type: "text" as const, text: texts.problems.noApplications }],
      structuredContent: { applications },
    };
  }
  const selected = staticTarget.application;
  const knot: Knot = {
    kind: selected.kind,
    name: selected.name,
    file: selected.file,
    line: selected.line,
    uri: `${pathToFileURL(resolve(root, selected.file))}#L${selected.line}`,
    description: texts.server.applicationComposition,
  };
  const descriptionGraph = targetGraph(root, staticTarget, describe(staticTarget));
  return {
    content: [{ type: "text" as const, text: knotReference(knot) }],
    structuredContent: { ...knot, applications, selectedApplicationId: selected.id, descriptionGraph },
  };
}

export type ApplicationTarget = Target["application"] & {
  describe: () => Graph;
  /** The containers of a Flow, which are none for any other target; one says when it may not wire what the Flow has. */
  containers: () => (ApplicationTarget & { ambiguous?: true })[];
};

/** What identifies a target, or a container of a Flow, across two snapshots of a workspace. */
type Matchable = Pick<ApplicationTarget, "id" | "file">;

/** Pair the targets of one snapshot with those of another, whatever moved, was edited or renamed in between. */
export function matchTargets<A extends Matchable, B extends Matchable>(
  before: A[],
  after: B[],
  renames: Map<string, string>,
): Pair<A, B>[] {
  // A target is what its ID says, wherever its file moved: a container, by its declaration, its application and its rank.
  return pairLayers(before, after, [
    {
      key: ({ id, file }, old) => {
        const moved = old ? renames.get(file) : undefined;
        return moved === undefined ? id : id.replace(`:${file}:`, () => `:${moved}:`);
      },
      equivalent: true,
    },
  ]);
}

/**
 * Use one snapshot for the catalogue, affected targets and selected graphs. The targets are the Flow and Behavior targets, which list
 * their containers; the launches are all of them, whether or not a Flow lists one, since a launch is what a container is paired with
 * in another snapshot.
 */
export function withApplicationGraphs<T>(
  root: string,
  changed: string[],
  use: (
    targets: ApplicationTarget[],
    affected: Set<string>,
    inspect: SourceInspection,
    launches: ApplicationTarget[],
  ) => T | Promise<T>,
): Promise<T> {
  return withStaticTargets(root, undefined, (targets, describe, importers, inspect, containersOf) => {
    const affected = importers(changed.map((file) => resolve(root, file)));
    const named = (list: Target[]) => list.map((target) => applicationTarget(root, target, describe, containersOf));
    return use(
      named(topLevel(targets)),
      affected,
      inspect,
      named(targets.filter((target) => target.application.kind === "app")),
    );
  });
}
