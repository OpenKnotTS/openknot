import { capability, model, success } from "../src/index.ts";
import type { DraftOf, StateOf } from "../src/index.ts";
import { z } from "zod";
const stamp = capability<{ revision: number }>()({ name: "stamp", fields: ["revision"] });
const Item = model({
  invariants: z.object({ name: z.string() }),
  capabilities: [stamp],
  mutations: { create: () => success({ name: "x" }) },
});
const draft: DraftOf<typeof Item> = { name: "x" };
const stored: StateOf<typeof Item> = { ...draft, revision: 1 };
const revision: number = stored.revision;
void revision;
// @ts-expect-error stored state requires capability fields
const invalid: StateOf<typeof Item> = { name: "x" };
void invalid;
