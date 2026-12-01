import { texts } from "../../texts/index.ts";
import { fitDistance, fitTarget, layoutFocusDetails, previewRequested } from "./details.js";
import { clamp } from "./math.js";
import { reviewStatus, reviewStatusEnabled } from "./review.js";
import { requestDraw } from "./scene.js";
import { S } from "./state.js";

const sourceToggle = document.getElementById("source-toggle");

export const sourcePanel = document.getElementById("source-preview");

const sourceCode = document.getElementById("source-code");

export const sourceCodeView = sourceCode;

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
    path: sourceCode.dataset.path,
    line: Number(first.dataset.line),
    endLine: Number(last.dataset.line),
    text: selection.toString(),
  };
}

const sourceFilename = document.getElementById("source-filename");

const sourceDiffFiles = document.getElementById("source-diff-files");

const sourceDiffToolbar = document.getElementById("source-diff-toolbar");

const sourceDiffLabel = document.getElementById("source-diff-label");

const sourceDiffStats = document.getElementById("source-diff-stats");

const sourceDiffNote = document.getElementById("source-diff-note");

const sourceState = document.getElementById("source-state");

export function sourcePreviewPayload() {
  if (S.reviewMode && S.reviewPlan && S.reviewPicked) {
    const files = S.reviewPlan.files,
      index = files.findIndex((f) => f.path === S.reviewPicked);
    if (index >= 0) {
      return {
        file: files[index],
        files,
        index,
        status: "new",
        diff: true,
        cacheKey: ["diff", S.reviewPicked, S.reviewPlan.version].join("|"),
      };
    }
  }
  const id = S.current.id;
  if (!id || !S.N[id]) {
    return null;
  }
  if (!S.reviewMode) {
    const f = S.N[id].source;
    return f ? { file: f, diff: false, cacheKey: "base:" + id } : null;
  }
  const status = reviewStatus(id);
  if (!status || !reviewStatusEnabled[status]) {
    return null;
  }
  const files = S.reviewPlan?.files;
  if (!files?.length) {
    return null;
  }
  const index =
    S.reviewFileChoice?.key === S.current.key
      ? clamp(S.reviewFileChoice.index, 0, files.length - 1)
      : files.findIndex((f) => f.path === S.N[id].source?.path);
  // A card whose file the patch does not touch has no change of its own to show.
  const file = files[index];
  if (!file) {
    return null;
  }
  return { file, files, index, status, diff: true, cacheKey: ["diff", id, file.path, S.reviewPlan.version].join("|") };
}

function paintSyntax(body, line) {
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

const fileLines = (text) => text.replace(/\n$/, "").split("\n");

function paintSource(file) {
  sourceCode.replaceChildren();
  sourceCode.style.counterReset = "source-line " + (file.line - 1);
  sourceCode.dataset.path = file.path;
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

function paintSourceDiff(file) {
  sourceCode.replaceChildren();
  sourceCode.style.counterReset = "";
  delete sourceCode.dataset.path;
  const frag = document.createDocumentFragment();
  for (const r of file.rows) {
    const row = document.createElement("span");
    row.className = "source-line diff-" + r.kind;
    row.dataset.diffKind = r.kind;
    for (const number of [r.old, r.next]) {
      const el = document.createElement("span");
      el.className = "diff-line-no";
      el.textContent = number ?? "";
      el.setAttribute("aria-hidden", "true");
      row.append(el);
    }
    const sign = document.createElement("span");
    sign.className = "diff-sign";
    sign.textContent = r.kind === "added" ? "+" : r.kind === "removed" ? "-" : " ";
    row.append(sign);
    const body = document.createElement("span");
    body.className = "source-line-text";
    paintSyntax(body, r.line);
    row.append(body);
    frag.append(row);
  }
  sourceCode.append(frag);
  sourceDiffLabel.textContent =
    file.added || file.removed ? texts.engine.proposedChanges : texts.engine.noSourceChanges;
  const plus = document.createElement("span"),
    minus = document.createElement("span");
  plus.className = "plus";
  minus.className = "minus";
  plus.textContent = "+" + file.added;
  minus.textContent = "-" + file.removed;
  sourceDiffStats.replaceChildren(plus, minus);
}

export function syncSourcePreview() {
  const p = sourcePreviewPayload(),
    show = !!p && previewRequested(p);
  sourceToggle.setAttribute("aria-expanded", String(show));
  document.getElementById("source-toggle-text").textContent = S.reviewMode
    ? show
      ? texts.engine.hideDiff
      : p?.status === "ok"
        ? texts.engine.showUnchanged
        : texts.engine.showDiff
    : S.sourceVisible
      ? texts.engine.hideCode
      : texts.engine.showCode;
  sourcePanel.hidden = !show;
  sourceToggle.style.visibility = p ? "visible" : "hidden";
  if (!show) {
    sourceFilename.textContent = "";
    sourceFilename.removeAttribute("title");
    sourceCode.replaceChildren();
    S.sourceRenderKey = null;
    sourcePanel.classList.remove("diff-mode");
    sourceDiffFiles.hidden = sourceDiffToolbar.hidden = sourceDiffNote.hidden = true;
    return;
  }
  const file = p.file,
    filename = file.path;
  sourceFilename.textContent = p.diff ? filename : filename + ":" + file.line;
  sourceFilename.title = S.host.canOpen() ? file.uri || filename : filename;
  sourcePanel.classList.toggle("diff-mode", p.diff);
  S.sourceOpenUri = p.diff || !S.host.canOpen() ? null : file.uri;
  sourceState.textContent = p.diff ? texts.engine.proposedState : texts.engine.declarationState;
  sourceState.title = p.diff ? texts.engine.proposedTitle : texts.engine.declarationTitle;
  sourceDiffToolbar.hidden = !p.diff;
  sourceDiffFiles.hidden = !p.diff || p.files.length < 2;
  sourceDiffNote.hidden = true;
  if (p.diff && !sourceDiffFiles.hidden) {
    sourceDiffFiles.replaceChildren(
      ...p.files.map((f, i) => {
        const option = document.createElement("option");
        option.value = i;
        option.textContent = (f.status === "A" ? "+ " : f.status === "D" ? "- " : "~ ") + f.path.split("/").pop();
        option.title = f.path;
        return option;
      }),
    );
    sourceDiffFiles.value = String(p.index);
  }
  const renderKey = p.cacheKey + "|" + file.text;
  if (renderKey === S.sourceRenderKey) {
    return;
  }
  S.sourceRenderKey = renderKey;
  const pre = document.getElementById("source-pre");
  pre.scrollTop = 0;
  pre.scrollLeft = 0;
  if (p.diff) {
    paintSourceDiff(file);
    requestAnimationFrame(() => {
      if (S.sourceRenderKey !== renderKey || sourcePanel.hidden) {
        return;
      }
      const first = sourceCode.querySelector(".diff-added,.diff-removed");
      if (first) {
        const offset = first.getBoundingClientRect().top - pre.getBoundingClientRect().top;
        pre.scrollTop = Math.max(0, pre.scrollTop + offset - 4 * 18.15);
      }
    });
  } else {
    paintSource(file);
  }
}

export function refitSourcePreview() {
  S.previewFitCache = null;
  syncSourcePreview();
  S.goal = { target: fitTarget(), distance: fitDistance(), yaw: 0, pitch: 0 };
  layoutFocusDetails();
  if (S.anim) {
    S.anim.to = { ...S.goal, target: { ...S.goal.target } };
    S.anim.toPan = S.framePanGoal;
  }
  S.fitZoomDistance = S.goal.distance;
  requestDraw();
}

export function mountSource() {
  sourceToggle.addEventListener("click", () => {
    if (S.reviewMode) {
      const p = sourcePreviewPayload();
      if (!p) {
        return;
      }
      S.reviewPreviewOverride = { key: S.current.key, visible: !previewRequested(p) };
    } else {
      S.sourceVisible = !S.sourceVisible;
    }
    refitSourcePreview();
  });
  sourceFilename.addEventListener("click", () => {
    if (S.sourceOpenUri) {
      S.host.openLink(S.sourceOpenUri);
    }
  });
  sourceDiffFiles.addEventListener("change", () => {
    if (S.reviewPicked) {
      S.reviewPicked = S.reviewPlan.files[Number(sourceDiffFiles.value)].path;
    } else {
      S.reviewFileChoice = { key: S.current.key, index: Number(sourceDiffFiles.value) };
    }
    refitSourcePreview();
  });
}
