import type { ChangedPath, Observed, ObservedLink, ObservedNode, Span } from "./blueprint-diff.ts";
import {
  changedCharacters,
  collectReferences,
  patchRuns,
  projectDeclarations,
  uncoveredLines,
} from "./code-coverage.ts";
import type { indexReferences, InternalDeclaration, Side } from "./code-coverage.ts";
import { contractDifferences, partInBody, signalDifferences, signalRelations } from "./contracts.ts";
import type { Contract, Signals } from "./contracts.ts";
import { graphNodes, nodeName } from "./graph.ts";
import type { Graph, GraphNode } from "./graph.ts";
import { knownAs, parseIdentity } from "./identity.ts";
import { knotKinds, relationRule, relationRules, saidInBody } from "./relations.ts";
import { isTestFile } from "./test-files.ts";
import { texts } from "./texts/index.ts";
import { isDeepStrictEqual } from "node:util";

/** A change of a node: what is asked for, and what it is once it is resolved in the graph. */
type KnotBase = {
  action: "add" | "modify" | "remove";
  kind: string;
  name: string;
  /** The name that the node that it modifies gets, when the plan gives it another. */
  renamed?: string | undefined;
  /** What changes in the knot and exactly why. */
  description: string;
  /** What it takes and gives after the change; what a knot that exists does not say of it is as it was. */
  contract?: Contract | undefined;
  /** Its events and errors after the change, which are types and no links that the comparison of the graphs has. */
  signals?: Signals | undefined;
};
/** What a knot is asked for: the node that it adds, or the existing node that it modifies or removes, and its links. */
export type KnotInput = KnotBase & {
  target?: { identity: string } | undefined;
  /** What each link ends at: a knot by the name that it has after the change, or a node of the graph by its identity. */
  links: { relation: string; to: { knot: string } | { identity: string } }[];
};

type NodeReference = { kind: string; name: string; identity: string };
/** A knot as it was resolved in the graph: the existing node that it targets, and what each link ends at. It is asked for again as it is. */
export type ArchitectureKnot = KnotBase & {
  target?: NodeReference | undefined;
  links: { relation: string; to: { knot: string } | NodeReference }[];
};

/** Whether a knot names a node in the graph that the plan makes. */
export const hasResultingNode = ({ action, kind }: Pick<ArchitectureKnot, "action" | "kind">) =>
  kind !== "declaration" && action !== "remove";

/** What the node of a knot is called in the graph that the plan makes. */
export const resultingName = ({ name, renamed }: Pick<ArchitectureKnot, "name" | "renamed">) => renamed ?? name;

export type Architecture = { knots: ArchitectureKnot[] };

/** How the real graph diff agrees with the approved knots. */
export type Conformance = {
  knots: {
    action: KnotBase["action"];
    kind: string;
    name: string;
    /** The node that the knot is of, when it is of one that exists: a knot that adds one is told by its name. */
    identity?: string;
    status: "realised" | "missing";
    missing: string[];
  }[];
  missing: string[];
  /** The changes that no knot makes, each with the node that changes, and the path and the line that it is declared at. */
  unexpected: { text: string; identity?: string; path?: string; line?: number }[];
  /**
   * The code that changes and is of no knot, by file, with its lines, or none when what changes is no line: what uses a node that
   * is renamed, and helpers. It changes nothing in the graph, so the user judges it: `texts.architecture.outside` says it whole.
   * `line` is the first of its lines that the file has now.
   */
  outside: { path: string; lines: string[]; line?: number }[];
  /** The files of the tests that the change has, which no knot is asked for: the user reviews them as they are. */
  tests: string[];
};

/** What a knot lacks, each part in words, with the file of its node when it is of one that exists: another file may have one of its name. */
export const lacks = ({ action, kind, name, identity, missing }: Conformance["knots"][number]) => {
  const file = identity === undefined ? undefined : parseIdentity(identity)?.file;
  return missing.map((part) => texts.architecture.missing(action, kind, name, part, file));
};

/** A mistake of a knot, by its place among those that were asked for: told in words, or a clash with an internal declaration, which the caller words. */
export type KnotError = { knot: number } & ({ message: string } | { declaration: InternalDeclaration });

const codeName = /^[A-Za-z_$][\w$]*$/;

/** The name that each node that the knots rename gets, by the identity that it has. */
export const newNames = (knots: readonly ArchitectureKnot[]) =>
  new Map(
    knots.flatMap(({ target, renamed }) => (target && renamed !== undefined ? [[target.identity, renamed]] : [])),
  );

/**
 * Check knots against the graph that they are proposed for. A link is between kinds that OpenKnot links by that relation
 * (`relationRules`), whether or not the graph has such a link yet. Each mistake is told with the knot that it is of.
 */
export function resolveKnots(
  graph: Graph,
  knots: readonly KnotInput[],
  references: ReturnType<typeof indexReferences>,
  /** What a node is: the identity that knots name it by, which a graph with nodes of its own kinds says for itself. */
  identityOf: (node: GraphNode) => string | undefined,
): { knots: ArchitectureKnot[] } | { errors: KnotError[] } {
  const nodes = graphNodes(graph);
  // Nodes that share an identity are one declaration, which the graph holds a node for each use of: the first of them, in the order
  // of the graph, stands for the subject, and a knot of it is a knot of the declaration.
  const byIdentity = Map.groupBy(nodes, identityOf);
  const relations = new Set(relationRules.map(({ relation }) => relation));
  const errors: KnotError[] = [];
  const reference = (identity: string, node: GraphNode) => ({ kind: node.kind, name: nodeName(node), identity });
  const removed = new Set(
    knots.flatMap(({ action, target }) => (action === "remove" && target ? [target.identity] : [])),
  );
  /** The nodes whose names are free in the graph that the plan makes: those that go, and those that get another name. */
  const vacated = new Set([
    ...removed,
    ...knots.flatMap(({ renamed, target }) => (renamed !== undefined && target ? [target.identity] : [])),
  ]);
  const called = Map.groupBy(nodes, nodeName);
  const leaves = (node: GraphNode) => vacated.has(identityOf(node) ?? "");
  const taken = (kind: string, name: string) => !!called.get(name)?.some((node) => node.kind === kind && !leaves(node));

  const byName = Map.groupBy(
    [...knots.keys()].filter((at) => hasResultingNode(knots[at]!)),
    (at) => resultingName(knots[at]!),
  );
  const targeted = new Set<string>();
  const nameChecks: { knot: number; name: string }[] = [];
  const resolved = knots.map((knot, at): ArchitectureKnot => {
    const fail = (message: string) => errors.push({ knot: at, message });
    const { target: asked, links, ...own } = knot;
    if (knot.kind === "declaration") {
      const declaration = asked && references.byIdentity.get(asked.identity);
      if (knot.action !== "modify" || !knot.description.trim() || links.length) {
        fail(texts.architecture.declarationKnot);
      } else if (!declaration) {
        fail(texts.architecture.unknownDeclaration);
      } else if (declaration.name !== knot.name) {
        fail(texts.architecture.nameDiffers(declaration.name));
      } else if (targeted.has(asked.identity)) {
        fail(texts.architecture.targetedTwice);
      } else {
        targeted.add(asked.identity);
        return { ...own, target: { kind: knot.kind, name: knot.name, identity: asked.identity }, links: [] };
      }
      return { ...own, links: [] };
    }
    const before = errors.length;
    if (!knotKinds.has(knot.kind)) {
      fail(texts.architecture.unknownKind(knot.kind, [...knotKinds]));
    }
    let target: ArchitectureKnot["target"];
    if (knot.action === "add") {
      const matches = byName.get(knot.name)!;
      if (knot.kind !== "event" && !codeName.test(knot.name)) {
        fail(texts.architecture.badName);
      } else if (matches[0] !== at || matches.some((index) => knots[index]!.action !== "add")) {
        fail(texts.architecture.duplicate(knot.name));
      }
      if (asked) {
        fail(texts.architecture.noTargetToAdd);
      }
      if (knot.kind === "app") {
        fail(texts.architecture.noAppToAdd);
      }
      if (taken(knot.kind, knot.name)) {
        fail(texts.architecture.exists(knot.kind, knot.name));
      } else if (knot.kind !== "event" && before === errors.length && !called.get(knot.name)?.some(leaves)) {
        // What refers to the name of a node that leaves it is changed with that node.
        nameChecks.push({ knot: at, name: knot.name });
      }
    } else {
      const node = asked && byIdentity.get(asked.identity)?.[0];
      if (!asked) {
        fail(texts.architecture.needsTarget(knot.action));
      } else if (!node) {
        fail(texts.architecture.unknownNode);
      } else {
        target = reference(asked.identity, node);
        if (targeted.has(target.identity)) {
          fail(texts.architecture.targetedTwice);
        }
        targeted.add(target.identity);
        if (target.kind !== knot.kind) {
          fail(texts.architecture.kindDiffers(target.kind));
        }
        if (target.name !== knot.name) {
          fail(texts.architecture.nameDiffers(target.name));
        }
        const { renamed } = knot;
        if (renamed !== undefined) {
          // Its links are by its identity, so a node of another kind may have the name, as may one that shares the name that it had.
          const twins = (byName.get(renamed) ?? []).filter(
            (index) => index === at || (knots[index]!.kind === knot.kind && knots[index]!.name !== knot.name),
          );
          if (knot.action !== "modify" || !codeName.test(renamed)) {
            fail(texts.architecture.badName);
          } else if (twins.length > 1) {
            fail(texts.architecture.duplicate(renamed));
          } else if (taken(knot.kind, renamed)) {
            fail(texts.architecture.exists(knot.kind, renamed));
          }
        }
      }
    }
    if (knot.action === "remove" && links.length) {
      fail(texts.architecture.noLinksToRemove);
    }
    return {
      ...own,
      ...(target ? { target } : {}),
      links: (knot.action === "remove" ? [] : links).flatMap(({ relation, to }): ArchitectureKnot["links"] => {
        if (!relations.has(relation)) {
          fail(texts.architecture.unknownRelation(relation, [...relations]));
          return [];
        }
        const between = (kind: string) => {
          if (!relationRule(knot.kind, relation, kind)) {
            fail(texts.architecture.notBetween(relation, knot.kind, kind));
          }
        };
        if ("knot" in to) {
          const matches = byName.get(to.knot) ?? [];
          const other = matches[0];
          if (matches.length > 1) {
            fail(texts.architecture.ambiguousKnot(to.knot));
          } else if (other === undefined || other === at) {
            fail(texts.architecture.unknownKnot(to.knot));
          } else {
            between(knots[other]!.kind);
            return [{ relation, to }];
          }
          return [];
        }
        const node = byIdentity.get(to.identity)?.[0];
        if (!node || removed.has(to.identity)) {
          fail(node ? texts.architecture.removedNode : texts.architecture.unknownNode);
          return [];
        }
        between(node.kind);
        return [{ relation, to: reference(to.identity, node) }];
      }),
    };
  });
  for (const { knot, name } of nameChecks) {
    for (const declaration of references.byName.get(name) ?? []) {
      if (!targeted.has(declaration.identity)) {
        errors.push({ knot, declaration });
      }
    }
    if (references.reserved.has(name)) {
      errors.push({ knot, message: texts.architecture.referenced(name) });
    }
  }
  return errors.length ? { errors } : { knots: resolved };
}

/** Where the nodes of a knot do not say the contract, the events and the errors that were agreed. */
function saidOtherwise(knot: ArchitectureKnot, group: readonly ObservedNode[], wiring: boolean): string[] {
  const relations = signalRelations.filter((relation) => !(wiring && saidInBody(knot.kind, relation)));
  const found = group.flatMap(({ said }) => {
    if (!said?.after) {
      return [];
    }
    const { before, after } = said;
    const agreed = { ...(knot.action === "modify" ? before?.contract : undefined), ...knot.contract };
    return [
      ...contractDifferences(knot.kind, agreed, after.contract)
        .filter(({ part }) => !(wiring && partInBody(knot.kind, part)))
        .map((difference) => texts.architecture.contractDiffers(difference.part, difference.agreed, difference.found)),
      ...(knot.signals ? signalDifferences(knot.signals, after.signals, relations) : []).map(
        ({ relation, name, missing }) =>
          missing ? texts.architecture.missingLink(relation, name) : texts.architecture.unplannedLink(relation, name),
      ),
    ];
  });
  return [...new Set(found)];
}

/** What a node of the graph is, by its declaration: the same before the patch and after it, whichever side has the node. */
const identityOf = (node: ObservedNode) => (node.before ?? node.after)?.identity;
/** The names that a node that the patch leaves has, in the graph and in the code. */
const namesOf = ({ name, after }: ObservedNode) => knownAs(name, after?.identity);

/**
 * How a patch agrees with approved knots, in the graph that it makes and in the code that it changes.
 *
 * The graph has a node for each use of a declaration, so a knot covers a declaration, which is every node of one identity:
 * the added nodes of its kind and name that are of one identity (those of several identities are ambiguous, and none is
 * covered), or every node that the declaration it targets had. A node holds only its own relations, so a use that the patch
 * adds or removes says nothing of whether the declaration changed: a modify knot is realised when a node that the declaration
 * had is modified, or is unchanged and has a changed line in its declaration or says another contract or event, and is not when all of them were removed, or
 * every one is unchanged and untouched. A remove knot is realised when every node that the declaration had is removed, or is no
 * longer wired by what the target holds and its declaration is unchanged (covering no line of the kept declaration). A use that the patch adds is covered by neither: it is unexpected, unless the links of
 * knots account for it. Each link is a relation of the graph that the patch makes, from a node that realises the knot to a node
 * that its end is: the nodes of the declaration that another knot adds or targets, which a link names by that knot or by its
 * identity, a use that the patch adds among them. The graph pairs the nodes of a declaration across the patch by their order, so which added node a link ends at
 * says no more than the order of the code. The links of a knot are all that its node has after the change, so a link that the node has
 * besides them is told too, whether the patch adds it or leaves it. Each new relation between declarations that realises a knot's link excuses
 * one added use of the target declaration. A use beyond that count is unexpected.
 *
 * An added definition that a factory names, as a tag does, is of the knot that has the name of the constant that the code binds it
 * to. What a package brings with it, and the patch neither writes nor wires (`carried`), is not unexpected. Neither is an added
 * composition of nothing but the ports that the knot of a plug links to: it is how the plug has them.
 *
 * A changed line is mapped to the innermost nodes whose declaration spans it (the uses of one declaration have its span): on
 * the proposed side for an added line, on the baseline for a removed one. It is covered when any of them is the node of a
 * knot. Every other line is
 * outside the knots (`outside`), unless what it changes is read from the syntax tree of its file, with each name as the compiler binds it
 * (see `uncoveredLines`): in a node that a knot links to, a reference to a node of a knot and what puts it in its
 * place; at the module level, an import, export or require whose bindings are nodes of knots or are used by their code.
 * A graph change of a node that a knot links to, and that is no addition or removal, is covered with its lines.
 *
 * A knot takes and gives what its contract says, in the same types, and leads to the events and errors of its signals and to no
 * others. What a knot that modifies a node does not say of its contract is as the baseline has it. Before the bodies are written
 * (`wiring`) nothing is asked of what only a body says.
 *
 * A change of a file of the tests is neither covered nor outside the knots: it is told on its own (`tests`). A file that is moved between
 * the tests and the rest is no file of the tests.
 */
export function conformance(
  architecture: Architecture,
  observed: Observed,
  patch: string,
  files: ChangedPath[],
  /** Whether only the wiring is made: what a body says is not asked for yet. */
  wiring = false,
): Conformance {
  const patched = patchRuns(patch, files);
  const tests = files.filter(({ path, from = path }) => [path, from].every((one) => isTestFile(one.split("/"))));
  const testPaths = new Set(tests.flatMap(({ path, from = path }) => [path, from]));
  const span = (node: ObservedNode, side: Side) => (side === "base" ? node.before : node.after);
  /** The declarations that are a node's: its own, and what the factory call that returns it is bound to. */
  const spans = (node: ObservedNode, side: Side) => {
    const at = span(node, side);
    return at ? [at, ...(at.bound ? [at.bound] : [])] : [];
  };
  const placesIn = (side: Side) =>
    Map.groupBy(
      observed.nodes.flatMap((node) => spans(node, side).map((at) => ({ node, at }))),
      ({ at }) => at.path,
    );
  const byPath = { base: placesIn("base"), preview: placesIn("preview") };
  /** Keep all uses of the innermost declaration, in graph order. */
  const owners = (side: Side, path: string, offset: number) => {
    const holding: { node: ObservedNode; at: Span }[] = [];
    let smallest = Infinity;
    for (const place of byPath[side].get(path) ?? []) {
      const { at } = place;
      if (at.startOffset <= offset && offset < at.endOffset) {
        const size = at.endOffset - at.startOffset;
        if (size < smallest) {
          smallest = size;
          holding.length = 0;
        }
        if (size === smallest) {
          holding.push(place);
        }
      }
    }
    return holding;
  };
  const byKey = new Map(observed.nodes.map((node) => [node.key, node] as const));
  const modifications = new Set(
    architecture.knots.flatMap(({ action, target }) => (action === "modify" && target ? [target.identity] : [])),
  );
  const declarationHolders: Record<Side, Map<string, { key: string; identity: string; span: Span }[]>> = {
    base: new Map(),
    preview: new Map(),
  };
  const baseReferences = modifications.size
    ? collectReferences(observed.base.graph, observed.base.inspect).declarations
    : [];
  const previewReferences = modifications.size
    ? collectReferences(observed.preview.graph, observed.preview.inspect).declarations
    : [];
  const previews = new Map(previewReferences.map((part) => [part.identity, part]));
  const explicit = baseReferences.filter(({ identity }) => modifications.has(identity));
  const characters = changedCharacters(patched, (side) => observed[side]);
  const edited = (side: Side, spans: Span[]) =>
    characters.some(
      ({ side: editedSide, path, offset, blank }) =>
        editedSide === side &&
        !blank &&
        offset !== undefined &&
        spans.some((span) => span.path === path && span.startOffset <= offset && offset < span.endOffset),
    );
  const outsideUse = (side: Side, declaration: InternalDeclaration) => {
    const { graph, inspect } = observed[side];
    return inspect.hasOutsideUse(declaration.spans, graph);
  };
  const exclusiveReaders = (side: Side, declaration: InternalDeclaration) => {
    let source: Span | undefined;
    let approved: string | undefined;
    const readers = new Set<ObservedNode>();
    for (const id of declaration.readers) {
      const key = observed[side].readerKeys.get(id);
      const node = key === undefined ? undefined : byKey.get(key);
      const place = node && span(node, side);
      const identity = node && identityOf(node);
      if (!node || !place || identity === undefined) {
        return undefined;
      }
      // Each instance has its own graph key. All the reads must still come from one source declaration.
      if (
        source &&
        (source.path !== place.path || source.startOffset !== place.startOffset || source.endOffset !== place.endOffset)
      ) {
        return undefined;
      }
      source = place;
      readers.add(node);
      if (modifications.has(identity)) {
        if (approved !== undefined && approved !== identity) {
          return undefined;
        }
        approved = identity;
      }
    }
    return approved === undefined ? undefined : { identity: approved, readers };
  };
  const projected = projectDeclarations(
    patched.pairs,
    (side) => observed[side],
    explicit.flatMap(({ spans }) => spans),
  );
  const addHolder = (side: Side, span: Span, key: string, identity: string) => {
    const holders = declarationHolders[side].get(span.path) ?? [];
    holders.push({ key, identity, span });
    declarationHolders[side].set(span.path, holders);
  };
  for (const base of baseReferences) {
    if (modifications.has(base.identity)) {
      for (const span of base.spans) {
        const after = projected.get(span);
        if (after) {
          addHolder("base", span, base.identity, base.identity);
          addHolder("preview", after, base.identity, base.identity);
        }
      }
      continue;
    }
    const preview = previews.get(base.identity);
    if (!base.typeOnly || !preview?.typeOnly || base.usedOutsideNodes || preview.usedOutsideNodes) {
      continue;
    }
    const before = exclusiveReaders("base", base);
    const after = exclusiveReaders("preview", preview);
    if (
      before &&
      after &&
      before.identity === after.identity &&
      [...before.readers].some((node) => identityOf(node) === before.identity && after.readers.has(node)) &&
      (edited("base", base.spans) || edited("preview", preview.spans)) &&
      !outsideUse("base", base) &&
      !outsideUse("preview", preview)
    ) {
      for (const span of base.spans) {
        for (const { key } of before.readers) {
          addHolder("base", span, key, before.identity);
        }
      }
      for (const span of preview.spans) {
        for (const { key } of after.readers) {
          addHolder("preview", span, key, after.identity);
        }
      }
    }
  }
  const declarationsAt = (side: Side, path: string, offset: number) =>
    (declarationHolders[side].get(path) ?? []).filter(
      ({ span }) => span.startOffset <= offset && offset < span.endOffset,
    );
  const touched = new Set<string>();
  for (const { side, path, offset, blank } of characters) {
    if (offset === undefined || blank) {
      continue;
    }
    const nodes = owners(side, path, offset);
    for (const { key } of nodes.length ? nodes.map(({ node }) => node) : declarationsAt(side, path, offset)) {
      touched.add(key);
    }
  }
  const byIdentity = Map.groupBy(observed.nodes, identityOf);
  const additions = observed.nodes.filter((node) => node.status === "added");
  /** What the patch adds, by its kind and each of the names that `namesOf` gives it: a proposal has as many knots as nodes. */
  const additionsBy = (namesOf: (node: ObservedNode) => Iterable<string>) => {
    const index = new Map<string, ObservedNode[]>();
    for (const node of additions) {
      for (const name of new Set(namesOf(node))) {
        const key = JSON.stringify([node.kind, name]);
        const alike = index.get(key);
        if (alike) {
          alike.push(node);
        } else {
          index.set(key, [node]);
        }
      }
    }
    return ({ kind, name }: ArchitectureKnot) => index.get(JSON.stringify([kind, name]));
  };
  const addedAsNamed = additionsBy(namesOf);
  const addedAsBound = additionsBy((node) => node.aliases ?? []);
  /** The nodes that a knot adds: those that are known by its name, or else those that the code binds to it. */
  const addedAs = (knot: ArchitectureKnot) => addedAsNamed(knot) ?? addedAsBound(knot) ?? [];
  const knots = architecture.knots.map((knot) => {
    const missing: string[] = [];
    /** The nodes that the knot covers: every node of the one declaration that it adds, or that it targets. */
    let group: ObservedNode[] = [];
    if (knot.kind === "declaration") {
      if (!wiring && !touched.has(knot.target!.identity)) {
        missing.push(texts.architecture.missingDeclarationChange);
      }
    } else if (knot.action === "add") {
      const added = addedAs(knot);
      const subjects = new Set(added.map((node) => node.after?.identity ?? node.key));
      group = subjects.size === 1 ? added : [];
      missing.push(
        ...(subjects.size > 1
          ? [texts.architecture.ambiguousNodes(added.length)]
          : group.length
            ? []
            : [texts.architecture.missingNode]),
      );
    } else {
      // The graph has a node for each use of a declaration: the nodes that the declaration had are one subject, which one knot
      // covers whole. A node of a use that the patch adds or removes says nothing of whether the declaration changed: it has only
      // its own relations. A use that the patch adds is not covered by the knot: it is unexpected, unless a link of a knot is
      // what makes it (see `excused`).
      group = (byIdentity.get(knot.target!.identity) ?? []).filter((node) => node.before);
      if (!group.length) {
        missing.push(texts.architecture.missingNode);
      } else if (
        knot.action === "remove" &&
        group.some(
          ({ status, unwired, key }) =>
            status !== "deleted" &&
            !(knot.kind !== "composition" && unwired && status === "unchanged" && !touched.has(key)),
        )
      ) {
        missing.push(texts.architecture.missingRemoval);
      } else if (knot.action === "modify" && group.every(({ status }) => status === "deleted")) {
        missing.push(
          knot.renamed === undefined
            ? texts.architecture.removedInstead
            : texts.architecture.missingRename(knot.renamed),
        );
      } else if (
        !wiring &&
        knot.action === "modify" &&
        !group.some(
          ({ status, key, said }) =>
            status === "modified" ||
            // What it takes or carries may be another by a type that is declared elsewhere, as an event that joins a union.
            (status === "unchanged" && (touched.has(key) || !isDeepStrictEqual(said?.before, said?.after))),
        )
      ) {
        missing.push(texts.architecture.missingChange);
      } else if (knot.renamed !== undefined && !group.some((node) => namesOf(node).includes(knot.renamed!))) {
        missing.push(texts.architecture.missingRename(knot.renamed));
      }
    }
    return { knot, group: missing.length ? [] : group, missing };
  });
  // Every use of one declaration is the same link target. An undeclared node stands only for itself.
  const linkTarget = (node: ObservedNode) => identityOf(node) ?? node;
  const members = new Map(
    knots
      .filter(({ knot }) => hasResultingNode(knot))
      .map(({ knot, group }) => [resultingName(knot), group[0] && linkTarget(group[0])] as const),
  );
  // A use that the patch adds of a declaration that the graph already had is no new declaration, and no knot declares it.
  const declared = new Set(
    observed.nodes.flatMap((node) => (node.before && identityOf(node) ? [identityOf(node)] : [])),
  );
  const added = (node: ObservedNode) =>
    node.status === "added" && identityOf(node) !== undefined && declared.has(identityOf(node));
  const uses = new Set(observed.nodes.filter(added).map(({ key }) => key));
  const ends = new Set<string | ObservedNode>();
  const realisedLinks = new Set<number>();
  const outgoing = Map.groupBy(observed.links.keys(), (index) => observed.links[index]!.from);
  /**
   * Whether the plan would have a link that the code has: one that OpenKnot declares and the comparison sees, to a node that knots can
   * name. The errors of a knot that raises them are its signals, and what only a body says is not asked for while it is wired.
   */
  const isPlannable = (knot: ArchitectureKnot, { relation, to }: ObservedLink) => {
    const end = byKey.get(to)!;
    const rule = relationRule(knot.kind, relation, end.kind);
    return (
      !!rule &&
      !rule.unobserved &&
      identityOf(end) !== undefined &&
      !(relation === "errors" && knot.signals?.raises) &&
      !(wiring && saidInBody(knot.kind, relation))
    );
  };
  for (const entry of knots) {
    // Preserve the graph's order when a declaration has several uses.
    const indices = entry.group.flatMap(({ key }) => outgoing.get(key) ?? []);
    if (entry.group.length > 1) {
      indices.sort((a, b) => a - b);
    }
    const unplanned = new Set(
      hasResultingNode(entry.knot) ? indices.filter((index) => isPlannable(entry.knot, observed.links[index]!)) : [],
    );
    const byEnd = Map.groupBy(indices, (index) => linkTarget(byKey.get(observed.links[index]!.to)!));
    for (const { relation, to } of entry.knot.links) {
      const end = "knot" in to ? members.get(to.knot) : to.identity;
      if (end !== undefined) {
        ends.add(end);
      }
      const candidates = end === undefined ? [] : (byEnd.get(end) ?? []);
      const realising = candidates.filter((index) => observed.links[index]!.relation === relation);
      for (const index of realising) {
        realisedLinks.add(index);
        unplanned.delete(index);
      }
      if (entry.group.length && !realising.length && !(wiring && saidInBody(entry.knot.kind, relation))) {
        entry.missing.push(texts.architecture.missingLink(relation, "knot" in to ? to.knot : to.name));
      }
    }
    entry.missing.push(
      ...new Set(
        [...unplanned].map((index) => {
          const { relation, to } = observed.links[index]!;
          return texts.architecture.unplannedLink(relation, byKey.get(to)!.name);
        }),
      ),
    );
    entry.missing.push(...(entry.knot.action === "remove" ? [] : saidOtherwise(entry.knot, entry.group, wiring)));
  }
  // Match relations by declaration and count their occurrences. Either endpoint's ordinal can change with export order.
  const subject = (key: string) => identityOf(byKey.get(key)!) ?? key;
  const relationKey = ({ from, relation, to }: ObservedLink) => JSON.stringify([subject(from), relation, subject(to)]);
  const baseline = new Map<string, number>();
  for (const link of observed.beforeLinks) {
    const key = relationKey(link);
    baseline.set(key, (baseline.get(key) ?? 0) + 1);
  }
  const addedLinks = new Map<string, string[]>();
  for (const index of realisedLinks) {
    const link = observed.links[index]!;
    const key = relationKey(link);
    const count = baseline.get(key) ?? 0;
    if (count > 0) {
      baseline.set(key, count - 1);
      continue;
    }
    const identity = identityOf(byKey.get(link.to)!);
    if (identity !== undefined) {
      const targets = addedLinks.get(identity) ?? [];
      targets.push(link.to);
      addedLinks.set(identity, targets);
    }
  }
  /**
   * Prefer the added nodes where the new links end. If ordinals paired those nodes with the baseline, count other added
   * nodes of the same declaration instead.
   */
  const excused = new Set<string>();
  for (const [identity, targets] of addedLinks) {
    const aimed = targets.filter((key) => uses.has(key));
    const others = (byIdentity.get(identity) ?? []).map(({ key }) => key).filter((key) => uses.has(key));
    for (const key of [...new Set([...aimed, ...others])].slice(0, targets.length)) {
      excused.add(key);
    }
  }
  // A plug has one port: it implements several by a composition of them, which is how the links of its knot are written.
  const portsOf = knots.flatMap(({ knot, group }) =>
    knot.kind === "plug"
      ? [
          new Set(
            group
              .flatMap(({ key }) => outgoing.get(key) ?? [])
              .filter((index) => realisedLinks.has(index) && observed.links[index]!.relation === "port")
              .map((index) => observed.links[index]!.to),
          ),
        ]
      : [],
  );
  const portCompositions = additions.filter(({ kind, key }) => {
    const members = (outgoing.get(key) ?? []).map((index) => observed.links[index]!.to);
    return (
      kind === "composition" && members.length > 0 && portsOf.some((ports) => members.every((to) => ports.has(to)))
    );
  });
  for (const { key } of portCompositions) {
    excused.add(key);
  }
  const realised = knots.flatMap(({ knot, group }) =>
    knot.action === "remove" ? group.filter(({ status }) => status === "deleted") : group,
  );
  const covered = new Set(realised.map(({ key }) => key));
  // An existing target covers its declaration. Only a new relation can cover a new use of it.
  const wired = new Set(portCompositions.filter(({ key }) => !covered.has(key)).map(({ key }) => key));
  for (const node of observed.nodes) {
    if (!covered.has(node.key) && (uses.has(node.key) ? excused.has(node.key) : ends.has(linkTarget(node)))) {
      wired.add(node.key);
    }
  }
  const realisedIdentities = new Set(
    knots.flatMap(({ knot, missing }) =>
      knot.action === "modify" && knot.target && !missing.length ? [knot.target.identity] : [],
    ),
  );
  const judged = characters.filter(({ path }) => !testPaths.has(path));
  const uncovered = uncoveredLines(judged, {
    holders: (side, path, offset) => {
      const nodes = owners(side, path, offset);
      return nodes.length
        ? nodes.map(({ node, at }) => ({
            key: node.key,
            span: at,
            standing: covered.has(node.key)
              ? ("knot" as const)
              : wired.has(node.key)
                ? ("wired" as const)
                : ("other" as const),
          }))
        : declarationsAt(side, path, offset).map(({ key, identity, span }) => ({
            key,
            span,
            standing: realisedIdentities.has(identity) ? "knot" : "other",
          }));
    },
    knots: (side) => [
      ...realised.flatMap((node) => spans(node, side)),
      ...[...declarationHolders[side].values()].flatMap((holds) =>
        holds.flatMap(({ span, identity }) => (realisedIdentities.has(identity) ? [span] : [])),
      ),
    ],
    inspection: (side) => observed[side],
  });
  const unexpected = observed.nodes
    .filter(
      (node) =>
        node.status !== "unchanged" &&
        !node.carried &&
        !testPaths.has((node.after ?? node.before)?.path ?? "") &&
        !covered.has(node.key) &&
        !((node.status === "modified" || excused.has(node.key)) && wired.has(node.key)),
    )
    .map((node) => {
      const place = node.after ?? node.before;
      return {
        text: texts.architecture.unexpected(node.status, node.kind, node.name, place?.path),
        ...(place?.identity === undefined ? {} : { identity: place.identity }),
        ...(place ? { path: place.path, line: place.start } : {}),
      };
    });
  const changed: { path: string; side: Side; from: number; to: number }[] = [];
  for (const line of uncovered.sort(
    (a, b) => a.path.localeCompare(b.path) || a.side.localeCompare(b.side) || a.line - b.line,
  )) {
    const last = changed.at(-1);
    if (last && last.path === line.path && last.side === line.side && last.to + 1 === line.line) {
      last.to = line.line;
    } else {
      changed.push({ path: line.path, side: line.side, from: line.line, to: line.line });
    }
  }
  const outside = [
    ...[...Map.groupBy(changed, ({ path }) => path)].map(([path, lines]) => {
      const now = lines.find(({ side }) => side === "preview");
      return {
        path,
        lines: lines.map(({ side, from, to }) => texts.architecture.lines(from, to, side === "base")),
        ...(now ? { line: now.from } : {}),
      };
    }),
    ...patched.bare.filter((path) => !testPaths.has(path)).map((path) => ({ path, lines: [] })),
  ];
  const agreement = knots.map(({ knot, missing }) => ({
    action: knot.action,
    kind: knot.kind,
    name: knot.name,
    ...(knot.target ? { identity: knot.target.identity } : {}),
    status: missing.length ? ("missing" as const) : ("realised" as const),
    missing,
  }));
  return {
    knots: agreement,
    missing: agreement.flatMap(lacks),
    unexpected,
    outside,
    tests: tests.map(({ path }) => path),
  };
}
