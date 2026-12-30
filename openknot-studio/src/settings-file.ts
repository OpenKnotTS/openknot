import { changed, defaultSettings, settingsFileSchema } from "./settings.ts";
import type { Settings, SettingsChange } from "./settings.ts";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The directory of the configuration of the user: `$XDG_CONFIG_HOME`, or where the platform keeps it. */
function configDirectory() {
  const { XDG_CONFIG_HOME, APPDATA } = process.env;
  if (XDG_CONFIG_HOME) {
    return XDG_CONFIG_HOME;
  }
  if (process.platform === "win32" && APPDATA) {
    return APPDATA;
  }
  return process.platform === "darwin" ? join(homedir(), "Library", "Application Support") : join(homedir(), ".config");
}

/** The directory of Studio in the configuration of the user, where what it keeps for the user is: its settings, and the Plans. */
export const studioDirectory = () => join(configDirectory(), "openknot-studio");

export const settingsPath = () => join(studioDirectory(), "settings.json");

/** The settings that are in the file: the defaults for the rows that it lacks, and the defaults when there is no file. */
export async function readSettings(path = settingsPath()): Promise<Settings> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return defaultSettings;
    }
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not JSON: ${(error as Error).message}`);
  }
  const parsed = settingsFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`${path} is not valid settings: ${parsed.error.message}`);
  }
  return changed(defaultSettings, parsed.data);
}

/** The writes of each file, one after the other: what a write reads is what the one before it wrote. */
const writes = new Map<string, Promise<unknown>>();

/** The settings with a change, written whole in one step: a reader sees the file as it was or as it is. */
export function writeSettings(change: SettingsChange, path = settingsPath()): Promise<Settings> {
  const done = (writes.get(path) ?? Promise.resolve()).then(() => replaceSettings(change, path));
  const tail = done.then(
    () => undefined,
    () => undefined,
  );
  writes.set(path, tail);
  void tail.then(() => writes.get(path) === tail && writes.delete(path));
  return done;
}

async function replaceSettings(change: SettingsChange, path: string): Promise<Settings> {
  const settings = changed(await readSettings(path), change);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`);
  await rename(temporary, path);
  return settings;
}
