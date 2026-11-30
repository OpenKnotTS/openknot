import type { Card } from "./card.ts";
import { texts } from "./texts/index.ts";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";

/** The most text Studio hands to a chat in one message, in characters. */
export const messageLimit = 8000;

/**
 * The card, when there is one, as a link to its file and line when the host takes links, and as its name and place in
 * a text when it does not; and the user's note as text.
 */
export const composeMessage = (
  card: Pick<Card, "name" | "uri"> | undefined,
  note: string,
  links: boolean,
): ContentBlock[] => [
  ...(card
    ? [
        links
          ? { type: "resource_link" as const, uri: card.uri, name: card.name }
          : { type: "text" as const, text: texts.message.card(card.name, card.uri) },
      ]
    : []),
  { type: "text", text: note },
];

export const messageLength = (content: ContentBlock[]) =>
  content.reduce((length, block) => (block.type === "text" ? length + block.text.length : length), 0);
