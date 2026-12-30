import { listedContainer, matchTargets, withApplicationGraphs } from "./application-graph.ts";
import type { ApplicationTarget } from "./application-graph.ts";
import { saidIn } from "./contracts.ts";
import type { Said } from "./contracts.ts";
import {
  declaredRelations,
  declaredSections,
  inputKinds,
  nodeName,
  nodeRelations,
  outputPortKinds,
  valueKinds,
} from "./graph.ts";
import type { Binding, Graph, GraphNode, Instance } from "./graph.ts";
import { declarationOf, nodeIdentity } from "./identity.ts";
import { pairLayers } from "./pairing.ts";
import type { Layer, Pair } from "./pairing.ts";
import type { SourceInspection } from "./static-graph.ts";
import { declarationNames } from "./syntax.ts";
import { texts } from "./texts/index.ts";
import { nodeIdentities } from "./ui/blueprint-data/identity.ts";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export type ChangedPath = { status: string; path: string; from?: string | undefined };
/** Where a node is, and which node it is: by its declaration, or, when it has none, by what it is made of (see `nodeIdentities`). */
type Location = { path: string; line: number; uri: string; identity?: string };
type Entry = { label: string; before?: Location; after?: Location };
type Change = Entry & { status: "added" | "modified" | "deleted"; kind: string; details: string[] };
type GuardChange = Entry & { id: string; description: string };
/** What a declaration spans in a source file: its lines, and its characters, from `startOffset` up to `endOffset`. */
export type Span = {
  path: string;
  start: number;
  end: number;
  startOffset: number;
  endOffset: number;
  /** The call of the API that defines the node: where a knot may be wired into the node. */
  definition?: { offset: number; endOffset: number };
};
/** Where a node is: its own declaration, and what the factory call that returns it is bound to. */
export type Place = Span & { identity?: string; bound?: Span };
/** What a node of either graph is for a proposal: what pairs it across the snapshots, its change and where it is. */
export type ObservedNode = {
  key: string;
  kind: string;
  name: string;
  status: "added" | "modified" | "deleted" | "unchanged";
  /** It was wired by what the target holds, and the patch leaves its declaration unchanged and wired by nothing. */
  unwired?: true;
  /** The constants that the source binds the node to when its own declaration does not name it. */
  aliases?: string[];
  /** The patch adds it by what it wires or depends on: it writes neither its declaration nor a call that makes it, and does not wire it. */
  carried?: true;
  before?: Place;
  after?: Place;
  /** What its declaration says that it takes, gives, publishes, listens to and raises, on each side that has it. */
  said?: { before?: Said; after?: Said };
};
/** A relation of a snapshot's graph, between the keys of its nodes. */
export type ObservedLink = { from: string; relation: string; to: string };

/**
 * One side of a diff: its root, and the real roots of the workspace that its files are the files of (the snapshot, the workspace that
 * it is given what Git ignores of, and the user's), by which a file that is resolved is judged to be of it.
 */
type Snapshot = { root: string; workspace: string[] };

function within(root: string, file: string) {
  const path = relative(root, file);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

/** A file by its path from a root, which the root itself is `.`: the file that names the target of a folder. */
const fromRoot = (root: string, file: string) => relative(root, file) || ".";

/**
 * A file in the terms of both snapshots: its path from the snapshot, or from the workspace that the snapshot is given what Git ignores
 * of (see `Inspection`). A file of an installed package is told from the package: each side has an installation of its own.
 */
const sourceIdentity = (workspace: string[], moved: Map<string, string>, file: string) => {
  const root = workspace.find((folder) => within(folder, file));
  const path = root === undefined ? file : fromRoot(root, file);
  const parts = path.split(sep);
  const installed = parts.lastIndexOf("node_modules");
  return moved.get(path) ?? (installed < 0 ? path : parts.slice(installed).join(sep));
};

/** The factory calls that made an instance, in the terms of the other snapshot: their files are where a rename moved them. */
const callsOf = (instance: string, { root, workspace }: Snapshot, moved: Map<string, string>) =>
  (JSON.parse(instance) as Instance).map(([file, call]) =>
    JSON.stringify([sourceIdentity(workspace, moved, resolve(root, file)), call]),
  );

const siteKey = (node: GraphNode, file: string) => JSON.stringify([node.kind, file, node.location?.site]);

/**
 * What a node is in both snapshots, when its own file and declaration do not say it: those of the node that it was. Of what a Plan
 * renames, which may be made in another way too, each use is told by its order.
 */
type Subjects = Map<GraphNode, { file: string | undefined; declaration: string; use?: number }>;

/** What the nodes that a Plan renames were in the other snapshot: their names, by ID, and the factory calls that made them. */
type Former = { names: Map<number, string>; calls: Map<string, string> };

function inspect(
  graph: Graph | undefined,
  snapshot: Snapshot,
  project: string,
  moved: Map<string, string>,
  otherSites: Set<string>,
  subjects: Subjects,
  // What a node is, by the identity that the Plan names it by: its declaration, or, for a node that has none, what it is made of.
  named = graph && nodeIdentities(graph),
  /** What the nodes that the Plan renames were called, and the factory calls that made them. */
  { names: formerNames, calls: formerCalls }: Former = { names: new Map(), calls: new Map() },
) {
  const { root, workspace } = snapshot;
  const definitions = [...(graph?.app ? [graph.app] : []), ...(graph?.definitions ?? [])];
  const positions = new Map<number, Location>();
  const spans = new Map<number, Place>();
  const spanAt = (source: GraphNode["location"] | GraphNode["bound"]): Span | undefined =>
    source?.offset !== undefined && source.endOffset !== undefined && within(root, source.file)
      ? {
          path: relative(root, source.file),
          start: source.line,
          end: source.endLine ?? source.line,
          startOffset: source.offset,
          endOffset: source.endOffset,
          ...(source.definition ? { definition: source.definition } : {}),
        }
      : undefined;
  const keys = new Map<number, string>();
  const instances = new Map<number, string>();
  const counts = new Map<string, number>();
  for (const node of definitions) {
    const source = node.location;
    const declared = declarationOf(node);
    const path = source && within(root, source.file) ? relative(root, source.file) : undefined;
    const subject = subjects.get(node);
    const file = subject ? subject.file : source && sourceIdentity(workspace, moved, (declared ?? source).file);
    if (source && path !== undefined) {
      const span = spanAt(source);
      const bound = spanAt(node.bound);
      if (span) {
        spans.set(node.id, { ...span, ...(bound ? { bound } : {}) });
      }
      const identity = named?.identityOf(node);
      positions.set(node.id, {
        path,
        line: source.line,
        uri: `${pathToFileURL(resolve(project, path))}#L${source.line}`,
        ...(identity !== undefined ? { identity } : {}),
      });
    }
    const callsIn = (calls: string | undefined) =>
      calls === undefined
        ? undefined
        : JSON.stringify(callsOf(calls, snapshot, moved).map((call) => formerCalls.get(call) ?? call));
    const instance = callsIn(node.instance);
    if (instance !== undefined) {
      instances.set(node.id, instance);
    }
    const identity =
      node.kind === "app"
        ? "app"
        : JSON.stringify([
            node.kind,
            file,
            subject?.declaration ??
              declared?.declaration ??
              (source?.site && otherSites.has(siteKey(node, file!))
                ? ["call", source.site]
                : source?.column !== undefined
                  ? ["position", source.line, source.column]
                  : nodeName(node)),
            subject?.use ?? (declared ? callsIn(declared.instance) : instance),
          ]);
    const ordinal = counts.get(identity) ?? 0;
    counts.set(identity, ordinal + 1);
    keys.set(node.id, `${identity}:${ordinal}`);
  }
  const nodes = new Map(definitions.map((node) => [keys.get(node.id)!, node]));
  /** What a node calls another, which follows the name of the other: one that the Plan renames is called what it was. */
  const calls = (name: string, id: number | undefined) => {
    const former = id === undefined ? undefined : formerNames.get(id);
    return former !== undefined && name === nodeName(nodes.get(keys.get(id!)!)!) ? former : name;
  };
  const implementationBodies = new Set(["run", "factory", "initialize", "release", "dispose", "setup", "wrap"]);
  const entries = (items: NonNullable<GraphNode["sections"]>) =>
    items
      .filter(({ name }) => !implementationBodies.has(name))
      .map(({ name, entries }) => [
        name,
        entries.map((item) => [
          calls(item.name, item.id),
          item.id === undefined ? null : keys.get(item.id),
          item.value,
        ]),
      ]);
  const signature = (node: GraphNode) => ({
    name: nodeName(node),
    file: positions.get(node.id)?.path,
    binding: [node.binding, node.overrideValue, node.lifetime],
    relationships: declaredRelations(graph, node).map(({ id, relation, implementation }) => [
      keys.get(id),
      relation,
      !!implementation,
    ]),
    decorations: node.decorations.map((id) => keys.get(id)),
    requirements: node.dependencies.map(({ name, id, optional }) => [
      calls(name, id),
      id === undefined ? null : keys.get(id),
      optional,
    ]),
    sections: entries(declaredSections(graph, node) ?? []),
    composition: node.kind === "app" ? entries(graph?.composition ?? []) : [],
  });
  const owners = new Map<number, GraphNode[]>();
  for (const node of definitions) {
    for (const { id, implementation, wraps } of nodeRelations(node)) {
      if (!implementation && !wraps) {
        const found = owners.get(id) ?? [];
        found.push(node);
        owners.set(id, found);
      }
    }
  }
  /** The files of the factory calls that made a node. */
  const callFiles = ({ instance }: GraphNode) =>
    instance === undefined ? [] : (JSON.parse(instance) as Instance).map(([file]) => resolve(root, file));
  /** Whether something in the target wires the node: what a target declares and nothing wires is in the graph all the same. */
  const unwired = new Set(graph?.unused);
  const wired = (node: GraphNode) => !unwired.has(node.id);
  const flowKinds = new Set([...inputKinds, "command", "query"]);
  const endpoints = (start: GraphNode) => {
    const seen = new Set<number>();
    const found: Entry[] = [];
    const queue = [start];
    for (const node of queue) {
      if (seen.has(node.id)) {
        continue;
      }
      seen.add(node.id);
      if (wired(node) && flowKinds.has(node.kind)) {
        const location = positions.get(node.id);
        found.push({ label: nodeName(node), ...(location ? { after: location } : {}) });
      }
      queue.push(...(owners.get(node.id) ?? []));
      if (node.kind === "plug") {
        for (const id of node.references) {
          const port = nodes.get(keys.get(id) ?? "");
          if (port) {
            queue.push(port);
          }
        }
      }
    }
    return found;
  };
  const conflicts = new Map<string, Entry>();
  const providers = new Set(graph?.composition?.find(({ name }) => name === "providers")?.entries.map(({ id }) => id));
  const byPort = new Map<number, GraphNode[]>();
  for (const node of definitions) {
    if (node.kind === "plug" && providers.has(node.id)) {
      for (const id of new Set(node.references)) {
        const bound = byPort.get(id) ?? [];
        bound.push(node);
        byPort.set(id, bound);
      }
    }
  }
  // Inputs may have multiple native sources. Output plugs provide one Wire reference per port.
  for (const [id, bindings] of byPort) {
    const port = nodes.get(keys.get(id) ?? "");
    if (port && outputPortKinds.has(port.kind) && bindings.length > 1) {
      const location = positions.get(port.id);
      conflicts.set(keys.get(id)!, {
        label: texts.diff.multipleBindings(nodeName(port), bindings.map(nodeName)),
        ...(location ? { after: location } : {}),
      });
    }
  }
  /** The guards that the nodes attach: by the node and the name, and by the guard that it resolves to, with the line that attaches it. */
  const attachments = () =>
    [...nodes].flatMap(([owner, node]) =>
      (node.sections ?? [])
        .filter(({ name }) => name === "guards")
        .flatMap(({ entries }) =>
          entries.map(({ name, id, source }) => {
            const path = source && within(root, source.file) ? relative(root, source.file) : undefined;
            const identity = nodeIdentity(node, root);
            return {
              group: JSON.stringify([owner, name]),
              guard: id === undefined ? undefined : keys.get(id),
              label: `${nodeName(node)} · ${name}`,
              ...(source && path !== undefined
                ? {
                    at: {
                      path,
                      line: source.line,
                      uri: `${pathToFileURL(resolve(project, path))}#L${source.line}`,
                      ...(identity !== undefined ? { identity } : {}),
                    },
                  }
                : {}),
            };
          }),
        ),
    );
  return {
    graph,
    said: graph && saidIn(graph),
    nodes,
    keys,
    instances,
    positions,
    spans,
    signature,
    endpoints,
    conflicts,
    attachments,
    wired,
    callFiles,
  };
}

function inspectPair(
  before: Graph | undefined,
  after: Graph | undefined,
  { base, preview }: { base: Snapshot; preview: Snapshot },
  project: string,
  renames: Map<string, string>,
  newNames: ReadonlyMap<string, string>,
) {
  const unchanged = new Map<string, string>();
  const sites = (graph: Graph | undefined, { workspace }: Snapshot, moved: Map<string, string>) =>
    new Set(
      graph?.definitions.flatMap((node) =>
        node.location?.site ? [siteKey(node, sourceIdentity(workspace, moved, node.location.file))] : [],
      ),
    );
  const fileOf = (node: GraphNode, isBefore: boolean) =>
    sourceIdentity(
      (isBefore ? base : preview).workspace,
      isBefore ? renames : unchanged,
      (declarationOf(node) ?? node.location!).file,
    );
  // Declarations of one name are told apart by their order in the source, which a swap changes. They pair by what
  // they hold first, and by their order only for what that leaves.
  const layer = (identity: (declared: Binding) => unknown): Layer<GraphNode, GraphNode> => ({
    key: (node, isBefore) => JSON.stringify([node.kind, fileOf(node, isBefore), identity(declarationOf(node)!)]),
    equivalent: true,
  });
  const [subjectsBefore, subjectsAfter]: Subjects[] = [new Map(), new Map()];
  const namedBefore = before && nodeIdentities(before);
  const namedAfter = after && nodeIdentities(after);
  const former: Former = { names: new Map(), calls: new Map() };
  /** What declares a node, whichever factory call made this use of it. */
  const subjectOf = (node: GraphNode, named: ReturnType<typeof nodeIdentities>) => {
    const declared = declarationOf(node);
    return declared ? JSON.stringify([declared.file, declared.declaration]) : named.identityOf(node);
  };
  // What the Plan renames is paired by the name that it gives: in the file that has the node, or in the only one that has such a node.
  const renamedNodes = new Map<string, { name: string; olds: GraphNode[] }>();
  for (const node of newNames.size ? (before?.definitions ?? []) : []) {
    const name = newNames.get(namedBefore!.identityOf(node) ?? "");
    if (name !== undefined) {
      const declaration = JSON.stringify([subjectOf(node, namedBefore!), name]);
      const known = renamedNodes.get(declaration) ?? { name, olds: [] };
      known.olds.push(node);
      renamedNodes.set(declaration, known);
    }
  }
  const byName = Map.groupBy(renamedNodes.size ? (after?.definitions ?? []) : [], nodeName);
  for (const [declaration, { name, olds }] of renamedNodes) {
    const old = olds[0]!;
    const candidates = (byName.get(name) ?? []).filter(({ kind }) => kind === old.kind);
    const file = old.location && fileOf(old, true);
    const near = candidates.filter((node) => node.location && fileOf(node, false) === file);
    const found = near.length ? near : candidates;
    if (new Set(found.map((node) => subjectOf(node, namedAfter!))).size !== 1) {
      continue;
    }
    olds.forEach((node, use) => subjectsBefore!.set(node, { file, declaration, use }));
    found.forEach((node, use) => {
      subjectsAfter!.set(node, { file, declaration, use });
      former.names.set(node.id, nodeName(old));
      // A factory call is told by its text, which has the name: what the call makes now is what it made before.
      const [were, are] = [olds[use]?.instance, node.instance];
      if (were !== undefined && are !== undefined && olds.length === found.length) {
        const calls = callsOf(were, base, renames);
        const now = callsOf(are, preview, unchanged);
        if (calls.length === now.length) {
          now.forEach((call, step) => former.calls.set(call, calls[step]!));
        }
      }
    });
  }
  const unpaired = (graph: Graph | undefined, subjects: Subjects) =>
    (graph?.definitions ?? []).filter((node) => declarationOf(node) && !subjects.has(node));
  for (const { before: old, after: fresh } of pairLayers(
    unpaired(before, subjectsBefore!),
    unpaired(after, subjectsAfter!),
    [layer(({ declaration, body }) => [declarationNames(declaration), body]), layer(({ declaration }) => declaration)],
  )) {
    if (old && fresh) {
      subjectsAfter!.set(fresh, { file: fileOf(fresh, false), declaration: declarationOf(old)!.declaration });
    }
  }
  return {
    before: inspect(before, base, project, renames, sites(after, preview, unchanged), subjectsBefore!, namedBefore),
    after: inspect(
      after,
      preview,
      project,
      unchanged,
      sites(before, base, renames),
      subjectsAfter!,
      namedAfter,
      former,
    ),
  };
}

function declarationKey(node: GraphNode | undefined, instances: Map<number, string>) {
  const source = node?.location;
  return source && [source.file, source.line, source.column, source.declaration, instances.get(node.id)];
}

type Side = ReturnType<typeof inspect>;

const guardImplementation = "guard implementation";

/** How a node on both sides differs: in its fields, and for a guard in its implementation, which the factory calls that make it are of. */
function differences(before: Side, after: Side, old: GraphNode, fresh: GraphNode, fieldsToIgnore: string[] = []) {
  const oldSignature = before.signature(old);
  const newSignature = after.signature(fresh);
  const details = Object.keys(oldSignature).filter(
    (field) =>
      !fieldsToIgnore.includes(field) &&
      JSON.stringify(oldSignature[field as keyof typeof oldSignature]) !==
        JSON.stringify(newSignature[field as keyof typeof newSignature]),
  );
  if (
    old.kind === "guard" &&
    (old.location?.body !== fresh.location?.body || before.instances.get(old.id) !== after.instances.get(fresh.id))
  ) {
    details.push(guardImplementation);
  }
  return details;
}

function guardDefinitions(before: Side, after: Side, found: Map<string, Omit<GuardChange, "id">>) {
  for (const [key, fresh] of after.nodes) {
    const old = before.nodes.get(key);
    if (old && fresh.kind === "guard" && differences(before, after, old, fresh, ["file", "name"]).length) {
      const identity = JSON.stringify([declarationKey(old, before.instances), declarationKey(fresh, after.instances)]);
      const left = before.positions.get(old.id);
      const right = after.positions.get(fresh.id);
      found.set(identity, {
        label: nodeName(fresh),
        description: texts.diff.definitionChanged,
        ...(left ? { before: left } : {}),
        ...(right ? { after: right } : {}),
      });
    }
  }
}

/** The compiler's view of a snapshot, for as long as the diff is being made. */
export type Inspection = Snapshot & { inspect: SourceInspection };
/** What is observed of a diff: its nodes and links, and the compiler's view of each side. */
export type Observed = {
  nodes: ObservedNode[];
  beforeLinks: ObservedLink[];
  links: ObservedLink[];
  base: Inspection & { graph: Graph; readerKeys: ReadonlyMap<number, string> };
  preview: Observed["base"];
};

/**
 * Compare the graphs of a target in two snapshots. A caller that has to read the sources of the two snapshots as the
 * compiler binds them gives `judge`, which is run while they are open, and its answer is `judged`. The nodes that a Plan
 * renames are by their identities in `newNames`, with the name that each gets: a node of that name is the node that it was. What
 * Git ignores in a snapshot is of the workspace at `project`, by its real path.
 */
export function blueprintDiff<Judged = undefined>(
  beforeRoot: string,
  afterRoot: string,
  project: string,
  target: string,
  files: ChangedPath[],
  container?: string,
  judge?: (observed: Observed) => Judged,
  newNames: ReadonlyMap<string, string> = new Map(),
) {
  const renames = new Map(files.flatMap(({ from, path }) => (from ? [[from, path] as const] : [])));
  const oldPaths = new Set(files.map(({ from, path }) => from ?? path));
  const newPaths = new Set(files.map(({ path }) => path));
  return withApplicationGraphs(beforeRoot, [...oldPaths], (before, oldAffected, beforeInspect, beforeLaunches) =>
    withApplicationGraphs(afterRoot, [...newPaths], (after, newAffected, afterInspect, afterLaunches) => {
      const pairs = matchTargets([...before, ...beforeLaunches], [...after, ...afterLaunches], renames);
      const affected = new Set([
        ...[...oldAffected].map((file) => sourceIdentity([beforeRoot], renames, file)),
        ...[...newAffected].map((file) => fromRoot(afterRoot, file)),
      ]);
      return compareGraphs(
        project,
        selectedId(before, target, container),
        pairs,
        affected,
        renames,
        oldPaths,
        newPaths,
        {
          base: { root: beforeRoot, workspace: [beforeRoot, project], inspect: beforeInspect },
          preview: { root: afterRoot, workspace: [afterRoot, project], inspect: afterInspect },
        },
        judge,
        newNames,
      );
    }),
  );
}

/** The ID of the target that a selection compares: the Flow or Behavior that it names, or the container of it that it names. */
function selectedId(targets: ApplicationTarget[], applicationId: string, container: string | undefined) {
  const target = targets.find(({ id }) => id === applicationId);
  return target && container !== undefined ? listedContainer(target.containers(), container).id : target?.id;
}

function compareGraphs<Judged>(
  project: string,
  baseline: string | undefined,
  pairs: Pair<ApplicationTarget>[],
  affected: Set<string>,
  renames: Map<string, string>,
  oldPaths: Set<string>,
  newPaths: Set<string>,
  inspections: { base: Inspection; preview: Inspection },
  judge: ((observed: Observed) => Judged) | undefined,
  newNames: ReadonlyMap<string, string>,
) {
  const selected = pairs.find((pair) => pair.before?.id === baseline);
  if (!selected?.before) {
    throw new Error(texts.diff.noBaselineTarget);
  }
  const previous = selected.before.describe();
  const next = selected.after?.describe();
  const { before, after } = inspectPair(previous, next, inspections, project, renames, newNames);
  const changes: Change[] = [];
  const observed: ObservedNode[] = [];
  const flows = new Map<string, Entry>();
  const addFlows = (side: typeof before, node: GraphNode, wasBefore: boolean) => {
    for (const flow of side.endpoints(node)) {
      const key = JSON.stringify([flow.label, flow.after && (renames.get(flow.after.path) ?? flow.after.path)]);
      const old = flows.get(key) ?? { label: flow.label };
      if (flow.after) {
        if (wasBefore) {
          old.before = flow.after;
        } else {
          old.after = flow.after;
        }
      }
      flows.set(key, old);
    }
  };
  for (const key of new Set([...before.nodes.keys(), ...after.nodes.keys()])) {
    const old = before.nodes.get(key);
    const fresh = after.nodes.get(key);
    const left = old && before.positions.get(old.id);
    const right = fresh && after.positions.get(fresh.id);
    const label = nodeName((fresh ?? old)!);
    const kind = (fresh ?? old)!.kind;
    const links = { ...(left ? { before: left } : {}), ...(right ? { after: right } : {}) };
    // A node that a patch wires or unwires has changed for the target, whatever else holds: its declaration is the same.
    const wasWired = !!old && before.wired(old);
    const isWired = !!fresh && after.wired(fresh);
    const wiring = old && fresh && wasWired !== isWired ? [isWired ? texts.diff.wired : texts.diff.unwired] : [];
    const changesOfDeclaration = old && fresh ? differences(before, after, old, fresh) : [];
    const status = !old ? "added" : !fresh ? "deleted" : changesOfDeclaration.length ? "modified" : "unchanged";
    const details = [...changesOfDeclaration, ...wiring];
    if (status !== "unchanged" || wiring.length) {
      changes.push({ label, kind, status: status === "unchanged" ? "modified" : status, details, ...links });
    }
    const spanOf = (side: typeof before, node: GraphNode | undefined, place: Location | undefined) => {
      const span = node && side.spans.get(node.id);
      return span ? { ...span, ...(place?.identity !== undefined ? { identity: place.identity } : {}) } : undefined;
    };
    const beforeSpan = spanOf(before, old, left);
    const afterSpan = spanOf(after, fresh, right);
    const writes = (node: GraphNode) =>
      [node.location?.file, ...after.callFiles(node)].some(
        (file) => file === undefined || newPaths.has(sourceIdentity(inspections.preview.workspace, new Map(), file)),
      );
    // An error or a model is wired by nothing: it is what the code that refers to it can end with, or is of.
    const carried = !old && fresh && !writes(fresh) && (valueKinds.has(kind) || !after.wired(fresh));
    observed.push({
      key,
      kind,
      name: label,
      ...(fresh?.aliases ? { aliases: fresh.aliases } : {}),
      ...(carried ? { carried: true as const } : {}),
      // Each change of a guard's implementation is approved as itself (see `guardDefinitions`): its links are as they were.
      status:
        status === "modified" && changesOfDeclaration.every((detail) => detail === guardImplementation)
          ? "unchanged"
          : status,
      ...(status === "unchanged" && wasWired && !isWired ? { unwired: true as const } : {}),
      ...(beforeSpan ? { before: beforeSpan } : {}),
      ...(afterSpan ? { after: afterSpan } : {}),
      said: {
        ...(old ? { before: before.said!(old) } : {}),
        ...(fresh ? { after: after.said!(fresh) } : {}),
      },
    });
    const touched =
      !old || !fresh || !!details.length || (left && oldPaths.has(left.path)) || (right && newPaths.has(right.path));
    if (touched) {
      if (old) {
        addFlows(before, old, true);
      }
      if (fresh) {
        addFlows(after, fresh, false);
      }
    }
  }
  // The targets that a patch can change are described on both sides, and all of them when one appears or disappears.
  const described = [{ before, after }];
  const retargeted = pairs.some((pair) => !pair.before || !pair.after);
  for (const pair of pairs) {
    const file = pair.after?.file ?? renames.get(pair.before!.file) ?? pair.before!.file;
    if (pair !== selected && (retargeted || affected.has(file))) {
      described.push(
        inspectPair(pair.before?.describe(), pair.after?.describe(), inspections, project, renames, newNames),
      );
    }
  }
  const definitions = new Map<string, Omit<GuardChange, "id">>();
  for (const pair of described) {
    guardDefinitions(pair.before, pair.after, definitions);
  }
  /** What one side attaches of every described target: an attachment that several targets show is one. */
  const attached = (side: "before" | "after") =>
    new Map(
      described
        .flatMap((pair) => pair[side].attachments())
        .map((attachment) => [JSON.stringify([attachment.group, attachment.guard]), attachment] as const),
    );
  const [attachedBefore, attachedAfter] = [attached("before"), attached("after")];
  const alone = (mine: typeof attachedBefore, other: typeof attachedBefore) =>
    [...mine].filter(([key]) => !other.has(key)).map(([, attachment]) => attachment);
  const [removed, added] = [alone(attachedBefore, attachedAfter), alone(attachedAfter, attachedBefore)];
  const guards = [...definitions.values()];
  for (const group of new Set([...removed, ...added].map((attachment) => attachment.group))) {
    const gone = removed.filter((attachment) => attachment.group === group);
    const came = added.filter((attachment) => attachment.group === group);
    for (let index = 0; index < Math.max(gone.length, came.length); index++) {
      const old = gone[index];
      const fresh = came[index];
      guards.push({
        label: (fresh ?? old)!.label,
        description: texts.diff.attachmentChanged,
        ...(old?.at ? { before: old.at } : {}),
        ...(fresh?.at ? { after: fresh.at } : {}),
      });
    }
  }
  // A problem is the same one when only its line moved: a patch above it must not make it look new.
  const { base, preview } = inspections;
  const placed = (problem: string, { workspace }: Snapshot, place: string) =>
    workspace.reduce((text, root) => text.replaceAll(root, place), problem);
  const problemKey = (problem: string, snapshot: Snapshot) =>
    placed(problem, snapshot, "").replace(/(\.[cm]?[jt]sx?):\d+/g, "$1");
  const baselineProblems = new Map<string, number>();
  for (const problem of previous.problems) {
    const key = problemKey(problem, base);
    baselineProblems.set(key, (baselineProblems.get(key) ?? 0) + 1);
  }
  const projectProblems = next?.problems ?? [];
  const pending = [
    texts.diff.unverified,
    ...(!next ? [texts.diff.noProposedTarget] : []),
    ...projectProblems
      .filter((problem) => {
        const key = problemKey(problem, preview);
        const known = baselineProblems.get(key) ?? 0;
        baselineProblems.set(key, Math.max(known - 1, 0));
        return !known;
      })
      .map((problem) => placed(problem, preview, project)),
  ];
  const linksOf = (side: Side): ObservedLink[] =>
    [...side.nodes].flatMap(([from, node]) =>
      declaredRelations(side.graph, node).flatMap(({ id, relation }) => {
        const to = side.keys.get(id);
        return to === undefined ? [] : [{ from, relation, to }];
      }),
    );
  const judged = judge?.({
    nodes: observed,
    beforeLinks: linksOf(before),
    links: linksOf(after),
    base: { ...base, graph: previous, readerKeys: before.keys },
    preview: {
      ...preview,
      graph: next ?? { root: preview.root, definitions: [], problems: [] },
      readerKeys: after.keys,
    },
  });
  return {
    changes,
    judged: judged as Judged,
    flows: [...flows.values()],
    conflicts: [...after.conflicts]
      .filter(([key, entry]) => before.conflicts.get(key)?.label !== entry.label)
      .map(([, entry]) => entry),
    guards: guards.map((entry, index): GuardChange => ({ ...entry, id: `guard-${index + 1}` })),
    pending,
  };
}
