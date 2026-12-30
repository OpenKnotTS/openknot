import { micromark } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";

export const markdown = (text: string) => micromark(text, { extensions: [gfm()], htmlExtensions: [gfmHtml()] });

/** Links in the sandbox are opened by the host, never by the iframe. */
export function markdownLinks(container: HTMLElement, open: (uri: string) => void) {
  container.addEventListener("click", (event) => {
    const link = (event.target as Element).closest("a");
    if (!link || !container.contains(link)) {
      return;
    }
    event.preventDefault();
    const href = link.getAttribute("href");
    if (href) {
      open(href);
    }
  });
}
