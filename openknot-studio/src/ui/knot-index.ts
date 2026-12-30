import type { BlueprintData } from "./blueprint-data.ts";

/** The knots that an identity is in the knots of a graph: knots that share a declaration are all the knots of it, and one that is the same as another in the same place is the knot of none. */
export function knotIndex(knots: BlueprintData["N"]) {
  const subjects = new Map<string, string[]>();
  for (const [id, knot] of Object.entries(knots)) {
    if (!knot.ambiguous) {
      const ids = subjects.get(knot.identity);
      if (ids) {
        ids.push(id);
      } else {
        subjects.set(knot.identity, [id]);
      }
    }
  }
  return (identity: string) => subjects.get(identity) ?? [];
}
