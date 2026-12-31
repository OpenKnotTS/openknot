import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Expression, ObjectProperty } from "oxc-parser";
import { parseSync } from "oxc-parser";
import { ModuleKind } from "typescript/unstable/sync";
import type { API } from "typescript/unstable/sync";

/** A configuration of the compiler: its options, the files that it lists, and the configurations that it refers to. */
export type ProjectConfig = {
  path: string;
  options: Record<string, unknown>;
  files: ReadonlySet<string>;
  references: string[];
};

/**
 * Whether the compiler leaves the imports of a module as they are, for a bundler, whatever the package of the module is. It does unless
 * it is told a format: that of CommonJS or of another loader, or those of Node, which the package decides.
 */
export const keepsImports = ({ module = ModuleKind.ESNext }: { module?: ModuleKind }) =>
  (module >= ModuleKind.ES2015 && module <= ModuleKind.ESNext) || module === ModuleKind.Preserve;

const member = (node: Expression | undefined, name: string) =>
  node?.type === "ObjectExpression"
    ? node.properties.find(
        (property): property is ObjectProperty =>
          property.type === "Property" && property.key.type === "Literal" && property.key.value === name,
      )?.value
    : undefined;

/**
 * The configurations that one refers to, which the compiler does not say when it parses it. JSON with comments and trailing commas is
 * an expression of JavaScript, and is read as one.
 */
function referencesOf(config: string): string[] {
  const { program } = parseSync("config.js", `(${readFileSync(config, "utf8")}\n)`, { preserveParens: false });
  const [statement] = program.body;
  const references = statement?.type === "ExpressionStatement" ? member(statement.expression, "references") : undefined;
  return (references?.type === "ArrayExpression" ? references.elements : []).flatMap((element) => {
    const path = element && element.type !== "SpreadElement" ? member(element, "path") : undefined;
    if (path?.type !== "Literal" || typeof path.value !== "string") {
      return [];
    }
    const target = resolve(dirname(config), path.value);
    return target.endsWith(".json") ? target : join(target, "tsconfig.json");
  });
}

/**
 * Find the configuration of a file as the compiler does: the nearest one that lists the file, or that refers to one that does. A file
 * that none lists has none, though one that is imported from a listed file is of the same project: `nearest` is the configuration
 * that such a file most likely has.
 */
export function projectConfigs(
  api: API,
): (file: string) => { listed: ProjectConfig | undefined; nearest: ProjectConfig | undefined } {
  const configs = new Map<string, ProjectConfig | undefined>();
  const read = (path: string): ProjectConfig | undefined => {
    if (!configs.has(path)) {
      const parsed = existsSync(path) ? api.parseConfigFile(path) : undefined;
      configs.set(
        path,
        parsed && { path, options: parsed.options, files: new Set(parsed.fileNames), references: referencesOf(path) },
      );
    }
    return configs.get(path);
  };
  const listing = (path: string, file: string, seen: Set<string>): ProjectConfig | undefined => {
    if (seen.has(path)) {
      return undefined;
    }
    seen.add(path);
    const config = read(path);
    if (!config || config.files.has(file)) {
      return config;
    }
    for (const reference of config.references) {
      const found = listing(reference, file, seen);
      if (found) {
        return found;
      }
    }
    return undefined;
  };
  return (file) => {
    const seen = new Set<string>();
    let nearest: ProjectConfig | undefined;
    for (let dir = dirname(file); ; dir = dirname(dir)) {
      for (const name of ["tsconfig.json", "jsconfig.json"]) {
        const path = join(dir, name);
        const listed = listing(path, file, seen);
        nearest ??= read(path);
        if (listed) {
          return { listed, nearest };
        }
      }
      if (dir === dirname(dir)) {
        return { listed: undefined, nearest };
      }
    }
  };
}
