import { matchTargets, resolveTarget, withApplicationGraphs } from "./application-graph.ts";
import type { ApplicationTarget } from "./application-graph.ts";
import { nodeIdentity, nodeName, nodeRelations } from "./graph.ts";
import type { Graph, GraphNode, Instance, Launch } from "./graph.ts";
import { pairLayers } from "./pairing.ts";
import type { Layer, Pair } from "./pairing.ts";
import type { SourceInspection } from "./static-graph.ts";
import { declarationNames } from "./syntax.ts";
import { texts } from "./texts/index.ts";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export type ChangedPath = { status: string; path: string; from?: string | undefined };
/** Where a node is, and, when its declaration names it (see `nodeIdentity`), which declaration it is. */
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
  /** The call of the API that defines the node: where a card may be wired into the node. */
  definition?: { offset: number; endOffset: number };
};
/** What a node of either graph is for a proposal: what pairs it across the snapshots, its change and where it is. */
export type ObservedNode = {
  key: string;
  kind: string;
  name: string;
  status: "added" | "modified" | "deleted" | "unchanged";
  before?: Span & { identity?: string };
  after?: Span & { identity?: string };
};
/** A relation of the graph that the patch makes, between the keys of its nodes. */
export type ObservedLink = { from: string; relation: string; to: string };

function within(root: string, file: string) {
  const path = relative(root, file);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
}

const sourceIdentity = (root: string, moved: Map<string, string>, file: string) => {
  if (!within(root, file)) {
    return file;
  }
  const path = relative(root, file);
  return moved.get(path) ?? path;
};

/** An instance in the terms of the other snapshot: its files are where a rename moved them. */
const instanceIdentity = (instance: string, moved: Map<string, string>) =>
  JSON.stringify((JSON.parse(instance) as Instance).map(([file, call]) => [moved.get(file) ?? file, call]));

const siteKey = (node: GraphNode, file: string) => JSON.stringify([node.kind, file, node.location?.site]);

function inspect(
  graph: Graph | undefined,
  root: string,
  project: string,
  moved: Map<string, string>,
  otherSites: Set<string>,
  declarations: Map<GraphNode, string>,
) {
  const definitions = [...(graph?.app ? [graph.app] : []), ...(graph?.definitions ?? [])];
  const positions = new Map<number, Location>();
  const spans = new Map<number, Span>();
  const keys = new Map<number, string>();
  const instances = new Map<number, string>();
  const counts = new Map<string, number>();
  for (const node of definitions) {
    const source = node.location;
    const path = source && within(root, source.file) ? relative(root, source.file) : undefined;
    const file = source && sourceIdentity(root, moved, source.file);
    if (source && path !== undefined) {
      if (source.offset !== undefined && source.endOffset !== undefined) {
        spans.set(node.id, {
          path,
          start: source.line,
          end: source.endLine ?? source.line,
          startOffset: source.offset,
          endOffset: source.endOffset,
          ...(source.definition ? { definition: source.definition } : {}),
        });
      }
      const identity = nodeIdentity(node, root);
      positions.set(node.id, {
        path,
        line: source.line,
        uri: `${pathToFileURL(resolve(project, path))}#L${source.line}`,
        ...(identity !== undefined ? { identity } : {}),
      });
    }
    const instance = node.instance === undefined ? undefined : instanceIdentity(node.instance, moved);
    if (instance !== undefined) {
      instances.set(node.id, instance);
    }
    const identity =
      node.kind === "app"
        ? "app"
        : JSON.stringify([
            node.kind,
            file,
            (source && declarations.get(node)) ??
              source?.declaration ??
              (source?.site && otherSites.has(siteKey(node, file!))
                ? ["call", source.site]
                : source?.column !== undefined
                  ? ["position", source.line, source.column]
                  : nodeName(node)),
            instance,
          ]);
    const ordinal = counts.get(identity) ?? 0;
    counts.set(identity, ordinal + 1);
    keys.set(node.id, `${identity}:${ordinal}`);
  }
  const nodes = new Map(definitions.map((node) => [keys.get(node.id)!, node]));
  const implementationBodies = new Set(["run", "factory", "initialize", "release", "dispose", "setup"]);
  const entries = (items: NonNullable<GraphNode["sections"]>) =>
    items
      .filter(({ name }) => !implementationBodies.has(name))
      .map(({ name, entries }) => [
        name,
        entries.map((item) => [item.name, item.id === undefined ? null : keys.get(item.id), item.value]),
      ]);
  const signature = (node: GraphNode) => ({
    name: nodeName(node),
    file: positions.get(node.id)?.path,
    binding: [node.binding, node.overrideValue, node.lifetime],
    relationships: nodeRelations(node).map(({ id, relation, implementation }) => [
      keys.get(id),
      relation,
      !!implementation,
    ]),
    requirements: node.dependencies.map(({ name, id, optional }) => [
      name,
      id === undefined ? null : keys.get(id),
      optional,
    ]),
    sections: entries(node.sections ?? []),
    composition: node.kind === "app" ? entries(graph?.composition ?? []) : [],
  });
  const owners = new Map<number, GraphNode[]>();
  for (const node of definitions) {
    for (const { id, implementation } of nodeRelations(node)) {
      if (!implementation) {
        const found = owners.get(id) ?? [];
        found.push(node);
        owners.set(id, found);
      }
    }
  }
  const flowKinds = new Set(["expose", "listener", "scheduler", "topic", "broadcast", "command", "query"]);
  const endpoints = (start: GraphNode) => {
    const seen = new Set<number>();
    const found: Entry[] = [];
    const queue = [start];
    for (const node of queue) {
      if (seen.has(node.id)) {
        continue;
      }
      seen.add(node.id);
      if (flowKinds.has(node.kind)) {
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
  const singleBinding = new Set(["publisher", "reader", "writer", "unit-of-work", "topic", "broadcast"]);
  for (const [id, bindings] of byPort) {
    const port = definitions.find((node) => node.id === id);
    if (port && singleBinding.has(port.kind) && bindings.length > 1) {
      const location = positions.get(port.id);
      conflicts.set(keys.get(id)!, {
        label: texts.diff.multipleBindings(nodeName(port), bindings.map(nodeName)),
        ...(location ? { after: location } : {}),
      });
    }
  }
  /** The guards that a node attaches, by name: what each one is and the line that attaches it. */
  const attachments = (node?: GraphNode) =>
    new Map(
      node?.sections
        ?.filter(({ name }) => name === "guards")
        .flatMap(({ entries }) =>
          entries.map(({ name, id, source }) => {
            const path = source && within(root, source.file) ? relative(root, source.file) : undefined;
            const identity = nodeIdentity(node!, root);
            return [
              name,
              {
                target: id === undefined ? undefined : keys.get(id),
                declaration: id === undefined ? undefined : declarationKey(nodes.get(keys.get(id)!), instances),
                source: source && [source.file, source.line, source.column],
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
              },
            ] as const;
          }),
        ) ?? [],
    );
  return { nodes, keys, instances, positions, spans, signature, endpoints, conflicts, attachments };
}

function inspectPair(
  before: Graph | undefined,
  after: Graph | undefined,
  beforeRoot: string,
  afterRoot: string,
  project: string,
  renames: Map<string, string>,
) {
  const unchanged = new Map<string, string>();
  const sites = (graph: Graph | undefined, root: string, moved: Map<string, string>) =>
    new Set(
      graph?.definitions.flatMap((node) =>
        node.location?.site ? [siteKey(node, sourceIdentity(root, moved, node.location.file))] : [],
      ),
    );
  const declared = (graph: Graph | undefined) =>
    (graph?.definitions ?? []).filter(({ location }) => location?.declaration);
  const fileOf = (node: GraphNode, isBefore: boolean) =>
    sourceIdentity(isBefore ? beforeRoot : afterRoot, isBefore ? renames : unchanged, node.location!.file);
  // Declarations of one name are told apart by their order in the source, which a swap changes. They pair by what
  // they hold first, and by their order only for what that leaves.
  const layer = (identity: (node: GraphNode) => unknown): Layer<GraphNode, GraphNode> => ({
    key: (node, isBefore) => JSON.stringify([node.kind, fileOf(node, isBefore), identity(node)]),
    equivalent: true,
  });
  const renamed = new Map<GraphNode, string>();
  for (const { before: old, after: fresh } of pairLayers(declared(before), declared(after), [
    layer((node) => [declarationNames(node.location!.declaration!), node.location!.body]),
    layer((node) => node.location!.declaration),
  ])) {
    if (old && fresh) {
      renamed.set(fresh, old.location!.declaration!);
    }
  }
  return {
    before: inspect(before, beforeRoot, project, renames, sites(after, afterRoot, unchanged), new Map()),
    after: inspect(after, afterRoot, project, unchanged, sites(before, beforeRoot, renames), renamed),
  };
}

function declarationKey(node: GraphNode | undefined, instances: Map<number, string>) {
  const source = node?.location;
  return source && [source.file, source.line, source.column, source.declaration, instances.get(node.id)];
}

type Side = ReturnType<typeof inspect>;

/** How a node on both sides differs: in its fields, and for a guard in its implementation. */
function differences(before: Side, after: Side, old: GraphNode, fresh: GraphNode, fieldsToIgnore: string[] = []) {
  const oldSignature = before.signature(old);
  const newSignature = after.signature(fresh);
  const details = Object.keys(oldSignature).filter(
    (field) =>
      !fieldsToIgnore.includes(field) &&
      JSON.stringify(oldSignature[field as keyof typeof oldSignature]) !==
        JSON.stringify(newSignature[field as keyof typeof newSignature]),
  );
  if (old.kind === "guard" && old.location?.body !== fresh.location?.body) {
    details.push("guard implementation");
  }
  return details;
}

/**
 * The guard changes of one target, each under what identifies it: what attaches a guard, or the guard's own declaration.
 * A change that several targets share is the same change.
 */
function guardChanges(before: Side, after: Side, found: Map<string, Omit<GuardChange, "id">>, selected: boolean) {
  const record = (identity: unknown[], change: Omit<GuardChange, "id">) => {
    const key = JSON.stringify(identity);
    if (selected || !found.has(key)) {
      found.set(key, change);
    }
  };
  for (const key of new Set([...before.nodes.keys(), ...after.nodes.keys()])) {
    const old = before.nodes.get(key);
    const fresh = after.nodes.get(key);
    const left = old && before.positions.get(old.id);
    const right = fresh && after.positions.get(fresh.id);
    const label = nodeName((fresh ?? old)!);
    const oldGuards = before.attachments(old);
    const newGuards = after.attachments(fresh);
    for (const name of new Set([...oldGuards.keys(), ...newGuards.keys()])) {
      const a = oldGuards.get(name);
      const b = newGuards.get(name);
      if (!a || !b || a.target !== b.target) {
        record(
          [
            "attachment",
            name,
            a && [declarationKey(old, before.instances), a.source, a.declaration],
            b && [declarationKey(fresh, after.instances), b.source, b.declaration],
          ],
          {
            label: `${label} · ${name}`,
            description: texts.diff.attachmentChanged,
            ...(a?.at ? { before: a.at } : {}),
            ...(b?.at ? { after: b.at } : {}),
          },
        );
      }
    }
    if (old && fresh && fresh.kind === "guard" && differences(before, after, old, fresh, ["file", "name"]).length) {
      record(["definition", declarationKey(old, before.instances), declarationKey(fresh, after.instances)], {
        label,
        description: texts.diff.definitionChanged,
        ...(left ? { before: left } : {}),
        ...(right ? { after: right } : {}),
      });
    }
  }
}

/** The compiler's view of the source files of one side of a diff, for as long as the diff is being made. */
/**
 * A snapshot with the compiler's view of it: its root, and the real roots of the workspace that its files are the
 * files of (the snapshot, and the checkout that it is of), by which a file that is resolved is judged to be of it.
 */
export type Inspection = { root: string; workspace: string[]; inspect: SourceInspection };
/** What is observed of a diff: its nodes and links, and the compiler's view of each side. */
export type Observed = { nodes: ObservedNode[]; links: ObservedLink[]; base: Inspection; preview: Inspection };

/**
 * Compare the graphs of a target in two snapshots. A caller that has to read the sources of the two snapshots as the
 * compiler binds them gives `judge`, which is run while they are open, and its answer is `judged`.
 */
export function blueprintDiff<Judged = undefined>(
  beforeRoot: string,
  afterRoot: string,
  project: string,
  target: string,
  files: ChangedPath[],
  launch?: Launch,
  judge?: (observed: Observed) => Judged,
) {
  const renames = new Map(files.flatMap(({ from, path }) => (from ? [[from, path] as const] : [])));
  const oldPaths = new Set(files.map(({ from, path }) => from ?? path));
  const newPaths = new Set(files.map(({ path }) => path));
  return withApplicationGraphs(beforeRoot, [...oldPaths], (before, oldAffected, beforeInspect) =>
    withApplicationGraphs(afterRoot, [...newPaths], (after, newAffected, afterInspect) => {
      const pairs = matchTargets(before, after, renames);
      const affected = new Set([
        ...[...oldAffected].map((file) => sourceIdentity(beforeRoot, renames, file)),
        ...[...newAffected].map((file) => relative(afterRoot, file)),
      ]);
      return compareGraphs(
        beforeRoot,
        afterRoot,
        project,
        resolveTarget({ applicationId: target, launch }, before),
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
      );
    }),
  );
}

function compareGraphs<Judged>(
  beforeRoot: string,
  afterRoot: string,
  project: string,
  baseline: ApplicationTarget | undefined,
  pairs: Pair<ApplicationTarget>[],
  affected: Set<string>,
  renames: Map<string, string>,
  oldPaths: Set<string>,
  newPaths: Set<string>,
  inspections: Pick<Observed, "base" | "preview">,
  judge: ((observed: Observed) => Judged) | undefined,
) {
  const selected = pairs.find((pair) => pair.before === baseline);
  if (!selected?.before) {
    throw new Error(texts.diff.noBaselineTarget);
  }
  const previous = selected.before.describe();
  const next = selected.after?.describe();
  const { before, after } = inspectPair(previous, next, beforeRoot, afterRoot, project, renames);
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
    const details = old && fresh ? differences(before, after, old, fresh) : [];
    const status = !old ? "added" : !fresh ? "deleted" : details.length ? "modified" : "unchanged";
    if (status !== "unchanged") {
      changes.push({ label, kind, status, details, ...links });
    }
    const spanOf = (side: typeof before, node: GraphNode | undefined, place: Location | undefined) => {
      const span = node && side.spans.get(node.id);
      return span ? { ...span, ...(place?.identity !== undefined ? { identity: place.identity } : {}) } : undefined;
    };
    const beforeSpan = spanOf(before, old, left);
    const afterSpan = spanOf(after, fresh, right);
    observed.push({
      key,
      kind,
      name: label,
      status,
      ...(beforeSpan ? { before: beforeSpan } : {}),
      ...(afterSpan ? { after: afterSpan } : {}),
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
  // A change to a file can alter the guards of every target that depends on it, whichever target is shown.
  const guards = new Map<string, Omit<GuardChange, "id">>();
  for (const pair of pairs) {
    const file = pair.after?.file ?? renames.get(pair.before!.file) ?? pair.before!.file;
    if (pair === selected || affected.has(file)) {
      const compared =
        pair === selected
          ? { before, after }
          : inspectPair(pair.before?.describe(), pair.after?.describe(), beforeRoot, afterRoot, project, renames);
      guardChanges(compared.before, compared.after, guards, pair === selected);
    }
  }
  // A problem is the same one when only its line moved: a patch above it must not make it look new.
  const problemKey = (problem: string, root: string) =>
    problem.replaceAll(root, "").replace(/(\.[cm]?[jt]sx?):\d+/g, "$1");
  const baselineProblems = new Map<string, number>();
  for (const problem of previous.problems) {
    const key = problemKey(problem, beforeRoot);
    baselineProblems.set(key, (baselineProblems.get(key) ?? 0) + 1);
  }
  const projectProblems = next?.problems ?? [];
  const pending = [
    texts.diff.unverified,
    ...(!next ? [texts.diff.noProposedTarget] : []),
    ...projectProblems
      .filter((problem) => {
        const key = problemKey(problem, afterRoot);
        const known = baselineProblems.get(key) ?? 0;
        baselineProblems.set(key, Math.max(known - 1, 0));
        return !known;
      })
      .map((problem) => problem.replaceAll(afterRoot, project)),
  ];
  // What the graph that the patch makes links, between the nodes that it pairs with the baseline.
  const links: ObservedLink[] = [...after.nodes].flatMap(([from, node]) =>
    nodeRelations(node).flatMap(({ id, relation }) => {
      const to = after.keys.get(id);
      return to === undefined ? [] : [{ from, relation, to }];
    }),
  );
  return {
    changes,
    judged: judge?.({ nodes: observed, links, ...inspections }) as Judged,
    flows: [...flows.values()],
    conflicts: [...after.conflicts]
      .filter(([key, entry]) => before.conflicts.get(key)?.label !== entry.label)
      .map(([, entry]) => entry),
    guards: [...guards.values()].map((entry, index): GuardChange => ({ ...entry, id: `guard-${index + 1}` })),
    pending,
  };
}
