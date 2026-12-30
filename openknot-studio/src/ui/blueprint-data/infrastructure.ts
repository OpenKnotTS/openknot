import { inputPortKinds, shownName } from "../../graph.ts";
import type { Graph } from "../../graph.ts";
import { shortPath } from "../../short-path.ts";
import { texts } from "../../texts/index.ts";
import type { Hierarchy } from "./hierarchy.ts";
import { bindingIdentity } from "./identity.ts";
import type { Places } from "./places.ts";
import { identify, kindName } from "./shared.ts";
import type { BlueprintKnot, BlueprintData, Definitions } from "./types.ts";

/**
 * Each port that a plug binds has a binding knot within the plug; the port names the plug that implements it. The
 * binding knots are added to `N`.
 */
export function infrastructureOf(
  N: Record<string, BlueprintKnot>,
  definitions: Definitions,
  { where, identityOf, ambiguous, sourceOf }: Pick<Places, "where" | "identityOf" | "ambiguous" | "sourceOf">,
  { bound }: Pick<Hierarchy, "bound">,
) {
  const infrastructure: BlueprintData["infrastructure"] = {};
  const plugByPort: BlueprintData["plugByPort"] = {};
  const bindingByUnit: BlueprintData["bindingByUnit"] = {};
  for (const { plug, ports } of bound) {
    const plugId = identify(plug.id);
    const units = ports.map((port) => `${plugId}-${identify(port)}`);
    infrastructure[plugId] = {
      side: ports.some((port) => inputPortKinds.has(definitions.get(port)!.kind)) ? "input" : "output",
      title: [shownName(plug), shortPath(where(plug))].filter(Boolean).join(" · "),
      bindings: units,
    };
    ports.forEach((port, i) => {
      const knot = definitions.get(port)!;
      const portId = identify(port);
      N[units[i]!] = {
        name: shownName(knot),
        type: texts.blueprint.binding,
        icon: "plug",
        detail: texts.blueprint.bindingDetail(kindName(knot.kind)),
        summary: texts.blueprint.binds(shownName(plug), shownName(knot)),
        children: [],
        // It opens the source of its plug, and is not the plug: it is the binding of the plug to the port that it binds.
        ...sourceOf(plug),
        identity: bindingIdentity(identityOf(plug)!, identityOf(knot)!),
        // A binding of a plug, or to a port, that cannot be told from another is not told from the other either.
        ...(ambiguous(plug) || ambiguous(knot) ? { ambiguous: true as const } : {}),
      };
      bindingByUnit[units[i]!] = { root: plugId, port: portId };
      if (!plugByPort[portId]) {
        plugByPort[portId] = { root: plugId, unit: units[i]! };
      }
    });
    N[plugId]!.children = [...units, ...N[plugId]!.children];
  }
  return { infrastructure, plugByPort, bindingByUnit };
}

/** What each knot publishes: a knot that depends on a publisher publishes the type of message that the publisher takes. */
export function publicationsOf(graph: Graph, definitions: Definitions, { order }: Pick<Hierarchy, "order">) {
  const publications: BlueprintData["publications"] = {};
  for (const node of graph.definitions) {
    const published = order(node).flatMap(({ id }) => {
      const publisher = definitions.get(id);
      return publisher?.kind === "publisher" && node.kind !== "publisher"
        ? [
            {
              message:
                publisher.sections?.find(({ name }) => name === "message type")?.entries[0]?.value ??
                shownName(publisher),
              publisher: identify(id),
            },
          ]
        : [];
    });
    if (published.length) {
      publications[identify(node.id)] = published;
    }
  }
  return publications;
}
