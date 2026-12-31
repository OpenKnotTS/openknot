import type { Inputs } from "./analysis-inputs.ts";
import { isMissing } from "./missing.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Comment } from "oxc-parser";
import { parseSync } from "oxc-parser";

const uriScheme = /^[a-z][a-z0-9+.-]*:/i;
const escapePath = (path: string) => path.replaceAll("#", "%23").replaceAll("?", "%3F");

/** TypeScript emits basenames verbatim, including a colon in the first path segment. */
function emittedPath(reference: string, extension: RegExp): string {
  return uriScheme.test(reference) && !/[/\\]/.test(reference) && extension.test(reference)
    ? `./${reference}`
    : reference;
}

function localFilePath(reference: string, base?: URL): string | undefined {
  if (!base && !/^file:\//i.test(reference)) {
    return undefined;
  }
  try {
    const url = new URL(reference, base);
    if (url.protocol === "file:" && !url.host && !url.search && !url.hash) {
      const path = fileURLToPath(url);
      return path.includes("\0") ? undefined : path;
    }
  } catch (error) {
    // A malformed file URI does not identify a source path.
    if (!(error instanceof TypeError)) {
      throw error;
    }
  }
  return undefined;
}

function relativeSourcePath(directory: string, reference: string): string | undefined {
  const literal = resolve(directory, reference);
  // TypeScript writes literal relative paths. Other producers can emit URI-encoded paths.
  return existsSync(literal) ? literal : localFilePath(escapePath(reference), pathToFileURL(directory + "/"));
}

/** Resolve a source path relative to the map or its local source root. */
export function sourceMapPath(mapFile: string, sourceRoot: string, source: string): string | undefined {
  source = emittedPath(source, /\.[cm]?tsx?$/);
  if (uriScheme.test(source)) {
    return localFilePath(source);
  }
  const root = uriScheme.test(sourceRoot)
    ? localFilePath(sourceRoot)
    : relativeSourcePath(dirname(mapFile), sourceRoot || ".");
  return root === undefined ? undefined : relativeSourcePath(root, source);
}

type MapData = { sources: string[]; sourceRoot: string };

/**
 * The one TypeScript module that a map says its generated file came from. The map only locates the module:
 * what the module declares is read from the module itself, whatever it looked like when the map was written.
 */
export function mappedSourceFile(mapFile: string, data: MapData): string | undefined {
  if (data.sources.length !== 1) {
    return undefined;
  }
  const file = sourceMapPath(mapFile, data.sourceRoot, data.sources[0]!);
  return file && /\.[cm]?tsx?$/.test(file) ? file : undefined;
}

function readFileIfPresent(file: string, inputs: Inputs | undefined) {
  inputs?.seek(file);
  try {
    return statSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, "utf8") : undefined;
  } catch (error) {
    // The file or one of its parent directories can change between stat and read.
    if (isMissing(error) || (error as NodeJS.ErrnoException).code === "EISDIR") {
      return undefined;
    }
    throw error;
  }
}

function mapData(text: string): MapData | undefined {
  try {
    const data: unknown = JSON.parse(text);
    if (data && typeof data === "object" && "sources" in data && Array.isArray(data.sources)) {
      const sourceRoot = ("sourceRoot" in data ? data.sourceRoot : undefined) ?? "";
      if (typeof sourceRoot === "string" && data.sources.every((source) => typeof source === "string")) {
        return { sources: data.sources, sourceRoot };
      }
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return undefined;
}

function readSourceMap(generated: string, reference: string, inputs: Inputs | undefined) {
  const inline = /^data:application\/json(?:;charset=[^;,]+)?;base64,(.+)$/i.exec(reference);
  const url = emittedPath(reference, /\.map$/);
  const mapFile = inline
    ? generated
    : uriScheme.test(url)
      ? localFilePath(url)
      : url.startsWith("/")
        ? undefined
        : localFilePath(escapePath(url), pathToFileURL(generated));
  if (mapFile === undefined) {
    return undefined;
  }
  const text = inline ? Buffer.from(inline[1]!, "base64").toString("utf8") : readFileIfPresent(mapFile, inputs);
  const data = text === undefined ? undefined : mapData(text);
  return data && { mapFile, data };
}

/** Read a generated module, and distinguish absent maps from maps that cannot establish a source. What is read is added to `inputs`. */
export function readGeneratedModule(generated: string, text?: string, inputs?: Inputs) {
  const code = text ?? readFileIfPresent(generated, inputs);
  if (code === undefined) {
    return undefined;
  }
  const parsed = parseSync(generated, code);
  const url = sourceMapUrl(code, parsed.comments);
  const map = url && !parsed.errors.length ? readSourceMap(generated, url, inputs) : undefined;
  return { parsed, hasMap: url !== undefined, map };
}

/** The source map comment that ends the module: a real comment token, never text inside a literal. */
function sourceMapUrl(source: string, comments: readonly Comment[]): string | undefined {
  const last = comments.at(-1);
  const url = last?.type === "Line" ? /^[#@] sourceMappingURL=(\S+)\s*$/.exec(last.value)?.[1] : undefined;
  return last && !source.slice(last.end).trim() ? url : undefined;
}

/** Read each generated module once. */
export function generatedModules(inputs?: Inputs) {
  const modules = new Map<string, ReturnType<typeof readGeneratedModule>>();
  return (generated: string, text?: string) => {
    if (!modules.has(generated)) {
      modules.set(generated, readGeneratedModule(generated, text, inputs));
    }
    return modules.get(generated);
  };
}
