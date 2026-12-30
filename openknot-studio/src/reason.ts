/** Why something ended, as Studio tells it: the text of the error, which no program's error output is part of. */
export const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
