import { isMissing } from "./missing.ts";
import { reasonOf } from "./reason.ts";
import { texts } from "./texts/index.ts";
import { readFile } from "node:fs/promises";
import type { z } from "zod";

/** What a read that failed is where there is nothing at its path: nothing. Any other failure is its own. */
export function nothingIfMissing(error: unknown): undefined {
  if (!isMissing(error)) {
    throw error;
  }
}

/** The JSON of a file, or nothing when there is no such file. What is not JSON, or not of the schema, is told with where it is. */
export async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | undefined> {
  const text = await readFile(path, "utf8").catch(nothingIfMissing);
  if (text === undefined) {
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(texts.files.notValid(path, reasonOf(error)));
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    throw new Error(texts.files.notValid(path, parsed.error.message));
  }
  return parsed.data;
}
