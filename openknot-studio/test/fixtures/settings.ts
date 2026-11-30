import { changed, defaultSettings, settingsChangeSchema } from "../../src/settings.ts";
import type { Settings } from "../../src/settings.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** The settings tools of a host whose server keeps the settings of the user in memory. */
export function hostSettings(initial: Settings = defaultSettings) {
  const kept = { settings: initial, calls: [] as { name: string; arguments?: Record<string, unknown> | undefined }[] };
  return {
    kept,
    /** The answer to a call of a settings tool, and nothing for a call of another tool. */
    answer(call: { name: string; arguments?: Record<string, unknown> | undefined }): CallToolResult | undefined {
      if (call.name !== "studio_settings_get" && call.name !== "studio_settings_set") {
        return undefined;
      }
      kept.calls.push(call);
      if (call.name === "studio_settings_set") {
        kept.settings = changed(kept.settings, settingsChangeSchema.parse(call.arguments));
      }
      return { content: [], structuredContent: kept.settings };
    },
  };
}
