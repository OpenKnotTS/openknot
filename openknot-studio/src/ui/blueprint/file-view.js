import { shortPath } from "../../short-path.ts";
import { texts } from "../../texts/index.ts";
import { hud } from "./dom.js";
import { fileLines, paintSyntax, sourceCodeView, sourcePreviewPayload } from "./source.js";
import { S } from "./state.js";
import { measureViewTop } from "./view-margin.js";

// The whole file that a snippet of code is of: a snippet that is clicked opens it over the Blueprint, with the lines of the
// snippet marked and in view, and with the button that opens the file in the host. Escape and its close button end it where
// the user was.
const view = document.getElementById("file-view"),
  nameLabel = document.getElementById("file-view-name"),
  pathLabel = document.getElementById("file-view-path"),
  linesLabel = document.getElementById("file-view-lines"),
  openButton = document.getElementById("file-view-open"),
  closeButton = document.getElementById("file-view-close"),
  pre = document.getElementById("file-view-pre"),
  code = document.getElementById("file-view-code"),
  sourcePre = document.getElementById("source-pre");

/** What the view that is open is of, and what had the focus before it. */
let current = null;
/**
 * The number of the request that is the last: a file that is asked for gets the next, and a view that is closed, by the user or
 * because the graph is another, takes one too. The answer to a request that is not the last is of a view that is not wanted any
 * more, and is dropped.
 */
let reading = 0;

export const fileViewOpen = () => !view.hidden;

/** The `file:` URL that the server gives for the file, to the line that the host is asked to open it at. */
const hostUrl = (uri, line) => `${uri.split("#")[0]}#L${line}`;

/** The view is below the HUD, which keeps its status line, wherever the HUD ends: it is measured as the knots are framed. */
function place() {
  measureViewTop();
  view.style.setProperty("--file-view-top", `${S.viewTop}px`);
}

/** What in the view can have the focus, in the order that Tab goes through it. */
const focusable = () => [openButton, closeButton, pre].filter((element) => !element.disabled);

/** Tab goes round inside the view that is open, as it does in a modal dialog. */
function keepFocusIn(e) {
  const inside = focusable();
  const first = inside[0];
  const last = inside.at(-1);
  if (!view.contains(e.target)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus({ preventScroll: true });
  } else if (e.shiftKey && e.target === first) {
    e.preventDefault();
    last.focus({ preventScroll: true });
  } else if (!e.shiftKey && e.target === last) {
    e.preventDefault();
    first.focus({ preventScroll: true });
  }
}

function paintFile(text, first, last) {
  const rows = document.createDocumentFragment();
  for (const [index, line] of fileLines(text).entries()) {
    const number = index + 1;
    const row = document.createElement("span");
    row.className = number >= first && number <= last ? "source-line file-view-hit" : "source-line";
    row.dataset.line = String(number);
    const body = document.createElement("span");
    body.className = "source-line-text";
    paintSyntax(body, line.replace(/\r$/, ""));
    row.append(body);
    rows.append(row);
  }
  code.replaceChildren(rows);
}

/** Show the whole file that is read, to the lines `line` to `endLine` of it, which are marked. */
function show(file, uri, line, endLine, invoker) {
  current = { path: file.path, uri, line, invoker };
  pathLabel.textContent = shortPath(file.path);
  nameLabel.title = file.path;
  linesLabel.textContent = texts.fileView.lines(line, endLine);
  // The host is asked to open it only when it opens links: the reason that it cannot is on the button, as on the menu.
  const unopenable = S.host.unopenable();
  openButton.disabled = !!unopenable;
  openButton.title = unopenable;
  paintFile(file.text, line, endLine);
  place();
  view.hidden = false;
  // The first line of the snippet is in view, with a few lines above it.
  const first = code.querySelector(".file-view-hit");
  pre.scrollLeft = 0;
  pre.scrollTop = 0;
  if (first) {
    const offset = first.getBoundingClientRect().top - pre.getBoundingClientRect().top;
    pre.scrollTop = Math.max(0, offset - 3 * first.getBoundingClientRect().height);
  }
  pre.focus({ preventScroll: true });
}

/**
 * Read the file and show it. A file that is not read is told in the status line, and nothing is shown. What the answer says is
 * told only once it is known to be the last request's: the answer to an earlier one is of a view that is not wanted any more,
 * and leaves the status line as it is, whatever it says.
 */
async function open(path, uri, line, endLine, invoker) {
  const asked = ++reading;
  const read = await S.host.readFile(path);
  if (asked !== reading) {
    return;
  }
  if (read.error !== undefined) {
    S.host.report(read.error, true);
    return;
  }
  S.host.report("");
  show(read.file, uri, line, endLine, invoker);
}

/** Close the view: what was in view and had the focus before it is as it was. */
export function closeFileView() {
  reading++;
  if (view.hidden) {
    return;
  }
  const { invoker } = current;
  view.hidden = true;
  code.replaceChildren();
  current = null;
  if (invoker?.isConnected) {
    invoker.focus({ preventScroll: true });
  }
}

export function mountFileView() {
  openButton.textContent = texts.fileView.openInHost;
  closeButton.textContent = texts.fileView.close;
  closeButton.title = texts.fileView.closeTitle;
  sourceCodeView.title = texts.fileView.snippetTitle;
  const openSnippet = () => {
    const p = sourcePreviewPayload();
    // The proposed change of a file is not a snippet of the file as it is.
    if (!p || p.diff || !sourceCodeView.dataset.path) {
      return;
    }
    const { path, uri, line, text } = p.file;
    void open(path, uri, line, line + fileLines(text).length - 1, sourcePre);
  };
  sourceCodeView.addEventListener("click", () => {
    // Code that is being selected, to be commented or explained, is not a click on the snippet.
    const selection = getSelection();
    if (!selection || selection.isCollapsed) {
      openSnippet();
    }
  });
  sourcePre.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target === sourcePre) {
      e.preventDefault();
      openSnippet();
    }
  });
  openButton.addEventListener("click", () => {
    if (current) {
      void S.host.openFile(hostUrl(current.uri, current.line));
    }
  });
  closeButton.addEventListener("click", closeFileView);
  // Escape closes the view that is open, wherever the focus is, and does nothing else: it is not Back.
  document.addEventListener(
    "keydown",
    (e) => {
      if (view.hidden) {
        // A file that is still being read is not wanted any more: its answer, when it comes, does not open the view. Escape is
        // not stopped, as there is no view that it closes.
        if (e.key === "Escape") {
          reading++;
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeFileView();
      } else if (e.key === "Tab") {
        keepFocusIn(e);
      }
    },
    true,
  );
  // What is behind the view is not reached by the focus while it is open, however the focus gets there.
  document.addEventListener("focusin", (e) => {
    if (!view.hidden && !view.contains(e.target)) {
      pre.focus({ preventScroll: true });
    }
  });
  const replace = () => {
    if (!view.hidden) {
      place();
    }
  };
  window.addEventListener("resize", replace);
  // The HUD is as high as what it says: a notice that it is given moves where the view starts.
  new ResizeObserver(replace).observe(hud);
}
