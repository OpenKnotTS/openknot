import { z } from "zod";

/** What the `studio_graph` tool says of the target that it answers with, and the page shows. */
export const knotSchema = z.object({
  kind: z.string(),
  name: z.string(),
  file: z.string(),
  line: z.number(),
  /** The absolute file URI of the definition, with its line as the fragment. */
  uri: z.string(),
  description: z.string(),
});

export type Knot = z.infer<typeof knotSchema>;

const knotLocation = ({ file, line }: Knot) => `${file}:${line}`;

/** The knot in one line of text. */
export const knotReference = (knot: Knot) => `${knot.kind} ${knot.name} (${knotLocation(knot)})`;
