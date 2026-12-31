import { texts } from "../texts/index.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** Why a tool of the server did not do what it was asked, as its answer says it. */
export const toolError = ({ content }: CallToolResult) =>
  new Error(content.find((block) => block.type === "text")?.text ?? texts.problems.noReason);
