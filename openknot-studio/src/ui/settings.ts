import { reasonOf } from "../reason.ts";
import {
  appearanceOf,
  changed,
  codeThemes,
  defaultSettings,
  modes,
  panelFontSizeBounds,
  settingsSchema,
} from "../settings.ts";
import type { Settings, SettingsChange } from "../settings.ts";
import { texts } from "../texts/index.ts";
import { closedByEscape } from "./keys.ts";
import { toolError } from "./tool-error.ts";
import type { App } from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

type Appearance = Settings["appearance"];
type Row = { key: "codeLight" | "codeDark" | "mode"; options: readonly (keyof typeof texts.settings.options)[] };

/** The rows of Appearance, in the order that they are shown. */
const rows: Row[] = [
  { key: "codeLight", options: codeThemes },
  { key: "codeDark", options: codeThemes },
  { key: "mode", options: modes },
];

const element = <E extends Element>(selector: string) => document.querySelector<E>(selector)!;

/**
 * The settings of the user: what the dialog shows, what the page looks like for them and for the mode of the host,
 * and the tools of the server that keep them. Without those tools they hold for the session.
 */
export function settingsView(
  app: App,
  hooks: {
    /** The page has another theme: the canvas reads its colours again. */
    redraw(): void;
    /** The line of the settings: an error stays until a later read or save of the settings is a success. */
    report(message: string, error?: boolean): void;
    /** Whether the host calls the tools of the server for the page. */
    tools(): boolean;
  },
) {
  let settings: Settings = defaultSettings;
  const dialog = element<HTMLDialogElement>("#settings");
  const toggle = element<HTMLButtonElement>("#settings-toggle");
  const controls = new Map<keyof Appearance, HTMLSelectElement | HTMLInputElement>();
  /** The row of a setting: what it is called, and the control that changes it. */
  function row(key: keyof Appearance, control: HTMLSelectElement | HTMLInputElement) {
    const label = document.createElement("label");
    label.className = "settings-row";
    label.dataset.setting = control.dataset.setting = key;
    label.append(Object.assign(document.createElement("span"), { textContent: texts.settings[key] }), control);
    return label;
  }
  for (const { key, options } of rows) {
    const select = document.createElement("select");
    select.append(...options.map((option) => new Option(texts.settings.options[option], option)));
    select.onchange = () =>
      change({
        appearance: { [key]: select.value },
      } as SettingsChange);
    element("#settings-rows").append(row(key, select));
    controls.set(key, select);
  }
  const sync = document.createElement("input");
  sync.type = "checkbox";
  sync.setAttribute("role", "switch");
  sync.onchange = () => change({ appearance: { syncWithHost: sync.checked } });
  element("label[data-setting=mode]").before(row("syncWithHost", sync));
  const fontInput = document.createElement("input");
  fontInput.type = "number";
  fontInput.min = String(panelFontSizeBounds.min);
  fontInput.max = String(panelFontSizeBounds.max);
  fontInput.step = "1";
  fontInput.onchange = () => {
    if (!fontInput.validity.valid || fontInput.value === "") {
      fontInput.value = String(settings.appearance.panelFontSize);
      return;
    }
    change({ appearance: { panelFontSize: fontInput.valueAsNumber } });
  };
  element("#settings-rows").append(row("panelFontSize", fontInput));
  controls.set("panelFontSize", fontInput);

  /** The page looks as the settings say, for the mode that the host is in when it is followed. */
  function apply() {
    const { mode, code } = appearanceOf(settings.appearance, app.getHostContext()?.theme);
    document.documentElement.dataset.theme = mode;
    document.documentElement.dataset.code = code;
    document.documentElement.style.setProperty("--panel-font-size", `${settings.appearance.panelFontSize}px`);
    for (const [key, select] of controls) {
      select.value = String(settings.appearance[key]);
    }
    sync.checked = settings.appearance.syncWithHost;
    element("label[data-setting=mode]").toggleAttribute("hidden", settings.appearance.syncWithHost);
    hooks.redraw();
  }

  const kept = (result: CallToolResult) => {
    if (result.isError) {
      throw toolError(result);
    }
    return settingsSchema.parse(result.structuredContent);
  };

  /**
   * The settings that the user picked are the page's own: each change is numbered, and a row that a reply was issued
   * before the change of is not the reply's to say. A reply says only the rows that were not changed after its request.
   */
  let sequence = 0;
  const changedAt = new Map<keyof Appearance, number>();
  function adopt(reply: Settings, issued: number) {
    const rows = Object.keys(reply.appearance).filter((key) => (changedAt.get(key as keyof Appearance) ?? 0) <= issued);
    settings = changed(settings, {
      appearance: Object.fromEntries(rows.map((key) => [key, reply.appearance[key as keyof Appearance]])),
    });
    apply();
  }

  /** The saves go one at a time and in order, each with the rows that its change made. */
  let saving: Promise<void> = Promise.resolve();
  function change(request: SettingsChange) {
    const issued = ++sequence;
    for (const key of Object.keys(request.appearance)) {
      changedAt.set(key as keyof Appearance, issued);
    }
    settings = changed(settings, request);
    apply();
    if (hooks.tools()) {
      saving = saving.then(() => save(request, issued));
    }
  }

  /**
   * The line of the settings tells of the newest request that was made: a reply to an older request than the one that it
   * tells of neither clears it nor takes its place, whatever the order in which the replies come.
   */
  let told = -1;
  function tell(issued: number, problem?: string) {
    if (issued >= told) {
      told = issued;
      hooks.report(problem ?? "", problem !== undefined);
    }
  }

  async function save(request: SettingsChange, issued: number) {
    try {
      adopt(kept(await app.callServerTool({ name: "studio_settings_set", arguments: request })), issued);
    } catch (error) {
      tell(issued, texts.problems.settingsNotSaved(reasonOf(error)));
      return;
    }
    tell(issued);
  }

  /** The settings that the server keeps, which the page shows, but for the rows that the user changed since it asked. */
  async function load() {
    if (!hooks.tools()) {
      return;
    }
    const issued = sequence;
    try {
      adopt(kept(await app.callServerTool({ name: "studio_settings_get" })), issued);
    } catch (error) {
      tell(issued, texts.problems.settingsNotRead(reasonOf(error)));
      return;
    }
    tell(issued);
  }

  function close() {
    dialog.close();
    toggle.setAttribute("aria-expanded", "false");
  }
  /** Close it from the keyboard or from its own button, which gives the focus back to what opened it. */
  function leave() {
    close();
    toggle.focus();
  }
  element<HTMLButtonElement>("#settings-close").onclick = leave;
  toggle.onclick = () => {
    if (dialog.open) {
      close();
      return;
    }
    dialog.show();
    toggle.setAttribute("aria-expanded", "true");
    dialog.querySelector("select")!.focus();
  };
  closedByEscape("settings", { isOpen: () => dialog.open, close: leave });
  document.addEventListener("pointerdown", (event) => {
    if (dialog.open && !dialog.contains(event.target as Node) && !toggle.contains(event.target as Node)) {
      close();
    }
  });

  return { apply, load };
}
