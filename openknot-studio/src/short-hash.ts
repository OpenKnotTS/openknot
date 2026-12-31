import { createHash } from "node:crypto";

/** A short hash of a text, which names the file or the folder that is of it: of the path of a workspace, or of what is kept of one. */
export const shortHash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
