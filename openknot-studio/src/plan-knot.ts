import { contractSchema } from "./contracts.ts";
import { z } from "zod";

/** A link of a knot to another, by the relation and the knot that it goes to. */
const linkSchema = z.strictObject({ rel: z.string().min(1), to: z.string().min(1) });

/**
 * A knot of a plan as it is kept, which the server and the page both read: what was decided of it with what the graph says of the node
 * that it is of. A knot that the plan adds has no identity, and is told by its name; a knot of a node that exists has the node's
 * identity, kind and name.
 */
export const planKnotSchema = z.strictObject({
  /** What happens to it: `rename` when its name is all that changes, and `modify` when anything else of it does, its name too or not. */
  status: z.enum(["new", "modify", "rename", "remove"]),
  kind: z.string().min(1),
  name: z.string().min(1),
  /** The name that the plan gives a node that exists, whose own is `name`: links go to its identity, and stay as they are. */
  renamed: z.string().min(1).optional(),
  identity: z.string().min(1).optional(),
  links: z.array(linkSchema),
  /** What it takes and gives after the change; what a knot that exists does not say of it is as the code has it. */
  contract: contractSchema.optional(),
  /** What changes in the knot and exactly why, whatever its status. */
  description: z.string(),
});
export type PlanKnot = z.infer<typeof planKnotSchema>;

/**
 * The links that the code had of each node that a plan changes, by its identity, when it was decided. A knot has all the links that its
 * node has after the change, so beside these it is told what the plan decides of them, and what the code got or lost since by itself.
 */
export const codedSchema = z.record(z.string(), z.array(linkSchema));
export type Coded = z.infer<typeof codedSchema>;
