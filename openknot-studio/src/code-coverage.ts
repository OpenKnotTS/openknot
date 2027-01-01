import type { ChangedPath, Inspection, Span } from "./blueprint-diff.ts";
import type { Binding, Graph } from "./graph.ts";
import { internalDeclarationIdentity, placesOf } from "./identity.ts";
import { inside } from "./inside.ts";
import type { SourceInspection } from "./static-graph.ts";
import {
  hasModuleSyntax,
  isPrototypeSetter,
  qualifiedDeclaration,
  requireCall,
  singleVariableStatement,
  unwrapExpression,
} from "./syntax.ts";
import { texts } from "./texts/index.ts";
import { realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative, sep } from "node:path";
import {
  isArrayLiteralExpression,
  isBinaryExpression,
  isCallExpression,
  isExportAssignment,
  isExportDeclaration,
  isExpressionStatement,
  isBindingElement,
  isIdentifier,
  isImportClause,
  isImportSpecifier,
  isNamespaceImport,
  isExportSpecifier,
  isImportDeclaration,
  isNamedExports,
  isNamedImports,
  isNumericLiteral,
  isObjectBindingPattern,
  isObjectLiteralExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isStringLiteral,
  isVariableStatement,
  SyntaxKind,
} from "typescript/unstable/ast";
import type { Node, SourceFile } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";

export type Side = "base" | "preview";
/** The lines that one side of a run of changed lines holds: where they are in their file, and what they say. */
type Part = { path: string; start: number; lines: string[] };
/** A run of lines that a patch changes, with nothing unchanged between them: the lines it takes out, and those it puts in. */
export type Run = {
  base?: Part;
  preview?: Part;
  /** The file of the baseline and the file of the proposed snapshot that the run is of; a file that is added or removed has one. */
  files: { base?: string; preview?: string };
};
/** A line that a patch changes, on the side of the baseline or of the proposed snapshot. */
export type ChangedLine = { path: string; side: Side; line: number };

/**
 * The runs of changed lines of a canonical patch. The sections of the patch are those of its files, in order, and a
 * file whose type changes has two. A file that the patch changes with no line (a mode, a rename, a binary file) is bare.
 */
export function patchRuns(patch: string, files: ChangedPath[]) {
  const sections = patch.split(/(?<=\n)(?=diff --git )/).filter(Boolean);
  const runs: Run[] = [];
  const bare: string[] = [];
  const pairs: Run["files"][] = [];
  let next = 0;
  for (const file of files) {
    // A change of type is a file taken out and a file put in.
    const sides: Run["files"][] =
      file.status === "T"
        ? [{ base: file.path }, { preview: file.path }]
        : [
            {
              ...(file.status === "A" ? {} : { base: file.from ?? file.path }),
              ...(file.status === "D" ? {} : { preview: file.path }),
            },
          ];
    pairs.push(...sides);
    for (const files of sides) {
      const section = sections[next++];
      if (section === undefined) {
        throw new Error(texts.architecture.patchSections);
      }
      let old = 0;
      let now = 0;
      let hunks = false;
      let run: Run | undefined;
      for (const text of section.split("\n")) {
        const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
        if (header) {
          [old, now, hunks, run] = [Number(header[1]), Number(header[2]), true, undefined];
        } else if (hunks && (text[0] === "+" || text[0] === "-")) {
          if (!run) {
            run = { files };
            runs.push(run);
          }
          const added = text[0] === "+";
          const part = (run[added ? "preview" : "base"] ??= {
            path: added ? file.path : (file.from ?? file.path),
            start: added ? now : old,
            lines: [],
          });
          part.lines.push(text.slice(1));
          if (added) {
            now++;
          } else {
            old++;
          }
        } else if (hunks && text[0] === " ") {
          old++;
          now++;
          run = undefined;
        }
      }
      // A mode or a rename changes a file with no line, even beside lines that change.
      if (!hunks || /^(old mode|new mode|rename from) /m.test(section.split(/^@@/m, 1)[0]!)) {
        bare.push(file.path);
      }
    }
  }
  if (next !== sections.length) {
    throw new Error(texts.architecture.patchSections);
  }
  return { runs, bare, pairs };
}

/** What holds a character of a node: a node of a knot, a node that a knot links to, or any other node. */
export type Holder = { key: string; standing: "knot" | "wired" | "other"; span: Span };

/** What the coverage of changed characters is asked from. */
export type Coverage = {
  /** The innermost nodes whose declaration has the character at an offset of a file, and what holds it. */
  holders(side: Side, path: string, offset: number): Holder[];
  /** Where the nodes of the knots are on a side. */
  knots(side: Side): Span[];
  inspection(side: Side): Inspection;
};

const blank = /\s/;

/** A character that a patch changes, and where it is in the file when the file has a syntax tree. */
export type ChangedCharacter = {
  path: string;
  side: Side;
  line: number;
  offset: number | undefined;
  /** Whether it is a space or a line break. */
  blank: boolean;
  /** The file of the other side, which the file of the character is a change of. */
  other: SourceFile | undefined;
};

/** Whether a node is a token whose text is what it means: a name, a literal, a piece of a template. */
const meaningful = (node: Node) =>
  node.kind === SyntaxKind.Identifier ||
  node.kind === SyntaxKind.PrivateIdentifier ||
  node.kind === SyntaxKind.JsxText ||
  (node.kind >= SyntaxKind.FirstLiteralToken && node.kind <= SyntaxKind.LastLiteralToken) ||
  (node.kind >= SyntaxKind.FirstTemplateToken && node.kind <= SyntaxKind.LastTemplateToken);

/** A key of a syntax tree, the same for two trees that are the same, wherever their parts are: what is written in a name or a literal is part of it. */
function treeKey(node: Node): string {
  const children: Node[] = [];
  node.forEachChild((child) => {
    children.push(child);
  });
  return `${node.kind}(${
    children.length
      ? children.map(treeKey).join(",")
      : meaningful(node)
        ? JSON.stringify(node.getSourceFile().text.slice(node.getStart(), node.end))
        : ""
  })`;
}

/** A piece of a source file as the scanner reads it: what it is, where it is, and what it says. Spaces and comments are pieces. */
type Token = { kind: SyntaxKind; start: number; end: number; key: string };
const scanned = new WeakMap<SourceFile, Token[]>();
const spacing = new Set([SyntaxKind.WhitespaceTrivia, SyntaxKind.NewLineTrivia]);
/**
 * What the parser reads as one piece whose extent the scanner cannot tell by itself: a regular expression after a
 * parenthesis, the text of a template after a brace, the text of an element, a string of an attribute. They are the
 * leaves of the tree, with the kind that the parser gave them.
 */
const atoms = new Set([
  SyntaxKind.Identifier,
  SyntaxKind.PrivateIdentifier,
  SyntaxKind.NumericLiteral,
  SyntaxKind.BigIntLiteral,
  SyntaxKind.StringLiteral,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
  SyntaxKind.JsxText,
  SyntaxKind.JsxTextAllWhiteSpaces,
]);

/**
 * The tokens of a source file, in order, each with its kind: a comment, a string and a piece of a template are tokens of
 * their own. The parser decides what the leaves of the tree are (so a regular expression is one, wherever it is), and
 * what lies between them (punctuation, keywords, spaces and comments) is read by the scanner, which has no choice to
 * make there.
 */
function tokens(source: SourceFile): Token[] {
  let found = scanned.get(source);
  if (!found) {
    found = [];
    const { text } = source;
    const scanner = createScanner(false, undefined, text);
    let at = 0;
    const between = (end: number) => {
      scanner.setText(text, at, end - at);
      for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
        const start = scanner.getTokenStart();
        const to = scanner.getTokenEnd();
        found!.push({ kind, start, end: to, key: `${kind}:${text.slice(start, to)}` });
      }
      at = end;
    };
    const visit = (node: Node) => {
      if (atoms.has(node.kind)) {
        const start = node.getStart(source);
        between(start);
        found!.push({ kind: node.kind, start, end: node.end, key: `${node.kind}:${text.slice(start, node.end)}` });
        at = node.end;
      } else {
        node.forEachChild(visit);
      }
    };
    visit(source);
    between(text.length);
    scanned.set(source, found);
  }
  return found;
}

/**
 * The positions of what two sequences of tokens do not share: what is taken out of the first and what is put into the
 * second. The lines are compared first, and only the tokens of the lines that differ are compared with each other, so
 * that the time is that of what changes and not of the size of the files.
 */
function difference(a: string[], b: string[]) {
  const lines = (keys: string[]) => {
    const found: { key: string; from: number; to: number }[] = [];
    for (let from = 0, at = 0; at < keys.length; at++) {
      if (keys[at]!.startsWith(`${SyntaxKind.NewLineTrivia}:`) || at === keys.length - 1) {
        found.push({ key: keys.slice(from, at + 1).join("\0"), from, to: at + 1 });
        from = at + 1;
      }
    }
    return found;
  };
  const before = lines(a);
  const after = lines(b);
  const changed = shortest(
    before.map(({ key }) => key),
    after.map(({ key }) => key),
  );
  const out = new Set(changed.removed);
  const put = new Set(changed.inserted);
  const removed: number[] = [];
  const inserted: number[] = [];
  for (let i = 0, j = 0; i < before.length || j < after.length;) {
    const hunk = { i, j };
    while (out.has(i) || put.has(j)) {
      i += out.has(i) ? 1 : 0;
      j += put.has(j) ? 1 : 0;
    }
    if (i === hunk.i && j === hunk.j) {
      i++;
      j++;
      continue;
    }
    const first = before[hunk.i]?.from ?? a.length;
    const last = i > 0 && i - 1 >= hunk.i ? before[i - 1]!.to : first;
    const start = after[hunk.j]?.from ?? b.length;
    const end = j > 0 && j - 1 >= hunk.j ? after[j - 1]!.to : start;
    const inner = shortest(a.slice(first, last), b.slice(start, end));
    for (const at of inner.removed) {
      removed.push(first + at);
    }
    for (const at of inner.inserted) {
      inserted.push(start + at);
    }
  }
  return { removed: slide(removed, a), inserted: slide(inserted, b) };
}

/** How far a diagonal got when it is outside the sequences: less than any place in them, and still less by a step. */
const outside = -(2 ** 30);

// On diagonal k at step d there have been (d - k) / 2 insertions and (d + k) / 2 removals.
const firstDiagonal = (d: number, maxInsertions: number) => Math.max(-d, d - 2 * maxInsertions);
const lastDiagonal = (d: number, maxRemovals: number) => Math.min(d, 2 * maxRemovals - d);

/**
 * What step `d` of the way does to how far each diagonal got (`reach` has the diagonals around its middle); whether it
 * got to the end. A diagonal that the way leaves the sequences on is `outside`: every place that `reach` has is in them.
 */
function step(x: Int32Array, y: Int32Array, reach: Int32Array, d: number) {
  const middle = (reach.length - 2) >> 1;
  const n = x.length;
  const m = y.length;
  const last = lastDiagonal(d, n);
  for (let k = firstDiagonal(d, m); k <= last; k += 2) {
    const lower = reach[middle + k - 1]!;
    const upper = reach[middle + k + 1]!;
    let i = k === -d || (k !== d && lower < upper) ? upper : lower + 1;
    let j = i - k;
    if (i < 0 || i > n || j < 0 || j > m) {
      reach[middle + k] = outside;
      continue;
    }
    while (i < n && j < m && x[i] === y[j]) {
      i++;
      j++;
    }
    reach[middle + k] = i;
    if (i >= n && j >= m) {
      return true;
    }
  }
  return false;
}

/** How many steps of a way are kept of how far each diagonal got: the steps between are done again where the way back needs them. */
const stride = 256;

/**
 * The positions of what two sequences do not share: what is taken out of the first and what is put into the second,
 * by the shortest way from one to the other (Myers; bounded, see `maxCost`), after the part that they begin and end with
 * together.
 */
export function shortest(a: string[], b: string[]) {
  let from = 0;
  while (from < a.length && from < b.length && a[from] === b[from]) {
    from++;
  }
  let toA = a.length;
  let toB = b.length;
  while (toA > from && toB > from && a[toA - 1] === b[toB - 1]) {
    toA--;
    toB--;
  }
  const removed: number[] = [];
  const inserted: number[] = [];
  // What is left of one is all of what is changed, and no way is to be found.
  if (from === toA || from === toB) {
    for (let at = from; at < toA; at++) {
      removed.push(at);
    }
    for (let at = from; at < toB; at++) {
      inserted.push(at);
    }
    return { removed, inserted };
  }
  // Each distinct element is a number, which is quicker to compare.
  const numbers = new Map<string, number>();
  const number = (element: string) => numbers.get(element) ?? (numbers.set(element, numbers.size), numbers.size - 1);
  const x = Int32Array.from(a.slice(from, toA), number);
  const y = Int32Array.from(b.slice(from, toB), number);
  // Myers' costs about the product of the length and the distance, which is the square of the length when what is not shared
  // is most of it. As GNU diff and Git do, the search is bounded: when a way of `maxCost` steps has not got to the end, the
  // way that got the furthest is taken, and the rest is found from where it got to. The way is then not always the shortest,
  // and is still a way from one sequence to the other: what is not in it is shared.
  let atX = 0;
  let atY = 0;
  for (let rest = true; rest;) {
    const stopped = myers(x.subarray(atX), y.subarray(atY), from + atX, from + atY, removed, inserted);
    rest = stopped !== undefined;
    atX += stopped?.i ?? 0;
    atY += stopped?.j ?? 0;
  }
  return { removed, inserted };
}

/**
 * The most steps that a way is searched for before the furthest of the ways is taken. Of the order of what a person changes
 * in one place, and well above the differences of two versions of a unit; the time of a way is about its square.
 */
const maxCost = 1024;

/**
 * Myers' way from the start of two sequences, which are numbers, to the end of them or, when it is more than `maxCost` steps
 * long, to the furthest place that a way of that many steps got to. The positions of what the way takes out of the first and
 * puts into the second are told, from `atX` and `atY`, which are where the sequences are in those that they are of. What is told
 * is where the way stopped, and nothing when it got to the end. The way back from the end needs how far each step got, which is
 * too much to keep for a long way: it is kept every `stride` steps.
 */
function myers(
  x: Int32Array,
  y: Int32Array,
  atX: number,
  atY: number,
  removed: number[],
  inserted: number[],
): { i: number; j: number } | undefined {
  const bound = Math.min(x.length + y.length, maxCost);
  const at = (k: number) => k + bound;
  /** What step `d` does to how far each diagonal got; whether it got to the end. */
  const reach = new Int32Array(2 * bound + 2);
  // What `reach` is before step `d`, for the diagonals that `d - 1` differences reach, every `stride` steps.
  const kept: Int32Array[] = [];
  let found = 0;
  let stopped: { i: number; j: number } | undefined;
  for (let d = 0; ; d++) {
    if (d % stride === 0) {
      kept.push(reach.slice(at(-d), at(d) + 1));
    }
    if (step(x, y, reach, d)) {
      found = d;
      break;
    }
    if (d === bound) {
      // The furthest place that this many steps got to.
      let furthest = -1;
      const last = lastDiagonal(d, x.length);
      for (let k = firstDiagonal(d, y.length); k <= last; k += 2) {
        const i = reach[at(k)]!;
        if (i >= 0 && i + i - k > furthest) {
          furthest = i + i - k;
          stopped = { i, j: i - k };
        }
      }
      found = d;
      break;
    }
  }
  let i = stopped?.i ?? x.length;
  let j = stopped?.j ?? y.length;
  for (let segment = Math.floor(found / stride); segment >= 0; segment--) {
    const first = segment * stride;
    const last = Math.min(found, first + stride - 1);
    reach.fill(0);
    reach.set(kept[segment]!, at(-first));
    const trace: Int32Array[] = [];
    for (let d = first; d <= last; d++) {
      trace.push(reach.slice(at(firstDiagonal(d - 1, y.length)), at(lastDiagonal(d - 1, x.length)) + 1));
      if (d < last) {
        step(x, y, reach, d);
      }
    }
    for (let d = last; d >= Math.max(first, 1); d--) {
      const before = trace[d - first]!;
      const k = i - j;
      const firstK = firstDiagonal(d - 1, y.length);
      const down = k === -d || (k !== d && before[k - 1 - firstK]! < before[k + 1 - firstK]!);
      const previous = down ? k + 1 : k - 1;
      i = before[previous - firstK]!;
      j = i - previous;
      // One step: along the second sequence puts an element in, along the first takes one out.
      if (down) {
        inserted.push(atY + j);
      } else {
        removed.push(atX + i);
      }
    }
  }
  return stopped;
}

/**
 * A run of what is taken out or put in may be the same run some places on, when what it begins with is what follows it.
 * Of the places it may be at, it is put where it begins a line, and the latest of them, so that a line that is put in
 * at the end of a file is the line and its break, and not the break before it and the line.
 */
function slide(positions: number[], sequence: string[]) {
  const sorted = [...positions].sort((x, y) => x - y);
  const lineBreak = (at: number) => at < 0 || sequence[at]!.startsWith(`${SyntaxKind.NewLineTrivia}:`);
  const moved: number[] = [];
  let after = 0;
  for (let at = 0; at < sorted.length;) {
    const first = sorted[at]!;
    let end = first;
    while (sorted[at + 1] === end + 1) {
      end = sorted[++at]!;
    }
    at++;
    // The runs next to it are not slid into.
    const limit = sorted[at] ?? sequence.length;
    let chosen = lineBreak(first - 1) ? 0 : undefined;
    for (let shift = 1; end + shift < limit && sequence[first + shift - 1] === sequence[end + shift]; shift++) {
      chosen = lineBreak(first + shift - 1) ? shift : chosen;
    }
    for (let shift = -1; first + shift >= after && sequence[first + shift] === sequence[end + shift + 1]; shift--) {
      chosen = lineBreak(first + shift - 1) && chosen === undefined ? shift : chosen;
    }
    for (let each = first; each <= end; each++) {
      moved.push(each + (chosen ?? 0));
    }
    after = end + 1;
  }
  return moved;
}

/** The first index of a sorted array whose element is not less than a value. */
function lowerBound(sorted: number[], value: number) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! < value) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/** The line, counted from 1, that an offset is on, by the offsets at which the lines of a text start. */
const lineAt = (starts: number[], offset: number) => lowerBound(starts, offset + 1);

function compareTokens(base: SourceFile | undefined, preview: SourceFile | undefined) {
  const written = !!base && !!preview && treeKey(base) === treeKey(preview);
  const kept = (source: SourceFile | undefined) =>
    source ? tokens(source).filter(({ kind }) => !(written && spacing.has(kind))) : [];
  const before = kept(base);
  const after = kept(preview);
  return {
    before,
    after,
    ...difference(
      before.map(({ key }) => key),
      after.map(({ key }) => key),
    ),
  };
}

/**
 * The characters that a patch changes, a space and a line break included. What changes is found in the two sides of a
 * file as the scanner reads them: a token that is taken out or put in, or that is the same text of another kind (a
 * comment where there was code, a string where there was a name) changes with all its characters, wherever it is in
 * the file and not only on the lines of the patch. A file that is the same syntax tree on both sides is changed only
 * in how it is written, so that its spaces and line breaks are no tokens that count; any other has them. A side of a
 * file that has no syntax tree changes by the lines of the patch.
 */
export function changedCharacters(
  patch: { runs: Run[]; pairs: Run["files"][] },
  inspection: (side: Side) => Inspection,
): ChangedCharacter[] {
  const characters: ChangedCharacter[] = [];
  const open = (side: Side, path: string | undefined) => {
    const { root, inspect } = inspection(side);
    return path === undefined ? undefined : inspect.sourceFile(join(root, path));
  };
  for (const pair of patch.pairs) {
    const base = open("base", pair.base);
    const preview = open("preview", pair.preview);
    const { before, after, removed, inserted } = compareTokens(base, preview);
    for (const [side, path, source, list, positions, other] of [
      ["base", pair.base, base, before, removed, preview],
      ["preview", pair.preview, preview, after, inserted, base],
    ] as const) {
      if (!source || path === undefined) {
        continue;
      }
      const starts = [0];
      for (let at = source.text.indexOf("\n"); at >= 0; at = source.text.indexOf("\n", at + 1)) {
        starts.push(at + 1);
      }
      for (const position of positions) {
        const { start, end } = list[position]!;
        for (let offset = start; offset < end; offset++) {
          characters.push({
            path,
            side,
            line: lineAt(starts, offset),
            offset,
            blank: blank.test(source.text[offset]!),
            other,
          });
        }
      }
    }
    // What has no syntax tree is told by the lines that the patch takes out and puts in.
    for (const run of patch.runs) {
      if (run.files !== pair) {
        continue;
      }
      for (const [side, part, source] of [
        ["base", run.base, base],
        ["preview", run.preview, preview],
      ] as const) {
        for (const [index] of (source ? [] : (part?.lines ?? [])).entries()) {
          characters.push({
            path: part!.path,
            side,
            line: part!.start + index,
            offset: undefined,
            blank: false,
            other: undefined,
          });
        }
      }
    }
  }
  return characters;
}

/**
 * The changed lines that no knot covers. Each changed character is judged by itself. It is covered when it is in the
 * declaration of a node of a knot. Otherwise it is read from the syntax tree of its file, where each name is what the
 * compiler binds it to, and a construct covers it only when each part of it is of a form that does nothing besides put
 * a node of a knot in its place:
 *
 * - in a node that a knot links to: a reference to a node of a knot that is an element of an array, the value of a
 *   property, or an argument of the call that defines the node, where those are the arguments and the objects and
 *   arrays in them, with its key, its colon and the commas that set it apart;
 * - at the module level: an `import`, an `export { … }` or an `export default name` of a module, or a
 *   `const … = require("…")` or an `exports.name = name` / `module.exports = { name }` statement of a CommonJS file,
 *   where each name that it binds is a node of a knot, or is used by the code of one and comes from a package.
 *
 * A space or a line break is covered when what is on each side of it is covered. Comments, strings, other code and
 * any other statement are not covered, even on the same line.
 */
export function uncoveredLines(characters: ChangedCharacter[], world: Coverage): ChangedLine[] {
  const files = new Map<string, FileView | undefined>();
  const view = (side: Side, path: string, other: SourceFile | undefined) => {
    const key = `${side}\0${path}`;
    if (!files.has(key)) {
      const { root, inspect } = world.inspection(side);
      const source = inspect.sourceFile(join(root, path));
      files.set(key, source && new FileView(source, side, path, world, other));
    }
    return files.get(key);
  };
  const lines = new Map<string, ChangedLine>();
  for (const { path, side, line, offset, other } of characters) {
    if (offset === undefined || !view(side, path, other)?.covers(offset)) {
      lines.set(`${side}\0${path}\0${line}`, { path, side, line });
    }
  }
  return [...lines.values()];
}

/** A declaration of the workspace and the graph nodes that use it, regardless of how it is named at a use. */
export type InternalDeclaration = {
  identity: string;
  name: string;
  spans: Span[];
  readers: number[];
  lexicalNames: string[];
  usedOutsideNodes: boolean;
  typeOnly: boolean;
};

export type ReferenceSnapshot = { reserved: string[]; declarations: InternalDeclaration[] };

export function indexReferences({ reserved, declarations }: ReferenceSnapshot) {
  const byIdentity = new Map(declarations.map((declaration) => [declaration.identity, declaration]));
  const byName = new Map<string, InternalDeclaration[]>();
  for (const declaration of declarations) {
    for (const name of declaration.lexicalNames) {
      const holders = byName.get(name) ?? [];
      holders.push(declaration);
      byName.set(name, holders);
    }
  }
  return { reserved: new Set(reserved), byIdentity, byName };
}

const declarationName = (node: Node) => {
  const name = (node as Node & { name?: Node }).name;
  return name && isIdentifier(name) ? name : undefined;
};

const declarationKinds = new Set([
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.EnumDeclaration,
  SyntaxKind.ClassDeclaration,
  SyntaxKind.ClassExpression,
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.VariableDeclaration,
  SyntaxKind.BindingElement,
  SyntaxKind.ModuleDeclaration,
  SyntaxKind.Parameter,
  SyntaxKind.TypeParameter,
]);

function declarationSpan(node: Node, source: SourceFile, path: string): Span {
  const bounds = singleVariableStatement(node) ?? node;
  const startOffset = bounds.getStart(source);
  const endOffset = bounds.end;
  return {
    path,
    start: source.getLineAndCharacterOfPosition(startOffset).line + 1,
    end: source.getLineAndCharacterOfPosition(endOffset).line + 1,
    startOffset,
    endOffset,
  };
}

function declarationsOf(source: SourceFile, visit: (node: Node) => void) {
  const walk = (node: Node) => {
    if (declarationKinds.has(node.kind) && declarationName(node)) {
      visit(node);
    }
    node.forEachChild(walk);
  };
  walk(source);
}

/**
 * Locate the preview declaration in the region bounded by the base declaration's surrounding matched tokens.
 * Its own matched tokens must stay inside it. Ambiguous regions give no preview span.
 */
export function projectDeclarations(
  pairs: Run["files"][],
  inspection: (side: Side) => Inspection,
  spans: readonly Span[],
): Map<Span, Span> {
  const projected = new Map<Span, Span>();
  const byPath = new Map<string, Span[]>();
  for (const span of spans) {
    const group = byPath.get(span.path) ?? [];
    group.push(span);
    byPath.set(span.path, group);
  }
  for (const pair of pairs) {
    if (pair.base === undefined || pair.preview === undefined) {
      continue;
    }
    const group = byPath.get(pair.base);
    if (!group) {
      continue;
    }
    const baseSide = inspection("base");
    const previewSide = inspection("preview");
    const base = baseSide.inspect.sourceFile(join(baseSide.root, pair.base));
    const preview = previewSide.inspect.sourceFile(join(previewSide.root, pair.preview));
    if (!base || !preview) {
      continue;
    }
    const { before, after, removed, inserted } = compareTokens(base, preview);
    const out = new Set(removed);
    const put = new Set(inserted);
    const matches: { base: Token; preview: Token }[] = [];
    let j = 0;
    for (const [i, token] of before.entries()) {
      if (!out.has(i)) {
        while (put.has(j)) {
          j++;
        }
        const peer = after[j++]!;
        if (!spacing.has(token.kind)) {
          matches.push({ base: token, preview: peer });
        }
      }
    }
    const kinds = new Map<string, SyntaxKind>();
    const rangeKey = ({ startOffset, endOffset }: Span) => `${startOffset}:${endOffset}`;
    declarationsOf(base, (node) => kinds.set(rangeKey(declarationSpan(node, base, pair.base!)), node.kind));
    const candidates: { kind: SyntaxKind; span: Span }[] = [];
    declarationsOf(preview, (node) =>
      candidates.push({ kind: node.kind, span: declarationSpan(node, preview, pair.preview!) }),
    );
    const starts = matches.map(({ base }) => base.start);
    const ends = matches.map(({ base }) => base.end);
    for (const span of group) {
      const first = lowerBound(starts, span.startOffset);
      const next = lowerBound(ends, span.endOffset + 1);
      const lo = matches[first - 1]?.preview.end ?? 0;
      const hi = matches[next]?.preview.start ?? preview.end;
      const found = candidates.filter(
        ({ kind, span: item }) =>
          kind === kinds.get(rangeKey(span)) &&
          lo <= item.startOffset &&
          item.endOffset <= hi &&
          (first >= next ||
            (item.startOffset <= matches[first]!.preview.start && matches[next - 1]!.preview.end <= item.endOffset)),
      );
      if (found.length === 1) {
        projected.set(span, found[0]!.span);
      }
    }
  }
  return projected;
}

/** Collect declaration subjects; reserve unresolved and external names and module-scope bindings without knot readers. */
export function collectReferences(graph: Graph, inspect: SourceInspection): ReferenceSnapshot {
  const root = graph.root ?? "";
  const locations = new Map<string, (Pick<Binding, "offset" | "endOffset"> & { id: number })[]>();
  for (const node of [graph.app, ...graph.definitions]) {
    for (const place of node ? placesOf(node) : []) {
      const at = locations.get(place.file) ?? [];
      at.push({ ...place, id: node!.id });
      locations.set(place.file, at);
    }
  }
  const owners = (file: string, start: number, end: number) => {
    const found = (locations.get(file) ?? []).filter(
      (at) => at.offset !== undefined && at.endOffset !== undefined && at.offset <= start && end <= at.endOffset,
    );
    const size = (at: (typeof found)[number]) => at.endOffset! - at.offset!;
    const smallest = Math.min(...found.map(size));
    return found.filter((at) => size(at) === smallest).map(({ id }) => id);
  };

  const subjects = new Map<string, InternalDeclaration>();
  type Component = { identity: string; name: string; span: Span };
  const components = new Map<SourceFile, { byNode: Map<Node, Component>; counts: Map<string, number> }>();
  const componentsIn = (source: SourceFile) => {
    const known = components.get(source);
    if (known) {
      return known;
    }
    const found = { byNode: new Map<Node, Component>(), counts: new Map<string, number>() };
    components.set(source, found);
    const path = relative(root, source.fileName);
    declarationsOf(source, (node) => {
      const name = declarationName(node)!;
      if (!owners(source.fileName, name.getStart(source), name.end).length) {
        const identity = internalDeclarationIdentity(path, qualifiedDeclaration(node));
        found.counts.set(identity, (found.counts.get(identity) ?? 0) + 1);
        found.byNode.set(node, {
          identity,
          name: name.text,
          span: declarationSpan(node, source, path),
        });
      }
    });
    return found;
  };
  const subjectOf = (resolved: Node[]) => {
    const parts = resolved
      .flatMap((node) => {
        const part = inspect.inWorkspace(node) && componentsIn(node.getSourceFile()).byNode.get(node);
        return part ? [part] : [];
      })
      .sort((a, b) => a.identity.localeCompare(b.identity));
    const first = parts[0];
    if (!first) {
      return undefined;
    }
    // Equal qualified paths can occur in unnamed scopes. Only one compiler binding may claim a path.
    const counts = new Map<string, number>();
    for (const { identity } of parts) {
      counts.set(identity, (counts.get(identity) ?? 0) + 1);
    }
    if (
      resolved.some((node) => {
        const file = components.get(node.getSourceFile());
        const part = file?.byNode.get(node);
        return part && counts.get(part.identity) !== file?.counts.get(part.identity);
      })
    ) {
      return undefined;
    }
    let subject = subjects.get(first.identity);
    if (!subject) {
      subject = {
        identity: first.identity,
        name: first.name,
        spans: [...new Map(parts.map(({ span }) => [JSON.stringify(span), span])).values()],
        typeOnly: resolved.every(
          (node) => node.kind === SyntaxKind.TypeAliasDeclaration || node.kind === SyntaxKind.InterfaceDeclaration,
        ),
        readers: [],
        lexicalNames: [],
        usedOutsideNodes: false,
      };
      subjects.set(first.identity, subject);
    }
    return subject;
  };
  const reserved = new Set<string>();
  const lexicalUses = new Map<InternalDeclaration, Map<string, boolean>>();
  const scan = (source: SourceFile) => {
    const path = relative(root, source.fileName);
    const visit = (node: Node) => {
      // An import specifier names a member of a module for its alias: it is the code that uses the alias that uses it.
      if (isIdentifier(node) && !isImportSpecifier(node.parent)) {
        const { declared, resolved, lexical, moduleLevel } = inspect.binding(node, true);
        const origins = [...new Set(resolved.map(inspect.declarationOrigin))];
        if (declared.some((declaration) => declarationName(declaration) === node)) {
          return;
        }
        const readers = owners(source.fileName, node.getStart(source), node.end);
        const subject = subjectOf(origins);
        if (
          subject &&
          !subject.spans.some(
            (span) => span.path === path && span.startOffset <= node.getStart(source) && node.end <= span.endOffset,
          )
        ) {
          subject.readers.push(...readers);
          subject.usedOutsideNodes ||= !readers.length;
        }
        if (lexical) {
          if (subject) {
            const names = lexicalUses.get(subject) ?? new Map<string, boolean>();
            names.set(node.text, !!names.get(node.text) || moduleLevel);
            lexicalUses.set(subject, names);
          }
          const external = origins.some((declaration) => !inspect.inWorkspace(declaration));
          if (external || !origins.length || (!subject && moduleLevel)) {
            reserved.add(node.text);
          }
        }
      }
      node.forEachChild(visit);
    };
    visit(source);
  };
  let incomplete = false;
  for (const file of locations.keys()) {
    const source = inspect.sourceFile(file);
    if (source) {
      scan(source);
    } else {
      incomplete = true;
    }
  }
  for (const [declaration, names] of lexicalUses) {
    if (declaration.readers.length) {
      declaration.lexicalNames = [...names.keys()].sort();
    } else {
      for (const [name, moduleLevel] of names) {
        if (moduleLevel) {
          reserved.add(name);
        }
      }
    }
  }
  const declarations = [...subjects.values()].filter(({ readers }) => readers.length);
  for (const declaration of declarations) {
    declaration.readers = [...new Set(declaration.readers)].sort((a, b) => a - b);
    declaration.usedOutsideNodes ||= incomplete;
  }
  return {
    reserved: [...reserved].sort(),
    declarations: declarations.sort((a, b) => a.identity.localeCompare(b.identity)),
  };
}

type Range = [start: number, end: number];
/** What a statement is made of, to be judged: the names that it binds, and the module that each is taken from. */
type Bound = { name: Node; from?: Node };
/** A side of a file, and the exports that the compiler sees in it. */
type SideView = { side: Side; exports: ReturnType<SourceInspection["exports"]> };
/** The declarations that only say that a name is another's. */
const aliases = new Set([
  SyntaxKind.ImportSpecifier,
  SyntaxKind.ImportClause,
  SyntaxKind.NamespaceImport,
  SyntaxKind.ExportSpecifier,
  SyntaxKind.NamespaceExport,
  SyntaxKind.ExportAssignment,
  SyntaxKind.ImportEqualsDeclaration,
]);
/** What has a `this` of its own, which is not the module's. */
const ownThis = new Set([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor,
  SyntaxKind.Constructor,
  SyntaxKind.ClassDeclaration,
  SyntaxKind.ClassExpression,
]);
const identifiers = new WeakMap<SourceFile, Map<string, Node[]>>();

/** A source file of a side, as the compiler parsed it, and what in it a knot covers. */
class FileView {
  readonly #source: SourceFile;
  readonly #side: Side;
  readonly #path: string;
  readonly #world: Coverage;
  readonly #other: SourceFile | undefined;
  /** The file is CommonJS or an ES module: by its name or its package, else by what it is written with. */
  readonly #format: "commonjs" | "module";
  #statements: Range[] | undefined;
  #stable: boolean | undefined;
  #starts: number[] | undefined;
  #twins: Set<string> | undefined;
  #moduleStarts: number[] | undefined;
  #captured: Range[] | undefined;
  #used: Set<string> | undefined;
  readonly #definitions = new Map<Span, { references: Node[]; delimiters: Set<number> }>();

  constructor(source: SourceFile, side: Side, path: string, world: Coverage, other: SourceFile | undefined) {
    this.#other = other;
    this.#source = source;
    this.#side = side;
    this.#path = path;
    this.#world = world;
    this.#format = this.#inspect().runtime.format(source.fileName, hasModuleSyntax(source));
  }

  /** Whether the character at an offset is covered. */
  covers(offset: number): boolean {
    if (this.#captors().some(([start, end]) => start <= offset && offset < end)) {
      return false;
    }
    // The nodes that have the character are the uses of one declaration, which have its span: it is covered when any of them is.
    const holders = this.#world.holders(this.#side, this.#path, offset);
    if (holders.some(({ standing }) => standing === "knot")) {
      return true;
    }
    const { text } = this.#source;
    if (!blank.test(text[offset] ?? "")) {
      return this.#solid(offset);
    }
    // A space or a line break that is in what covers is covered with it; any other sets things apart, and what is on
    // each side of it covers it.
    if (this.#solid(offset)) {
      return true;
    }
    let from = offset;
    while (from > 0 && blank.test(text[from - 1]!)) {
      from--;
    }
    let to = offset + 1;
    while (to < text.length && blank.test(text[to]!)) {
      to++;
    }
    // Between the statements of the module level a space also sets apart what the other side of the file has as it is.
    const between = this.#statementAt(offset) === undefined;
    return this.#bounds(from - 1, between) && this.#bounds(to, between);
  }

  #bounds(at: number, between: boolean) {
    return (
      at < 0 ||
      at >= this.#source.text.length ||
      this.#solid(at) ||
      this.#world.holders(this.#side, this.#path, at).some(({ span }) => this.#definition(span).delimiters.has(at)) ||
      (between && this.#unchanged(at))
    );
  }

  /**
   * Whether a character is in a statement of the module level that the other side of the file has, as it is: the space
   * beside it only sets it apart from what is covered, and does not join it to that.
   */
  #unchanged(at: number) {
    const statement = this.#statementAt(at);
    this.#twins ??= new Set(this.#other?.statements.map(treeKey));
    return !!statement && this.#twins.has(treeKey(statement));
  }

  /** Whether an offset is in a statement of the module level that is covered. */
  #insideModules(offset: number) {
    const ranges = this.#modules();
    this.#moduleStarts ??= ranges.map(([start]) => start);
    const found = ranges[lowerBound(this.#moduleStarts, offset + 1) - 1];
    return !!found && offset < found[1];
  }

  /** The statement of the module level that has an offset in it, if any. */
  #statementAt(offset: number) {
    this.#starts ??= this.#source.statements.map((statement) => statement.getStart());
    const found = this.#source.statements[lowerBound(this.#starts, offset + 1) - 1];
    return found && offset < found.end ? found : undefined;
  }

  /** Whether a character that is no space is covered, in a node that a knot links to or at the module level. */
  #solid(offset: number): boolean {
    const holders = this.#world.holders(this.#side, this.#path, offset);
    if (holders.some(({ standing }) => standing === "knot")) {
      return true;
    }
    // A node that a knot does not cover and does not link to has the character, as no other node that has it does either.
    if (holders.length > 0 && holders.every(({ standing }) => standing === "other")) {
      return false;
    }
    return holders.length
      ? holders.some(({ standing, span }) => standing !== "other" && this.#wires(span, offset))
      : this.#insideModules(offset);
  }

  #key(declaration: Node) {
    return `${declaration.getSourceFile().fileName}\0${declaration.getStart()}`;
  }

  /** Whether a declaration is in the declaration of a node of a knot, of a side. */
  #isKnot(declaration: Node, side: Side = this.#side) {
    const { root } = this.#world.inspection(side);
    const path = relative(root, declaration.getSourceFile().fileName);
    const at = declaration.getStart();
    return this.#world.knots(side).some((span) => span.path === path && span.startOffset <= at && at < span.endOffset);
  }

  #inspect() {
    return this.#world.inspection(this.#side).inspect;
  }

  /** The declarations of nodes of knots that an identifier is bound to. */
  #knotsOf(identifier: Node) {
    return this.#inspect()
      .binding(identifier)
      .resolved.filter((node) => this.#isKnot(node));
  }

  #resolvesToKnot(identifier: Node) {
    return this.#knotsOf(identifier).length > 0;
  }

  /** The keys of the declarations that the code of the nodes of the knots in this file uses. */
  #usedByKnots() {
    if (!this.#used) {
      const used = new Set<string>();
      const visit = (node: Node, from: number, to: number) => {
        if (node.end <= from || node.getStart() >= to) {
          return;
        }
        if (isIdentifier(node)) {
          for (const declaration of this.#inspect().binding(node).declared) {
            used.add(this.#key(declaration));
          }
        }
        node.forEachChild((child) => {
          visit(child, from, to);
        });
      };
      for (const span of this.#world.knots(this.#side)) {
        if (span.path === this.#path) {
          visit(this.#source, span.startOffset, span.endOffset);
        }
      }
      this.#used = used;
    }
    return this.#used;
  }

  /**
   * Whether a specifier names a package. It is resolved as Node resolves it from this file, with the `imports` and
   * `exports` of the packages: a built-in module is one, and so is a file that is not of the workspace. A file is of
   * the workspace when its real path (a link is followed, so a path into the checkout is one whatever way it is
   * reached) is in the snapshot or in the checkout that it is of, and not in a `node_modules` folder of them.
   */
  #package(specifier: Node, mode: "import" | "require") {
    if (!isStringLiteral(specifier)) {
      return false;
    }
    if (isBuiltin(specifier.text)) {
      return true;
    }
    const found = this.#inspect().runtime.resolve(this.#source.fileName, specifier.text, mode);
    if (found === undefined) {
      return false;
    }
    const real = realpathSync(found);
    for (const root of this.#world.inspection(this.#side).workspace) {
      const path = inside(realpathSync(root), real);
      if (path !== undefined) {
        return path.split(sep).includes("node_modules");
      }
    }
    return true;
  }

  /** Whether a name is what the module system gives every CommonJS file, and not one that the workspace declares. */
  #ofModuleSystem(name: Node, side: Side = this.#side) {
    const { inspect } = this.#world.inspection(side);
    return !inspect.binding(name).declared.some((declaration) => inspect.inWorkspace(declaration));
  }

  /** The specifier of an expression that only loads a module: what the module system's `require` is given, and it alone. */
  #required(expression: Node, side: Side = this.#side) {
    const call = requireCall(expression);
    const [specifier, ...others] = call?.arguments ?? [];
    return call &&
      specifier &&
      !others.length &&
      isStringLiteral(specifier) &&
      this.#ofModuleSystem(unwrapExpression(call.expression), side)
      ? specifier
      : undefined;
  }

  /** Whether a specifier is resolved, as Node resolves it from this file, to a file. */
  #leadsTo(specifier: Node, mode: "import" | "require", file: string) {
    const found = isStringLiteral(specifier)
      ? this.#inspect().runtime.resolve(this.#source.fileName, specifier.text, mode)
      : undefined;
    return found !== undefined && realpathSync(found) === realpathSync(file);
  }

  /**
   * A binding is acceptable when it is a node of a knot and the specifier that it is taken from leads to the file that
   * declares the node (a module that re-exports it runs its own code first), or when it is used by the code of a node of
   * a knot and is taken from a package.
   */
  #acceptable({ name, from }: Bound, mode: "import" | "require") {
    const knots = this.#knotsOf(name);
    if (knots.length) {
      return !from || knots.some((node) => this.#leadsTo(from, mode, node.getSourceFile().fileName));
    }
    const { declared } = this.#inspect().binding(name);
    return !!from && this.#package(from, mode) && declared.some((node) => this.#usedByKnots().has(this.#key(node)));
  }

  /**
   * What a module-level statement binds, when it is only an import, an export or a require, of a form that the format
   * of the file has: an ES module has `import` and `export`, a CommonJS file has `require` and `exports`, and a
   * TypeScript file may have the first in either, since it is compiled.
   */
  #bindings(statement: Node): Bound[] | undefined {
    const typescript = /\.[cm]?tsx?$/.test(this.#source.fileName);
    const modules = this.#format === "module" || typescript;
    if (isImportDeclaration(statement)) {
      if (!modules || !statement.importClause) {
        return undefined;
      }
      const { name, namedBindings } = statement.importClause;
      const from = statement.moduleSpecifier;
      return [
        ...(name ? [{ name, from }] : []),
        ...(namedBindings
          ? isNamedImports(namedBindings)
            ? namedBindings.elements.map((element) => ({ name: element.name, from }))
            : [{ name: namedBindings.name, from }]
          : []),
      ];
    }
    if (isExportDeclaration(statement)) {
      const clause = statement.exportClause;
      return modules && clause && isNamedExports(clause)
        ? clause.elements.map((element) => ({
            name: element.propertyName ?? element.name,
            ...(statement.moduleSpecifier ? { from: statement.moduleSpecifier } : {}),
          }))
        : undefined;
    }
    if (isExportAssignment(statement)) {
      return modules && isIdentifier(statement.expression) ? [{ name: statement.expression }] : undefined;
    }
    if (this.#format !== "commonjs") {
      return undefined;
    }
    if (isVariableStatement(statement)) {
      if (statement.modifiers?.length) {
        return undefined;
      }
      const bound: Bound[] = [];
      for (const { name, initializer } of statement.declarationList.declarations) {
        const from = initializer && this.#required(initializer);
        if (!from) {
          return undefined;
        }
        if (isIdentifier(name)) {
          bound.push({ name, from });
        } else if (isObjectBindingPattern(name)) {
          const elements = name.elements.flatMap((element) =>
            !element.dotDotDotToken &&
            !element.initializer &&
            element.name &&
            isIdentifier(element.name) &&
            (!element.propertyName || isIdentifier(element.propertyName))
              ? [{ name: element.name as Node, from }]
              : [],
          );
          if (elements.length !== name.elements.length) {
            return undefined;
          }
          for (const element of elements) {
            bound.push(element);
          }
        } else {
          return undefined;
        }
      }
      return bound;
    }
    if (isExpressionStatement(statement) && isBinaryExpression(statement.expression)) {
      const { left, right, operatorToken } = statement.expression;
      const moduleExports = (node: Node): boolean =>
        isPropertyAccessExpression(node) &&
        isIdentifier(node.expression) &&
        node.expression.text === "module" &&
        node.name.text === "exports" &&
        this.#ofModuleSystem(node.expression);
      const whole = moduleExports(left);
      const member =
        isPropertyAccessExpression(left) &&
        (moduleExports(left.expression) ||
          (isIdentifier(left.expression) &&
            left.expression.text === "exports" &&
            this.#ofModuleSystem(left.expression)));
      if (operatorToken.kind !== SyntaxKind.EqualsToken || (!whole && !member)) {
        return undefined;
      }
      if (isIdentifier(right)) {
        return [{ name: right }];
      }
      if (!whole || !isObjectLiteralExpression(right)) {
        return undefined;
      }
      const bound: Bound[] = [];
      for (const property of right.properties) {
        if (isShorthandPropertyAssignment(property) && !property.objectAssignmentInitializer) {
          bound.push({ name: property.name });
        } else if (
          isPropertyAssignment(property) &&
          (isIdentifier(property.name) || isStringLiteral(property.name)) &&
          isIdentifier(property.initializer)
        ) {
          bound.push({ name: property.initializer });
        } else {
          return undefined;
        }
      }
      return bound;
    }
    return undefined;
  }

  /** Where a file is, as the side has it: in the snapshot by its path there, and any other as it is. */
  #where(file: string, side: Side) {
    return inside(this.#world.inspection(side).root, file) ?? file;
  }

  /**
   * What a declaration says another is, where it only says that: the module that it takes the name from (as Node
   * resolves it, else as it is written) and the name that it has there, for an import, a re-export and a `require`.
   */
  #origin(declaration: Node, side: Side): string | undefined {
    let specifier: Node | undefined;
    let name: string | undefined;
    const { fileName } = declaration.getSourceFile();
    const { runtime } = this.#world.inspection(side).inspect;
    let mode = runtime.importMode(fileName);
    const declaring = (kind: SyntaxKind) => {
      let at: Node = declaration;
      while (at.kind !== kind && at.kind !== SyntaxKind.SourceFile) {
        at = at.parent;
      }
      return at;
    };
    if (isImportSpecifier(declaration) || isImportClause(declaration) || isNamespaceImport(declaration)) {
      specifier = (declaring(SyntaxKind.ImportDeclaration) as { moduleSpecifier?: Node }).moduleSpecifier;
      name = isImportSpecifier(declaration)
        ? (declaration.propertyName ?? declaration.name).text
        : isImportClause(declaration)
          ? "default"
          : "*";
    } else if (isExportSpecifier(declaration)) {
      specifier = (declaring(SyntaxKind.ExportDeclaration) as { moduleSpecifier?: Node }).moduleSpecifier;
      name = (declaration.propertyName ?? declaration.name).text;
    } else if (isBindingElement(declaration)) {
      const { initializer } = declaring(SyntaxKind.VariableDeclaration) as { initializer?: Node };
      specifier = initializer && this.#required(initializer, side);
      if (specifier) {
        name = (declaration.propertyName ?? declaration.name)?.getText();
        mode = "require";
      }
    }
    if (!specifier || !isStringLiteral(specifier) || name === undefined) {
      return undefined;
    }
    const found = runtime.resolve(fileName, specifier.text, mode);
    return `${found === undefined ? specifier.text : this.#where(found, side)}\0${name}`;
  }

  /**
   * An identity of a declaration that is the same on the two sides: where it is (as the side has it), what it is, and
   * what it is called; for what only says that a name is another's, the module and the name that it is taken as.
   */
  #identity(declaration: Node, side: Side) {
    const origin = this.#origin(declaration, side);
    if (origin !== undefined) {
      return `from\0${origin}`;
    }
    const where = this.#where(declaration.getSourceFile().fileName, side);
    return aliases.has(declaration.kind)
      ? `${where}\0${declaration.kind}\0${declaration.getText()}`
      : `${where}\0${this.#isKnot(declaration, side) ? "knot" : declaration.kind}\0${(declaration as Node & { name?: Node }).name?.getText() ?? ""}`;
  }

  /** The two sides of this file, each with the source that it has of it, and the exports that the compiler sees in it. */
  #sides(): [SideView, SideView] {
    const here = { side: this.#side, source: this.#source as SourceFile | undefined };
    const there = { side: this.#side === "base" ? ("preview" as const) : ("base" as const), source: this.#other };
    const [before, after] = this.#side === "base" ? [here, there] : [there, here];
    const view = ({ side, source }: typeof here): SideView => ({
      side,
      exports: source ? this.#world.inspection(side).inspect.exports(source) : { names: new Map(), conflicts: [] },
    });
    return [view(before), view(after)];
  }

  /**
   * Whether what the module exports is, on the two sides, the same declarations under the same names, but for the
   * nodes of knots: a name that is a node of a knot on the base side may change or go, and a name that is new is a node
   * of a knot. What an `export *`, a rename, a duplicate or any other form of export makes of a name is the compiler's.
   */
  #exportsStable() {
    this.#stable ??= (() => {
      const [before, after] = this.#sides();
      const knots = (view: SideView, found: Node[]) => found.every((node) => this.#isKnot(node, view.side));
      const identities = (view: SideView, found: Node[]) =>
        new Set(found.map((node) => this.#identity(node, view.side)));
      if (after.exports.conflicts.some((conflict) => !before.exports.conflicts.includes(conflict))) {
        return false;
      }
      for (const name of new Set([...before.exports.names.keys(), ...after.exports.names.keys()])) {
        const was = before.exports.names.get(name);
        const is = after.exports.names.get(name);
        const [first, second] = was && is ? [identities(before, was), identities(after, is)] : [];
        const same = !!first && !!second && first.size === second.size && [...first].every((each) => second.has(each));
        const allowed = !was
          ? knots(after, is!)
          : !is
            ? knots(before, was)
            : same || (knots(before, was) && knots(after, is));
        if (!allowed) {
          return false;
        }
      }
      return true;
    })();
    return this.#stable;
  }

  /** The identifiers of a source file, by their text. */
  #identifiers(source: SourceFile) {
    const known = identifiers.get(source);
    if (known) {
      return known;
    }
    const found = new Map<string, Node[]>();
    const visit = (node: Node) => {
      if (isIdentifier(node)) {
        const occurrences = found.get(node.text);
        if (occurrences) {
          occurrences.push(node);
        } else {
          found.set(node.text, [node]);
        }
      } else {
        node.forEachChild(visit);
      }
    };
    visit(source);
    identifiers.set(source, found);
    return found;
  }

  /**
   * What the references to a name resolve to, outside the nodes of knots, in a side of this file: the declarations by
   * their identities. A reference is not the place that declares its name.
   */
  #resolutions(side: Side, source: SourceFile | undefined, name: string) {
    const found = new Map<string, Set<Node>>();
    if (!source) {
      return found;
    }
    const { root, inspect } = this.#world.inspection(side);
    const path = relative(root, source.fileName);
    const knots = this.#world.knots(side).filter((span) => span.path === path);
    for (const identifier of this.#identifiers(source).get(name) ?? []) {
      const at = identifier.getStart();
      if (knots.some((span) => span.startOffset <= at && at < span.endOffset)) {
        continue;
      }
      const { declared, resolved } = inspect.binding(identifier);
      if (declared.some((node) => node.getStart() <= at && identifier.end <= node.end && !isIdentifier(node))) {
        continue;
      }
      // Where the compiler cannot follow an import to what it names, the import is what the name is bound to.
      const bound = resolved.length ? resolved : declared;
      for (const declaration of bound) {
        const identity = this.#identity(declaration, side);
        const declarations = found.get(identity) ?? new Set<Node>();
        for (const node of declared) {
          if (node.getSourceFile() === source) {
            declarations.add(node);
          }
        }
        found.set(identity, declarations);
      }
      if (!bound.length) {
        found.set("", new Set());
      }
    }
    return found;
  }

  /**
   * The declarations of this side of the file that take references from what they were bound to on the other side. A
   * name that the code of no knot refers to, on both sides, must mean on the two the same declaration: where it
   * does not, what declares it on the side that is not as it was (an import, a node of a knot, anything) is what
   * changes the meaning of the code that no knot is of.
   */
  #captors(): Range[] {
    this.#captured ??= (() => {
      const other = this.#side === "base" ? "preview" : "base";
      const found: Range[] = [];
      for (const name of this.#identifiers(this.#source).keys()) {
        const mine = this.#resolutions(this.#side, this.#source, name);
        const theirs = this.#resolutions(other, this.#other, name);
        if (mine.size && theirs.size) {
          for (const [identity, declarations] of mine) {
            if (!theirs.has(identity)) {
              // What takes the references is the statement of the module level that declares it.
              for (const declaration of declarations) {
                let statement = declaration;
                while (statement.parent.kind !== SyntaxKind.SourceFile) {
                  statement = statement.parent;
                }
                found.push([statement.getStart(), statement.end]);
              }
            }
          }
        }
      }
      return found;
    })();
    return this.#captured;
  }

  /**
   * Whether a statement of the module level of a CommonJS file writes what the file exports, whatever form it has: an
   * export declaration or assignment (TypeScript compiles them to writes), a declaration with the `export` modifier, a
   * reference to the free names `exports` or `module`, or a `this` that is the module's own. The compiler does not see
   * what a file of TypeScript that is CommonJS exports, so what one statement writes is not told from another.
   */
  #writesExports(statement: Node): boolean {
    if (this.#format !== "commonjs") {
      return false;
    }
    if (
      isExportDeclaration(statement) ||
      isExportAssignment(statement) ||
      (statement as Node & { modifiers?: readonly Node[] }).modifiers?.some(
        (modifier) => modifier.kind === SyntaxKind.ExportKeyword,
      )
    ) {
      return true;
    }
    const writes = (node: Node): boolean =>
      (isIdentifier(node) && (node.text === "exports" || node.text === "module") && this.#ofModuleSystem(node)) ||
      node.kind === SyntaxKind.ThisKeyword ||
      (!ownThis.has(node.kind) && !!node.forEachChild((child) => writes(child) || undefined));
    return statement.forEachChild((child) => writes(child) || undefined) ?? false;
  }

  /**
   * The ranges of the module-level statements that are covered: each binds at least one name, each name is acceptable
   * and takes no reference from what it was on the other side, and what the module exports is what it was.
   */
  #modules() {
    this.#statements ??= this.#source.statements.flatMap((statement): Range[] => {
      const bound = this.#bindings(statement);
      const mode =
        isImportDeclaration(statement) || isExportDeclaration(statement)
          ? this.#inspect().runtime.importMode(this.#source.fileName)
          : "require";
      const exporting = isExportDeclaration(statement) || isExportAssignment(statement);
      const writes = this.#writesExports(statement);
      return bound?.length &&
        bound.every((each) => this.#acceptable(each, mode)) &&
        (!exporting || this.#exportsStable()) &&
        // Where the compiler does not see the exports, the one statement that writes them is the one that is known.
        (!writes || this.#source.statements.filter((other) => this.#writesExports(other)).length === 1)
        ? [[statement.getStart(), statement.end]]
        : [];
    });
    return this.#statements;
  }

  /** Whether an offset is in a reference to a node of a knot that stands where only a reference stands, or in what puts it there. */
  #wires(span: Span, offset: number): boolean {
    return this.#definition(span).references.some((element) => {
      const reference = this.#reference(element);
      if (!reference || !this.#resolvesToKnot(reference)) {
        return false;
      }
      const [start, end] = this.#placed(element);
      return start <= offset && offset < end;
    });
  }

  /**
   * What the call that defines a node holds where a reference is only wiring: its arguments, and the objects and arrays
   * in them, and nothing that runs (a function, a method, an accessor, a call). The characters that open and close
   * those lists are listed with them.
   */
  #definition(span: Span) {
    let found = this.#definitions.get(span);
    if (!found) {
      const references: Node[] = [];
      const delimiters = new Set<number>();
      const { text } = this.#source;
      /** The characters that open, close and separate a list: the elements are between them. */
      const list = (open: number, close: number, elements: readonly Node[]) => {
        delimiters.add(open);
        delimiters.add(close);
        for (const [at, each] of elements.entries()) {
          const next = elements[at + 1];
          const comma = text.indexOf(",", each.end);
          if (next && comma >= 0 && comma < next.getStart()) {
            delimiters.add(comma);
          }
        }
      };
      const element = (node: Node) => {
        if (isIdentifier(node)) {
          references.push(node);
        } else if (isArrayLiteralExpression(node)) {
          list(node.getStart(), node.end - 1, node.elements);
          node.elements.forEach(element);
        } else if (isObjectLiteralExpression(node)) {
          list(node.getStart(), node.end - 1, node.properties);
          for (const property of node.properties) {
            // A key that the type of the object does not declare is no property of what the call defines: `__proto__`
            // puts what it is given in the chain of the object, and any other key is read by what runs.
            if (!this.#declared(node, property)) {
              continue;
            }
            if (isShorthandPropertyAssignment(property)) {
              references.push(property);
            } else if (isPropertyAssignment(property)) {
              if (isIdentifier(property.initializer)) {
                references.push(property);
              } else {
                element(property.initializer);
              }
            }
          }
        }
      };
      const { definition } = span;
      let call: Node | undefined;
      const find = (node: Node) => {
        if (
          definition &&
          node.getStart() === definition.offset &&
          node.end === definition.endOffset &&
          isCallExpression(node)
        ) {
          call = node;
        } else if (!call) {
          node.forEachChild((child) => {
            if (child.getStart() <= (definition?.offset ?? -1) && (definition?.endOffset ?? -1) <= child.end) {
              find(child);
            }
          });
        }
      };
      find(this.#source);
      // The call of an API that is curried is the call of a call: the arguments of both define the node.
      for (let each = call as Node | undefined; each && isCallExpression(each); each = each.expression) {
        list(text.indexOf("(", each.expression.end), each.end - 1, each.arguments);
        each.arguments.forEach(element);
      }
      found = { references, delimiters };
      this.#definitions.set(span, found);
    }
    return found;
  }

  /**
   * Whether a property of an object literal has a key that the type given to the literal by where it stands declares,
   * or is an entry of a record type of it.
   */
  #declared(literal: Node, property: Node) {
    const name = isShorthandPropertyAssignment(property) || isPropertyAssignment(property) ? property.name : undefined;
    if (!name || !(isIdentifier(name) || isStringLiteral(name) || isNumericLiteral(name))) {
      return false;
    }
    return !isPrototypeSetter(property) && this.#inspect().declares(literal, name.text);
  }

  /** The identifier that an element of a list is when it is only a reference: itself, or the value of a plain property. */
  #reference(element: Node): Node | undefined {
    if (isIdentifier(element)) {
      return element;
    }
    if (isShorthandPropertyAssignment(element) && !element.objectAssignmentInitializer) {
      return element.name;
    }
    return isPropertyAssignment(element) &&
      (isIdentifier(element.name) || isStringLiteral(element.name) || isNumericLiteral(element.name)) &&
      isIdentifier(element.initializer)
      ? element.initializer
      : undefined;
  }

  /** The range of an element of a list, the commas beside it and the spaces that set it apart. */
  #placed(element: Node): Range {
    const { text } = this.#source;
    let start = element.getStart();
    let end = element.end;
    const skip = (from: number, step: 1 | -1) => {
      let at = from;
      while (blank.test(text[at] ?? "x")) {
        at += step;
      }
      return at;
    };
    let after = skip(end, 1);
    if (text[after] === ",") {
      after = skip(after + 1, 1);
    }
    end = after;
    let before = skip(start - 1, -1);
    if (text[before] === ",") {
      before = skip(before - 1, -1);
    }
    start = before + 1;
    return [start, end];
  }
}
