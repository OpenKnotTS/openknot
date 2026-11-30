import { readFileSync } from "node:fs";

/** A `package.json` that cannot be read as the JSON object of a manifest. The workspace has something that Studio cannot go on without. */
class ManifestError extends Error {}

const missing = new Set(["ENOENT", "ENOTDIR"]);

/**
 * The manifest in a file: nothing where there is no such file, and an error that names the file for any other failure
 * (a file that cannot be read, or that is no JSON object).
 */
export function readManifest(file: string): Record<string, any> | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (missing.has((error as NodeJS.ErrnoException).code ?? "")) {
      return undefined;
    }
    throw error;
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ManifestError(`${file} is not valid JSON: ${error.message}`, { cause: error });
    }
    throw error;
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    throw new ManifestError(`${file} is not a JSON object.`);
  }
  return manifest;
}
