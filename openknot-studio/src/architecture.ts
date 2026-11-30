import type { ChangedPath, Observed, ObservedNode } from "./blueprint-diff.ts";
import { changedCharacters, patchRuns, uncoveredLines } from "./code-coverage.ts";
import type { Side } from "./code-coverage.ts";
import { nodeIdentity, nodeName, nodeRelations } from "./graph.ts";
import type { Graph, GraphNode } from "./graph.ts";
import { texts } from "./texts/index.ts";
import { z } from "zod";

const referenceSchema = z.object({
  identity: z.string().optional(),
  kind: z.string().optional(),
  name: z.string().optional(),
});

/** What a card is asked for: the node that it adds, or the existing node that it modifies or removes, and its links. */
export const cardInputSchema = z.object({
  action: z.enum(["add", "modify", "remove"]),
  kind: z.string(),
  name: z.string(),
  description: z.string(),
  target: referenceSchema.optional(),
  links: z.array(z.object({ to: z.union([z.string(), referenceSchema]), relation: z.string() })).optional(),
});
export type CardInput = z.infer<typeof cardInputSchema>;

const nodeReference = z.object({ kind: z.string(), name: z.string(), identity: z.string() });
/** A card as it was resolved in the graph: the existing node that it targets, and what each link ends at. */
const architectureCardSchema = z.object({
  action: z.enum(["add", "modify", "remove"]),
  kind: z.string(),
  name: z.string(),
  description: z.string(),
  target: nodeReference.optional(),
  links: z.array(z.object({ relation: z.string(), to: z.union([z.object({ card: z.string() }), nodeReference]) })),
});
export type ArchitectureCard = z.infer<typeof architectureCardSchema>;

export const architectureSchema = z.object({
  id: z.string(),
  status: z.enum(["proposed", "approved"]),
  cards: z.array(architectureCardSchema),
});
export type Architecture = z.infer<typeof architectureSchema>;

/** How the real graph diff agrees with the approved cards. */
export const conformanceSchema = z.object({
  cards: z.array(
    z.object({
      action: z.enum(["add", "modify", "remove"]),
      kind: z.string(),
      name: z.string(),
      status: z.enum(["realised", "missing"]),
      missing: z.array(z.string()),
    }),
  ),
  missing: z.array(z.string()),
  unexpected: z.array(z.string()),
});
export type Conformance = z.infer<typeof conformanceSchema>;

export type FieldError = { field: string; message: string };

const codeName = /^[A-Za-z_$][\w$]*$/;

/** The cards as they are asked for: what resolving them in a graph gives back the cards that they were resolved to. */
export const cardInputs = (cards: ArchitectureCard[]): CardInput[] =>
  cards.map(({ action, kind, name, description, target, links }) => ({
    action,
    kind,
    name,
    description,
    ...(target ? { target: { identity: target.identity } } : {}),
    links: links.map(({ relation, to }) => ({ relation, to: "card" in to ? to.card : { identity: to.identity } })),
  }));

/**
 * Check cards against the graph that they are proposed for. The kinds are those that the Blueprint knows and those that
 * the graph holds. A link is between kinds that the graph links by that relation, since the graph that a patch makes
 * is the only evidence of a link. Each mistake is told with the field it is in.
 */
export function resolveCards(
  graph: Graph,
  cards: CardInput[],
  /** Whether code that no card is of refers to a name: a node that is added with it would take what that code means. */
  referenced: (name: string) => boolean,
): { cards: ArchitectureCard[] } | { errors: FieldError[] } {
  const nodes = [...(graph.app ? [graph.app] : []), ...graph.definitions];
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const kinds = new Set([...Object.keys(texts.blueprint.kinds), ...nodes.map(({ kind }) => kind)]);
  const edges = nodes.flatMap((node) =>
    nodeRelations(node).flatMap(({ id, relation }) => {
      const to = byId.get(id);
      return to ? [{ from: node.kind, relation, to: to.kind }] : [];
    }),
  );
  const relations = new Set(edges.map(({ relation }) => relation));
  const linked = new Set(edges.map((edge) => JSON.stringify([edge.from, edge.relation, edge.to])));
  const errors: FieldError[] = [];
  const fail = (field: string, message: string) => errors.push({ field, message });

  const find = (ref: z.infer<typeof referenceSchema>) =>
    ref.identity !== undefined
      ? nodes.filter((node) => nodeIdentity(node, graph.root) === ref.identity)
      : ref.kind !== undefined && ref.name !== undefined
        ? nodes.filter((node) => node.kind === ref.kind && nodeName(node) === ref.name)
        : undefined;
  const lookup = (field: string, ref: z.infer<typeof referenceSchema>): GraphNode | undefined => {
    const found = find(ref);
    if (!found) {
      fail(field, texts.architecture.needsReference);
    } else if (!found.length) {
      fail(field, texts.architecture.unknownNode);
    } else if (found.length > 1) {
      fail(field, texts.architecture.ambiguousNode(found.length));
    } else if (
      (ref.kind !== undefined && ref.kind !== found[0]!.kind) ||
      (ref.name !== undefined && ref.name !== nodeName(found[0]!))
    ) {
      fail(field, texts.architecture.referenceDiffers);
    } else if (nodeIdentity(found[0]!, graph.root) === undefined) {
      fail(field, texts.architecture.noIdentity);
    } else {
      return found[0];
    }
    return undefined;
  };
  const named = (node: GraphNode) => ({
    kind: node.kind,
    name: nodeName(node),
    identity: nodeIdentity(node, graph.root)!,
  });
  const removed = new Set(
    cards.flatMap((card) =>
      card.action === "remove" && card.target ? (find(card.target) ?? []).map((node) => node.id) : [],
    ),
  );

  const first = new Map<string, number>();
  cards.forEach(({ name }, at) => {
    if (!first.has(name)) {
      first.set(name, at);
    }
  });
  const targeted = new Set<string>();
  const resolved = cards.map((card, at): ArchitectureCard => {
    const field = `cards[${at}]`;
    if (!kinds.has(card.kind)) {
      fail(`${field}.kind`, texts.architecture.unknownKind(card.kind, [...kinds]));
    }
    if (!codeName.test(card.name)) {
      fail(`${field}.name`, texts.architecture.badName);
    } else if (first.get(card.name) !== at) {
      fail(`${field}.name`, texts.architecture.duplicate(card.name));
    }
    let target: ArchitectureCard["target"];
    if (card.action === "add") {
      if (card.target) {
        fail(`${field}.target`, texts.architecture.noTargetToAdd);
      }
      if (card.kind === "app") {
        fail(`${field}.kind`, texts.architecture.noAppToAdd);
      }
      if (nodes.some((node) => node.kind === card.kind && nodeName(node) === card.name)) {
        fail(`${field}.name`, texts.architecture.exists(card.kind, card.name));
      } else if (referenced(card.name)) {
        fail(`${field}.name`, texts.architecture.referenced(card.name));
      }
    } else if (!card.target) {
      fail(`${field}.target`, texts.architecture.needsTarget(card.action));
    } else {
      const node = lookup(`${field}.target`, card.target);
      if (node) {
        target = named(node);
        if (targeted.has(target.identity)) {
          fail(`${field}.target`, texts.architecture.targetedTwice);
        }
        targeted.add(target.identity);
        if (node.kind !== card.kind) {
          fail(`${field}.kind`, texts.architecture.kindDiffers(node.kind));
        }
        if (nodeName(node) !== card.name) {
          fail(`${field}.name`, texts.architecture.nameDiffers(nodeName(node)));
        }
      }
    }
    if (card.action === "remove" && card.links?.length) {
      fail(`${field}.links`, texts.architecture.noLinksToRemove);
    }
    const links = card.action === "remove" ? [] : (card.links ?? []);
    return {
      action: card.action,
      kind: card.kind,
      name: card.name,
      description: card.description,
      ...(target ? { target } : {}),
      links: links.flatMap((link, index): ArchitectureCard["links"] => {
        const where = `${field}.links[${index}]`;
        if (!relations.has(link.relation)) {
          fail(`${where}.relation`, texts.architecture.unknownRelation(link.relation, [...relations]));
          return [];
        }
        const between = (to: string) => {
          if (!linked.has(JSON.stringify([card.kind, link.relation, to]))) {
            fail(`${where}.relation`, texts.architecture.notBetween(link.relation, card.kind, to));
          }
        };
        if (typeof link.to === "string") {
          const other = first.get(link.to);
          if (other === undefined || link.to === card.name) {
            fail(`${where}.to`, texts.architecture.unknownCard(link.to));
          } else if (cards[other]!.action === "remove") {
            fail(`${where}.to`, texts.architecture.removedCard(link.to));
          } else {
            between(cards[other]!.kind);
            return [{ relation: link.relation, to: { card: link.to } }];
          }
          return [];
        }
        const node = lookup(`${where}.to`, link.to);
        if (!node) {
          return [];
        }
        if (removed.has(node.id)) {
          fail(`${where}.to`, texts.architecture.removedNode);
          return [];
        }
        between(node.kind);
        return [{ relation: link.relation, to: named(node) }];
      }),
    };
  });
  return errors.length ? { errors } : { cards: resolved };
}

/**
 * How a patch agrees with approved cards, in the graph that it makes and in the code that it changes.
 *
 * Each card covers exactly one node: an added node of its kind and name (two of them are ambiguous, and none is covered),
 * or the existing node that it targets. A modify card is realised by any graph change of its node or any changed line
 * in its declaration; a remove card by the removal of its node. Each link is a relation of the graph that the patch
 * makes, between the node that realises the card and the node that its end is: the node of another card, or the node
 * that has the identity. Nothing is matched by kind and name alone.
 *
 * A changed line is mapped to the innermost node whose declaration spans it: on the proposed side for an added line,
 * on the baseline for a removed one. It is covered when that node is the node of a card. Every other line is
 * unexpected, unless what it changes is read from the syntax tree of its file, with each name as the compiler binds it
 * (see `uncoveredLines`): in a node that a card links to, a reference to a node of a card and what puts it in its
 * place; at the module level, an import, export or require whose bindings are nodes of cards or are used by their code.
 * A graph change of a node that a card links to, and that is no addition or removal, is covered with its lines.
 */
export function conformance(
  architecture: Architecture,
  observed: Observed,
  patch: string,
  files: ChangedPath[],
): Conformance {
  const patched = patchRuns(patch, files);
  const { bare } = patched;
  const span = (node: ObservedNode, side: Side) => (side === "base" ? node.before : node.after);
  /** The innermost nodes whose declaration has the character at an offset. */
  const owners = (side: Side, path: string, offset: number) => {
    const holding = observed.nodes.filter((node) => {
      const at = span(node, side);
      return at && at.path === path && at.startOffset <= offset && offset < at.endOffset;
    });
    const size = (node: ObservedNode) => span(node, side)!.endOffset - span(node, side)!.startOffset;
    const smallest = Math.min(...holding.map(size));
    return holding.filter((node) => size(node) === smallest);
  };
  const characters = changedCharacters(patched, (side) => observed[side]);
  const touched = new Set(
    characters.flatMap(({ side, path, offset, blank }) =>
      offset === undefined || blank ? [] : owners(side, path, offset).map((node) => node.key),
    ),
  );
  const cards = architecture.cards.map((card) => {
    const missing: string[] = [];
    let node: ObservedNode | undefined;
    if (card.action === "add") {
      const added = observed.nodes.filter(
        (found) => found.status === "added" && found.kind === card.kind && found.name === card.name,
      );
      node = added.length === 1 ? added[0] : undefined;
      missing.push(
        ...(added.length > 1
          ? [texts.architecture.ambiguousNodes(added.length)]
          : node
            ? []
            : [texts.architecture.missingNode]),
      );
    } else {
      const found = observed.nodes.filter((candidate) => candidate.before?.identity === card.target!.identity);
      node = found.length === 1 ? found[0] : undefined;
      if (!node) {
        missing.push(texts.architecture.missingNode);
      } else if (card.action === "remove" && node.status !== "deleted") {
        missing.push(texts.architecture.missingRemoval);
      } else if (card.action === "modify" && node.status === "deleted") {
        missing.push(texts.architecture.removedInstead);
      } else if (card.action === "modify" && node.status === "unchanged" && !touched.has(node.key)) {
        missing.push(texts.architecture.missingChange);
      }
    }
    return { card, node: missing.length ? undefined : node, missing };
  });
  const realising = new Map(cards.flatMap(({ card, node }) => (node ? [[card.name, node] as const] : [])));
  const endKey = (to: ArchitectureCard["links"][number]["to"]) =>
    "card" in to
      ? realising.get(to.card)?.key
      : observed.nodes.find((node) => node.before?.identity === to.identity)?.key;
  const ends = new Set<string>();
  for (const entry of cards) {
    for (const { relation, to } of entry.card.links) {
      const end = endKey(to);
      if (end !== undefined) {
        ends.add(end);
      }
      const from = entry.node?.key;
      if (
        from !== undefined &&
        !(
          end !== undefined &&
          observed.links.some((link) => link.from === from && link.relation === relation && link.to === end)
        )
      ) {
        entry.missing.push(texts.architecture.missingLink(relation, "card" in to ? to.card : to.name));
      }
    }
  }
  const covered = new Set([...realising.values()].map(({ key }) => key));
  const wired = new Set([...ends].filter((key) => !covered.has(key)));
  const uncovered = uncoveredLines(characters, {
    holders: (side, path, offset) =>
      owners(side, path, offset).map((node) => ({
        key: node.key,
        span: span(node, side)!,
        standing: covered.has(node.key)
          ? ("card" as const)
          : wired.has(node.key)
            ? ("wired" as const)
            : ("other" as const),
      })),
    cards: (side) => [...realising.values()].flatMap((node) => span(node, side) ?? []),
    inspection: (side) => observed[side],
  });
  const unexpected = observed.nodes
    .filter(
      (node) =>
        node.status !== "unchanged" && !covered.has(node.key) && !(node.status === "modified" && wired.has(node.key)),
    )
    .map((node) => texts.architecture.unexpected(node.status, node.kind, node.name, (node.after ?? node.before)?.path));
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
  unexpected.push(
    ...changed.map(({ path, side, from, to }) => texts.architecture.unexpectedLines(path, from, to, side === "base")),
    ...bare.map(texts.architecture.unexpectedFile),
  );
  return {
    cards: cards.map(({ card, missing }) => ({
      action: card.action,
      kind: card.kind,
      name: card.name,
      status: missing.length ? ("missing" as const) : ("realised" as const),
      missing,
    })),
    missing: cards.flatMap(({ card, missing }) =>
      missing.map((part) => texts.architecture.missing(card.action, card.kind, card.name, part)),
    ),
    unexpected,
  };
}
