import type { IncomingMessage } from "node:http";

/** The request's path without its query. */
export function pathname({ url = "" }: IncomingMessage): string {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
}
