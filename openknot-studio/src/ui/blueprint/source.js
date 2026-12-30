import { shortPath } from "../../short-path.ts";
import { texts } from "../../texts/index.ts";
import { reframe } from "./scene/index.js";
import { S } from "./state.js";

const sourceToggle = document.getElementById("source-toggle");

export const sourcePanel = document.getElementById("source-preview");

const sourceCode = document.getElementById("source-code");

export const sourceCodeView = sourceCode;

/** The number of the line that a row of the preview is. */
const lineOf = (row) => Number(row.dataset.line);

// The lines of the declaration that the user has selected in the preview, and what they say; nothing when the selection
// is not in the lines of the declaration.
export function selectedCode() {
  const selection = getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) {
    return null;
  }
  const range = selection.getRangeAt(0);
  if (!sourceCode.contains(range.commonAncestorContainer)) {
    return null;
  }
  const rowOf = (node) => (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement)?.closest(".source-line");
  const first = rowOf(range.startContainer);
  let last = rowOf(range.endContainer);
  // A selection that ends at the start of a line does not take that line.
  if (last && last !== first) {
    const taken = document.createRange();
    taken.selectNodeContents(last);
    taken.setEnd(range.endContainer, range.endOffset);
    if (taken.toString() === "") {
      last = last.previousElementSibling;
    }
  }
  if (!first?.dataset.line || !last?.dataset.line) {
    return null;
  }
  return {
    kind: "code",
    // The knot whose declaration the preview shows, which is what the code is of.
    id: sourceCode.dataset.knot,
    path: sourceCode.dataset.path,
    // The link to the first of the lines, as the link to a knot is to its first.
    uri: `${sourceCode.dataset.uri.split("#")[0]}#L${first.dataset.line}`,
    line: lineOf(first),
    endLine: lineOf(last),
    text: selection.toString(),
  };
}

const sourceFilename = document.getElementById("source-filename");

/** The declaration of the knot that is open, as the preview shows it: nothing when no knot is, or it has none. */
export function sourcePreviewPayload() {
  const { id } = S.current;
  const file = S.N[id]?.source;
  return file ? { file, knot: id, cacheKey: `${id}|${file.text}` } : null;
}

/** A line of code in its element, with the words of the language, its strings and its comments told apart. */
export function paintSyntax(body, line) {
  const tokens =
    /(\/\/[^\n]*|--[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:import|from|export|const|let|function|async|await|return|type|if|else|throw|new|try|catch|finally|as|string|boolean|number|readonly|for|of|undefined|class|extends|constructor|unknown|instanceof|typeof|CREATE|UNIQUE|INDEX|ON)\b)/g;
  let start = 0;
  for (const m of line.matchAll(tokens)) {
    if (m.index > start) {
      body.append(document.createTextNode(line.slice(start, m.index)));
    }
    const t = document.createElement("span");
    t.className = /^(\/\/|--)/.test(m[0]) ? "source-comment" : /^["'`]/.test(m[0]) ? "source-string" : "source-keyword";
    t.textContent = m[0];
    body.append(t);
    start = m.index + m[0].length;
  }
  if (start < line.length) {
    body.append(document.createTextNode(line.slice(start)));
  }
  if (!line) {
    body.append(document.createTextNode(" "));
  }
}

/** The lines of a text, without the end of its last line. */
export const fileLines = (text) => text.replace(/\n$/, "").split("\n");

function paintSource(file, knot) {
  sourceCode.replaceChildren();
  sourceCode.style.counterReset = "source-line " + (file.line - 1);
  sourceCode.dataset.knot = knot;
  sourceCode.dataset.path = file.path;
  sourceCode.dataset.uri = file.uri;
  const frag = document.createDocumentFragment();
  for (const [index, line] of fileLines(file.text).entries()) {
    const row = document.createElement("span");
    row.className = "source-line";
    row.dataset.line = String(file.line + index);
    const body = document.createElement("span");
    body.className = "source-line-text";
    paintSyntax(body, line);
    row.append(body);
    frag.append(row);
  }
  sourceCode.append(frag);
}

export function syncSourcePreview() {
  const payload = sourcePreviewPayload(),
    show = !!payload && S.sourceVisible;
  sourceToggle.setAttribute("aria-expanded", String(show));
  document.getElementById("source-toggle-text").textContent = S.sourceVisible
    ? texts.engine.hideCode
    : texts.engine.showCode;
  sourcePanel.hidden = !show;
  sourceToggle.style.visibility = payload ? "visible" : "hidden";
  if (!show) {
    sourceFilename.textContent = "";
    sourceFilename.removeAttribute("title");
    sourceCode.replaceChildren();
    S.sourceRenderKey = null;
    return;
  }
  const { file, knot, cacheKey } = payload;
  sourceFilename.textContent = `${shortPath(file.path)}:${file.line}`;
  sourceFilename.title = S.host.canOpen() ? file.uri || file.path : file.path;
  S.sourceOpenUri = S.host.canOpen() ? file.uri : null;
  if (cacheKey === S.sourceRenderKey) {
    return;
  }
  S.sourceRenderKey = cacheKey;
  const pre = document.getElementById("source-pre");
  pre.scrollTop = 0;
  pre.scrollLeft = 0;
  paintSource(file, knot);
}

export function mountSource() {
  document.getElementById("source-pre").setAttribute("aria-label", texts.engine.sourceKnotLabel);
  sourceToggle.addEventListener("click", () => {
    S.sourceVisible = !S.sourceVisible;
    reframe({ preserveCamera: true });
  });
  sourceFilename.addEventListener("click", () => {
    if (S.sourceOpenUri) {
      S.host.openLink(S.sourceOpenUri);
    }
  });
}
