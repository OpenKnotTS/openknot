import type { FrameLocator } from "playwright-core";

/** The search that is in the graph, in the page that Studio is shown in. */
export const searchField = (studio: FrameLocator) => studio.locator("#search-query");

/** What the search lists for the words, as a person does: type them, and read the results, which are the names of the knots. */
export async function searchFor(studio: FrameLocator, words: string) {
  await searchField(studio).fill(words);
  return studio.locator("#search-results .search-item strong");
}

/** Choose a knot by its name, as a person does: type the name in the search, and click the result that has it. */
export async function chooseKnot(studio: FrameLocator, name: string) {
  const names = await searchFor(studio, name);
  await names.filter({ hasText: new RegExp(`^${name}$`) }).click();
}
