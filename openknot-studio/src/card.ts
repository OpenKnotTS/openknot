import { z } from "zod";

/** What the `graph` tool returns as structured content and the UI shows. */
export const cardSchema = z.object({
  kind: z.string(),
  name: z.string(),
  file: z.string(),
  line: z.number(),
  /** The absolute file URI of the definition, with its line as the fragment. */
  uri: z.string(),
  description: z.string(),
});

export type Card = z.infer<typeof cardSchema>;

const cardLocation = ({ file, line }: Card) => `${file}:${line}`;

/** The card in one line of text. */
export const cardReference = (card: Card) => `${card.kind} ${card.name} (${cardLocation(card)})`;
