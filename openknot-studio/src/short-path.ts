/** A path as it is shown: every directory but the last is its first character, then the last directory and the file. */
export const shortPath = (path: string): string => {
  const parts = path.split("/");
  return parts.length <= 2
    ? path
    : [...parts.slice(0, -2).map((part) => part.slice(0, 1) || part), ...parts.slice(-2)].join("/");
};

/**
 * A text that holds a path, as it is shown and as it is whole: it is built twice from the same parts, once with the short path
 * and once with the whole one, which is its title.
 */
export const pathText = (build: (shown: (path: string) => string) => string) => ({
  text: build(shortPath),
  title: build((path) => path),
});
export type PathText = ReturnType<typeof pathText>;
