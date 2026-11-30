import type { ChangedPath, Inspection, Span } from "./blueprint-diff.ts";
import { explicitModuleFormat, runtimeResolver, staticImportMode } from "./commonjs-snapshot.ts";
import type { SourceInspection } from "./static-graph.ts";
import { texts } from "./texts/index.ts";
import { realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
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
  const sections = patch.split(/^(?=diff --git )/m).filter(Boolean);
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

/** What holds a character of a node: a node of a card, a node that a card links to, or any other node. */
export type Holder = { key: string; standing: "card" | "wired" | "other"; span: Span };

/** What the coverage of changed characters is asked from. */
export type Coverage = {
  /** The innermost nodes whose declaration has the character at an offset of a file, and what holds it. */
  holders(side: Side, path: string, offset: number): Holder[];
  /** Where the nodes of the cards are on a side. */
  cards(side: Side): Span[];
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

/**
 * What step `d` of the way does to how far each diagonal got (`reach` has the diagonals around its middle); whether it
 * got to the end.
 */
function step(x: Int32Array, y: Int32Array, reach: Int32Array, d: number) {
  const middle = (reach.length - 2) >> 1;
  const n = x.length;
  const m = y.length;
  for (let k = -d; k <= d; k += 2) {
    const lower = reach[middle + k - 1]!;
    const upper = reach[middle + k + 1]!;
    let i = k === -d || (k !== d && lower < upper) ? upper : lower + 1;
    let j = i - k;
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
/**
 * The way that Myers' finds, found from the table of the distances (the number of elements that take two sequences
 * to be one another) instead of by its steps. How far a step of Myers' got on a diagonal is the furthest place of the
 * diagonal that is within the steps, with what is past the ends of the sequences as extra elements that equal nothing;
 * going back from the end by those, as Myers' does, is the way that it goes.
 *
 * The table is as large as the product of the two lengths, and is not kept. Its rows run along the longer sequence,
 * one in each `stride` is kept, and so are the last row and the last column, which is all that what is past the ends
 * needs. The way back reads the table on a diagonal, and next to it, and moves one diagonal at a time: a band of
 * `stride` diagonals to each side of it, for the rows that the diagonal is in, is made again from the row kept before
 * it, and is made again where the way back leaves it. The memory is that of the band and of the rows kept, and the time is
 * the product, and what the band is made again by.
 */
function viaTable(x: Int32Array, y: Int32Array, from: number) {
  const swapped = x.length < y.length;
  const long = swapped ? y : x;
  const short = swapped ? x : y;
  const rows = long.length;
  const columns = short.length;
  const stride = Math.ceil(Math.sqrt(rows)) + 2;
  /** The row `row` of the table, made from the row before it, which is `before`. */
  const advance = (before: Int32Array, row: Int32Array, at: number) => {
    row[0] = at;
    for (let q = 1; q <= columns; q++) {
      row[q] = long[at - 1] === short[q - 1] ? before[q - 1]! : 1 + Math.min(before[q]!, row[q - 1]!);
    }
  };
  const kept: Int32Array[] = [];
  const lastColumn = new Int32Array(rows + 1);
  let current = Int32Array.from({ length: columns + 1 }, (_, q) => q);
  let other = new Int32Array(columns + 1);
  kept.push(current.slice());
  lastColumn[0] = columns;
  for (let at = 1; at <= rows; at++) {
    advance(current, other, at);
    [current, other] = [other, current];
    if (at % stride === 0) {
      kept.push(current.slice());
    }
    lastColumn[at] = current[columns]!;
  }
  const lastRow = current;

  // The band: the rows `[first, end)` of the table, and for each the cells of the diagonals `[low, high]`.
  let first = 0;
  let end = 0;
  let low = 1;
  let high = 0;
  let cells = new Int32Array(0);
  const make = (diagonal: number) => {
    low = diagonal - stride;
    high = diagonal + stride;
    first = Math.max(0, Math.max(0, diagonal) - stride);
    end = Math.min(rows + 1, Math.min(rows, diagonal + columns) + stride + 1);
    cells = new Int32Array((end - first) * (high - low + 1));
    let at = Math.floor(first / stride) * stride;
    let row = kept[at / stride]!.slice();
    let next = new Int32Array(columns + 1);
    for (;;) {
      if (at >= first) {
        for (let each = low; each <= high; each++) {
          const q = at - each;
          if (q >= 0 && q <= columns) {
            cells[(at - first) * (high - low + 1) + each - low] = row[q]!;
          }
        }
      }
      if (at + 1 >= end) {
        break;
      }
      advance(row, next, ++at);
      [row, next] = [next, row];
    }
  };
  /** Have the band made for a diagonal, where it is not. */
  const near = (diagonal: number) => {
    const top = Math.max(0, diagonal);
    const bottom = Math.min(rows, diagonal + columns);
    if (top <= bottom && !(diagonal >= low && diagonal <= high && top >= first && bottom < end)) {
      make(diagonal);
    }
  };
  /** The distance at a place of the table, which has the extra elements past its ends. */
  const distance = (i: number, j: number) => {
    const [p, q] = swapped ? [j, i] : [i, j];
    if (p > rows || q > columns) {
      return p > rows
        ? q > columns
          ? lastRow[columns]! + (p - rows) + (q - columns)
          : lastRow[q]! + (p - rows)
        : lastColumn[p]! + (q - columns);
    }
    return cells[(p - first) * (high - low + 1) + (p - q) - low]!;
  };
  const n = x.length;
  const m = y.length;
  /** How far along the first sequence the furthest place of a diagonal that is within `d` steps is. */
  const reach = (d: number, k: number) => {
    near(swapped ? -k : k);
    let lower = Math.max(0, k);
    let upper = n + m + d + Math.abs(k);
    while (lower < upper) {
      const middle = (lower + upper + 1) >> 1;
      if (distance(middle, middle - k) <= d) {
        lower = middle;
      } else {
        upper = middle - 1;
      }
    }
    return lower;
  };
  const removed: number[] = [];
  const inserted: number[] = [];
  let i = n;
  let j = m;
  for (let d = lastRow[columns]!; d > 0; d--) {
    const k = i - j;
    const down = k === -d || (k !== d && reach(d - 1, k - 1) < reach(d - 1, k + 1));
    const previous = down ? k + 1 : k - 1;
    i = reach(d - 1, previous);
    j = i - previous;
    if (down) {
      inserted.push(from + j);
    } else {
      removed.push(from + i);
    }
  }
  return { removed, inserted };
}

/**
 * The positions of what two sequences do not share: what is taken out of the first and what is put into the second,
 * by the shortest way from one to the other (Myers), after the part that they begin and end with together. The way back
 * from the end needs how far each step got, which is too much to keep for a long way: it is kept every `stride` steps,
 * and the steps between are done again where the way back needs them.
 */
const stride = 256;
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
  // A way that is long because one is much longer than the other is found from the table of the distances, whose time
  // is about the product of the two (and what the band is made again by); Myers' way costs about the square of the
  // difference at the least.
  const longer = Math.max(x.length, y.length);
  const shorter = Math.min(x.length, y.length);
  if (
    longer * shorter + (longer + shorter) * (3 * shorter + shorter ** 2 / Math.sqrt(longer)) <
    (longer - shorter) ** 2
  ) {
    return viaTable(x, y, from);
  }
  const max = x.length + y.length;
  const at = (k: number) => k + max;
  /** What step `d` does to how far each diagonal got; whether it got to the end. */
  const reach = new Int32Array(2 * max + 2);
  // What `reach` is before step `d`, for the diagonals that `d - 1` differences reach, every `stride` steps.
  const kept: Int32Array[] = [];
  let found = 0;
  for (let d = 0; ; d++) {
    if (d % stride === 0) {
      kept.push(reach.slice(at(-d), at(d) + 1));
    }
    if (step(x, y, reach, d)) {
      found = d;
      break;
    }
  }
  let i = x.length;
  let j = y.length;
  for (let segment = Math.floor(found / stride); segment >= 0; segment--) {
    const first = segment * stride;
    const last = Math.min(found, first + stride - 1);
    reach.fill(0);
    reach.set(kept[segment]!, at(-first));
    const trace: Int32Array[] = [];
    for (let d = first; d <= last; d++) {
      trace.push(reach.slice(at(-d), at(d) + 1));
      if (d < last) {
        step(x, y, reach, d);
      }
    }
    for (let d = last; d >= Math.max(first, 1); d--) {
      const before = trace[d - first]!;
      const k = i - j;
      const down = k === -d || (k !== d && before[k - 1 + d]! < before[k + 1 + d]!);
      const previous = down ? k + 1 : k - 1;
      i = before[previous + d]!;
      j = i - previous;
      // One step: along the second sequence puts an element in, along the first takes one out.
      if (down) {
        inserted.push(from + j);
      } else {
        removed.push(from + i);
      }
    }
  }
  return { removed, inserted };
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
    const written = !!base && !!preview && treeKey(base) === treeKey(preview);
    const kept = (source: SourceFile | undefined) =>
      source ? tokens(source).filter(({ kind }) => !(written && spacing.has(kind))) : [];
    const before = kept(base);
    const after = kept(preview);
    const { removed, inserted } = difference(
      before.map(({ key }) => key),
      after.map(({ key }) => key),
    );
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
 * The changed lines that no card covers. Each changed character is judged by itself. It is covered when it is in the
 * declaration of a node of a card. Otherwise it is read from the syntax tree of its file, where each name is what the
 * compiler binds it to, and a construct covers it only when each part of it is of a form that does nothing besides put
 * a node of a card in its place:
 *
 * - in a node that a card links to: a reference to a node of a card that is an element of an array, the value of a
 *   property, or an argument of the call that defines the node, where those are the arguments and the objects and
 *   arrays in them, with its key, its colon and the commas that set it apart;
 * - at the module level: an `import`, an `export { … }` or an `export default name` of a module, or a
 *   `const … = require("…")` or an `exports.name = name` / `module.exports = { name }` statement of a CommonJS file,
 *   where each name that it binds is a node of a card, or is used by the code of one and comes from a package.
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

/**
 * The names that the code of a file refers to, as the compiler binds them: an identifier that is not where it is
 * declared, and not the name of a property. A name of a global is one, as is one that is imported.
 */
export function referencedNames(inspect: SourceInspection, source: SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: Node) => {
    const { parent } = node;
    if (
      isIdentifier(node) &&
      !(isPropertyAccessExpression(parent) && parent.name === node) &&
      !(isPropertyAssignment(parent) && parent.name === node) &&
      !inspect
        .binding(node)
        .declared.some((declaration) => declaration.getStart() <= node.getStart() && node.end <= declaration.end)
    ) {
      names.add(node.text);
    }
    node.forEachChild(visit);
  };
  visit(source);
  return names;
}

type Range = [start: number, end: number];
/** What a statement is made of, to be judged: the names that it binds, and the module that each is taken from. */
type Bound = { name: Node; from?: Node };
/** A side of a file, and the exports that the compiler sees in it. */
type SideView = { side: Side; exports: ReturnType<SourceInspection["exports"]> };
const resolve = runtimeResolver();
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

/** A source file of a side, as the compiler parsed it, and what in it a card covers. */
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
    this.#format = explicitModuleFormat(source.fileName) ?? (source.externalModuleIndicator ? "module" : "commonjs");
  }

  /** Whether the character at an offset is covered. */
  covers(offset: number): boolean {
    if (this.#captors().some(([start, end]) => start <= offset && offset < end)) {
      return false;
    }
    const holders = this.#world.holders(this.#side, this.#path, offset);
    if (holders.length > 0 && holders.every(({ standing }) => standing === "card")) {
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

  /** Whether a character that is no space is covered, in a node that a card links to or at the module level. */
  #solid(offset: number): boolean {
    const holders = this.#world.holders(this.#side, this.#path, offset);
    if (holders.length > 0 && holders.every(({ standing }) => standing === "card")) {
      return true;
    }
    if (!holders.every(({ standing }) => standing !== "other")) {
      return false;
    }
    return holders.length ? holders.some(({ span }) => this.#wires(span, offset)) : this.#insideModules(offset);
  }

  #key(declaration: Node) {
    return `${declaration.getSourceFile().fileName}\0${declaration.getStart()}`;
  }

  /** Whether a declaration is in the declaration of a node of a card, of a side. */
  #isCard(declaration: Node, side: Side = this.#side) {
    const { root } = this.#world.inspection(side);
    const path = relative(root, declaration.getSourceFile().fileName);
    const at = declaration.getStart();
    return this.#world.cards(side).some((span) => span.path === path && span.startOffset <= at && at < span.endOffset);
  }

  #inspect() {
    return this.#world.inspection(this.#side).inspect;
  }

  /** The declarations of nodes of cards that an identifier is bound to. */
  #cardsOf(identifier: Node) {
    return this.#inspect()
      .binding(identifier)
      .resolved.filter((node) => this.#isCard(node));
  }

  #resolvesToCard(identifier: Node) {
    return this.#cardsOf(identifier).length > 0;
  }

  /** The keys of the declarations that the code of the nodes of the cards in this file uses. */
  #usedByCards() {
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
      for (const span of this.#world.cards(this.#side)) {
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
    const found = resolve(this.#source.fileName, specifier.text, mode);
    if (found === undefined) {
      return false;
    }
    const real = realpathSync(found);
    for (const root of this.#world.inspection(this.#side).workspace) {
      const inside = relative(realpathSync(root), real);
      if (!inside.startsWith("..") && !isAbsolute(inside)) {
        return inside.split(sep).includes("node_modules");
      }
    }
    return true;
  }

  /** Whether a specifier is resolved, as Node resolves it from this file, to a file. */
  #leadsTo(specifier: Node, mode: "import" | "require", file: string) {
    const found = isStringLiteral(specifier) ? resolve(this.#source.fileName, specifier.text, mode) : undefined;
    return found !== undefined && realpathSync(found) === realpathSync(file);
  }

  /**
   * A binding is acceptable when it is a node of a card and the specifier that it is taken from leads to the file that
   * declares the node (a module that re-exports it runs its own code first), or when it is used by the code of a node of
   * a card and is taken from a package.
   */
  #acceptable({ name, from }: Bound, mode: "import" | "require") {
    const cards = this.#cardsOf(name);
    if (cards.length) {
      return !from || cards.some((node) => this.#leadsTo(from, mode, node.getSourceFile().fileName));
    }
    const { declared } = this.#inspect().binding(name);
    return !!from && this.#package(from, mode) && declared.some((node) => this.#usedByCards().has(this.#key(node)));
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
        if (
          !initializer ||
          !isCallExpression(initializer) ||
          !isIdentifier(initializer.expression) ||
          initializer.expression.text !== "require" ||
          initializer.arguments.length !== 1 ||
          !isStringLiteral(initializer.arguments[0]!)
        ) {
          return undefined;
        }
        const from = initializer.arguments[0];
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
      const exports = (node: Node): boolean =>
        (isIdentifier(node) && node.text === "exports") ||
        (isPropertyAccessExpression(node) &&
          isIdentifier(node.expression) &&
          node.expression.text === "module" &&
          node.name.text === "exports");
      const whole =
        isPropertyAccessExpression(left) &&
        isIdentifier(left.expression) &&
        left.expression.text === "module" &&
        left.name.text === "exports";
      const member = isPropertyAccessExpression(left) && exports(left.expression);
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
    const inside = relative(this.#world.inspection(side).root, file);
    return inside.startsWith("..") || isAbsolute(inside) ? file : inside;
  }

  /**
   * What a declaration says another is, where it only says that: the module that it takes the name from (as Node
   * resolves it, else as it is written) and the name that it has there, for an import, a re-export and a `require`.
   */
  #origin(declaration: Node, side: Side): string | undefined {
    let specifier: Node | undefined;
    let name: string | undefined;
    let mode: "import" | "require" = "import";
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
      const call = (declaring(SyntaxKind.VariableDeclaration) as { initializer?: Node }).initializer;
      if (call && isCallExpression(call) && isIdentifier(call.expression) && call.expression.text === "require") {
        specifier = call.arguments[0];
        name = (declaration.propertyName ?? declaration.name)?.getText();
        mode = "require";
      }
    }
    if (!specifier || !isStringLiteral(specifier) || name === undefined) {
      return undefined;
    }
    const found = resolve(declaration.getSourceFile().fileName, specifier.text, mode);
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
      : `${where}\0${this.#isCard(declaration, side) ? "card" : declaration.kind}\0${(declaration as Node & { name?: Node }).name?.getText() ?? ""}`;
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
   * nodes of cards: a name that is a node of a card on the base side may change or go, and a name that is new is a node
   * of a card. What an `export *`, a rename, a duplicate or any other form of export makes of a name is the compiler's.
   */
  #exportsStable() {
    this.#stable ??= (() => {
      const [before, after] = this.#sides();
      const cards = (view: SideView, found: Node[]) => found.every((node) => this.#isCard(node, view.side));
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
          ? cards(after, is!)
          : !is
            ? cards(before, was)
            : same || (cards(before, was) && cards(after, is));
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
    let found = identifiers.get(source);
    if (!found) {
      found = new Map();
      const visit = (node: Node) => {
        if (isIdentifier(node)) {
          found!.set(node.text, [...(found!.get(node.text) ?? []), node]);
        }
        node.forEachChild(visit);
      };
      visit(source);
      identifiers.set(source, found);
    }
    return found;
  }

  /**
   * What the references to a name resolve to, outside the nodes of cards, in a side of this file: the declarations by
   * their identities. A reference is not the place that declares its name.
   */
  #resolutions(side: Side, source: SourceFile | undefined, name: string) {
    const found = new Map<string, Node[]>();
    if (!source) {
      return found;
    }
    const { root, inspect } = this.#world.inspection(side);
    const path = relative(root, source.fileName);
    const cards = this.#world.cards(side).filter((span) => span.path === path);
    for (const identifier of this.#identifiers(source).get(name) ?? []) {
      const at = identifier.getStart();
      if (cards.some((span) => span.startOffset <= at && at < span.endOffset)) {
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
        found.set(identity, [
          ...(found.get(identity) ?? []),
          ...declared.filter((node) => node.getSourceFile() === source),
        ]);
      }
      if (!bound.length) {
        found.set("", []);
      }
    }
    return found;
  }

  /**
   * The declarations of this side of the file that take references from what they were bound to on the other side. A
   * name that the code of no card refers to, on both sides, must mean on the two the same declaration: where it
   * does not, what declares it on the side that is not as it was (an import, a node of a card, anything) is what
   * changes the meaning of the code that no card is of.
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
      (isIdentifier(node) &&
        (node.text === "exports" || node.text === "module") &&
        !this.#inspect()
          .binding(node)
          .declared.some((declaration) => this.#inspect().inWorkspace(declaration))) ||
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
          ? staticImportMode(this.#source.fileName)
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

  /** Whether an offset is in a reference to a node of a card that stands where only a reference stands, or in what puts it there. */
  #wires(span: Span, offset: number): boolean {
    return this.#definition(span).references.some((element) => {
      const reference = this.#reference(element);
      if (!reference || !this.#resolvesToCard(reference)) {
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
    // ECMAScript, `__proto__` Property Names in Object Initializers: `__proto__: value` sets the prototype and creates no property.
    if (isPropertyAssignment(property) && !isNumericLiteral(name) && name.text === "__proto__") {
      return false;
    }
    return this.#inspect().declares(literal, name.text);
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
