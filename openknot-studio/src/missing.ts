/** Whether an error says that there is nothing at a path: it is gone, or a folder on the way to it is. */
export const isMissing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
