import { z } from "zod";

/** What the user can choose in each row of Appearance. */
export const graphLightThemes = ["light", "blueprint"] as const;
export const graphDarkThemes = ["dark", "blueprint"] as const;
export const codeThemes = ["default"] as const;
export const modes = ["light", "dark"] as const;

export type Mode = (typeof modes)[number];

const appearanceSchema = z.strictObject({
  graphLight: z.enum(graphLightThemes),
  graphDark: z.enum(graphDarkThemes),
  codeLight: z.enum(codeThemes),
  codeDark: z.enum(codeThemes),
  /** Whether the mode is the host's. */
  syncWithHost: z.boolean(),
  /** The mode when the host's is not followed, and when the host does not say its own. */
  mode: z.enum(modes),
});

export const settingsSchema = z.strictObject({ appearance: appearanceSchema });
/** What a change says of the settings: the rows that it changes. */
export const settingsChangeSchema = z.strictObject({ appearance: appearanceSchema.partial() });

export type Settings = z.infer<typeof settingsSchema>;
export type SettingsChange = z.infer<typeof settingsChangeSchema>;

export const defaultSettings: Settings = {
  appearance: {
    graphLight: "light",
    graphDark: "dark",
    codeLight: "default",
    codeDark: "default",
    syncWithHost: true,
    mode: "dark",
  },
};

/** The settings with the rows of a change, each of which replaces its row. */
export const changed = (settings: Settings, change: SettingsChange): Settings => ({
  appearance: Object.assign({}, settings.appearance, change.appearance),
});

/** What the page looks like: the mode, which the host's is when it is followed and says it, and the themes of that mode. */
export function appearanceOf(appearance: Settings["appearance"], hostTheme: Mode | undefined) {
  const mode = appearance.syncWithHost && hostTheme ? hostTheme : appearance.mode;
  return mode === "light"
    ? { mode, graph: appearance.graphLight, code: `${appearance.codeLight}-light` }
    : { mode, graph: appearance.graphDark, code: `${appearance.codeDark}-dark` };
}
