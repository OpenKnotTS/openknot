import { z } from "zod";

/** What the user can choose in each row of Appearance. */
export const codeThemes = ["default"] as const;
export const modes = ["light", "dark"] as const;
/** Bounds of the font size of the panels in pixels. */
export const panelFontSizeBounds = { min: 10, max: 24 } as const;

export type Mode = (typeof modes)[number];

const appearance = {
  codeLight: z.enum(codeThemes),
  codeDark: z.enum(codeThemes),
  /** Whether the mode is the host's. */
  syncWithHost: z.boolean(),
  /** The mode when the host's is not followed, and when the host does not say its own. */
  mode: z.enum(modes),
  /** The size of the text of the panels beside and over the graph. */
  panelFontSize: z.int().min(panelFontSizeBounds.min).max(panelFontSizeBounds.max),
};

export const settingsSchema = z.strictObject({ appearance: z.strictObject(appearance) });
/** The rows that a file of the settings names: one that it lacks has its default, and what is no row says nothing. */
export const settingsFileSchema = z.object({ appearance: z.object(appearance).partial().optional() });
/** The rows that a change of the settings is of, and no other key. */
export const settingsChangeSchema = z.strictObject({ appearance: z.strictObject(appearance).partial() });

export type Settings = z.infer<typeof settingsSchema>;
export type SettingsChange = z.infer<typeof settingsChangeSchema>;

export const defaultSettings: Settings = {
  appearance: {
    codeLight: "default",
    codeDark: "default",
    syncWithHost: true,
    mode: "dark",
    panelFontSize: 12,
  },
};

/** The settings with the rows of a change, each of which replaces its row. */
export const changed = (settings: Settings, change: z.infer<typeof settingsFileSchema>): Settings => ({
  appearance: Object.assign({}, settings.appearance, change.appearance),
});

/** What the page looks like: the mode, which the host's is when it is followed and says it, and the code theme of that mode. */
export function appearanceOf(appearance: Settings["appearance"], hostTheme: Mode | undefined) {
  const mode = appearance.syncWithHost && hostTheme ? hostTheme : appearance.mode;
  return { mode, code: `${mode === "light" ? appearance.codeLight : appearance.codeDark}-${mode}` };
}
