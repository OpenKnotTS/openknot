import { shortPath } from "../../short-path.ts";
import { texts } from "../../texts/index.ts";
import { reframe } from "./scene/index.js";
import { S } from "./state.js";

const sourceToggle = document.getElementById("source-toggle");

export const sourcePanel = document.getElementById("source-preview");

const sourceCode = document.getElementById("source-code");

export const sourceCodeView = sourceCode;

/** What scrolls the code, and has the focus for it. */
export const sourcePre = document.getElementById("source-pre");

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
    path: sourcePreviewPayload().file.path,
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
  return file ? { file, cacheKey: `${id}|${file.line}|${file.text}` } : null;
}

/** A line of code in its element, with the words of the language, its strings and its comments told apart. */
function paintSyntax(body, line) {
  const tokens =
    /(\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:import|from|export|const|let|function|async|await|return|type|if|else|throw|new|try|catch|finally|as|string|boolean|number|readonly|for|of|undefined|class|extends|constructor|unknown|instanceof|typeof)\b)/g;
  let start = 0;
  for (const m of line.matchAll(tokens)) {
    if (m.index > start) {
      body.append(document.createTextNode(line.slice(start, m.index)));
    }
    const t = document.createElement("span");
    t.className = m[0].startsWith("//") ? "source-comment" : /^["'`]/.test(m[0]) ? "source-string" : "source-keyword";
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
export const linesOf = (text) => text.replace(/\r?\n$/, "").split(/\r?\n/);

/** A row of code: a line of it, painted, with its number in the file, if it has one, and the classes of what else it is. */
export function codeRow(line, number, ...marks) {
  const row = document.createElement("span");
  row.className = ["source-line", ...marks].join(" ");
  if (number !== undefined) {
    row.dataset.line = String(number);
  }
  const body = document.createElement("span");
  body.className = "source-line-text";
  paintSyntax(body, line);
  row.append(body);
  return row;
}

/** The code that a link showed is of its knot alone: with another knot open, or none, the code is as the user had it. */
export function settleSource() {
  if (S.sourceFor !== null && S.N[S.current.id]?.identity !== S.sourceFor) {
    S.sourceFor = null;
    S.sourceVisible = false;
  }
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
  const { file, cacheKey } = payload;
  sourceFilename.textContent = `${shortPath(file.path)}:${file.line}`;
  sourceFilename.title = (S.host.opensLinks() && file.uri) || file.path;
  if (cacheKey === S.sourceRenderKey) {
    return;
  }
  S.sourceRenderKey = cacheKey;
  sourcePre.scrollTop = 0;
  sourcePre.scrollLeft = 0;
  sourceCode.replaceChildren(...linesOf(file.text).map((line, at) => codeRow(line, file.line + at)));
}

export function mountSource() {
  sourcePre.setAttribute("aria-label", texts.engine.sourceKnotLabel);
  sourceToggle.addEventListener("click", () => {
    S.sourceVisible = !S.sourceVisible;
    // The choice is the user's from here on.
    S.sourceFor = null;
    reframe({ preserveCamera: true });
  });
  sourceFilename.addEventListener("click", () => {
    const uri = sourcePreviewPayload()?.file.uri;
    if (uri) {
      S.host.openLink(uri);
    }
  });
}
