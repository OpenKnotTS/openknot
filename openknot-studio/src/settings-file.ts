import { readJson } from "./read-file.ts";
import { inTurn, replaceFile } from "./replace-file.ts";
import { changed, defaultSettings, settingsFileSchema } from "./settings.ts";
import type { Settings, SettingsChange } from "./settings.ts";
import { homedir } from "node:os";
import { join } from "node:path";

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
  return changed(defaultSettings, (await readJson(path, settingsFileSchema)) ?? {});
}

/** The settings with a change, written whole in one step: a reader sees the file as it was or as it is. */
export const writeSettings = (change: SettingsChange, path = settingsPath()): Promise<Settings> =>
  inTurn(path, async () => {
    const settings = changed(await readSettings(path), change);
    await replaceFile(path, `${JSON.stringify(settings, null, 2)}\n`);
    return settings;
  });
