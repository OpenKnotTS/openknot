import { versioned } from "../src/index.ts";
import { model } from "@openknot-ts/behavior";
import type { DraftOf, StateOf } from "@openknot-ts/behavior";
const Item = model<{ id: string }>()({ capabilities: [versioned()] });
const draft: DraftOf<typeof Item> = { id: "a" };
const stored: StateOf<typeof Item> = { ...draft, version: 1 };
const version: number = stored.version;
// @ts-expect-error stored state requires version
const invalid: StateOf<typeof Item> = draft;
void [version, invalid];
