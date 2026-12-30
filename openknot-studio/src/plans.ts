import { selectionSchema } from "./application-graph.ts";
import { conformanceSchema } from "./architecture.ts";
import { layerSchema, layerStatusSchema, questionSchema } from "./layers.ts";
import { planKnotSchema } from "./plan-knot.ts";
import { replaceFile } from "./replace-file.ts";
import { studioDirectory } from "./settings-file.ts";
import { texts } from "./texts/index.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

/** A flow that the chat shows on the graph: what it is called, and what is said at each knot that it goes through. */
export const flowSchema = z.strictObject({
  title: z.string().min(1),
  /** A knot by its identity, or by its name when the plan adds it. */
  steps: z.array(z.strictObject({ knot: z.string().min(1), text: z.string().min(1) })).min(1),
});
export type Flow = z.infer<typeof flowSchema>;

export const workSteps = ["wire", "end"] as const;

/** What the workspace has against the plan: what is not as agreed, and what is only told. */
export const comparisonSchema = z.strictObject({
  step: z.enum(workSteps),
  agreed: z.boolean(),
  ...conformanceSchema.pick({ missing: true, tests: true }).shape,
  unexpected: z.array(z.string()),
  conflicts: z.array(z.string()),
  outside: z.array(z.string()),
  guards: z.array(z.string()),
});
export type Comparison = z.infer<typeof comparisonSchema>;

/** The implementation of a plan: where it is written, what was there before it, and the last layer that it goes to. */
const workSchema = z.strictObject({
  directory: z.string(),
  head: z.string(),
  tree: z.string(),
  through: layerSchema,
});

/** What a chat has on the graph: its plan, the flow that it shows, and how far the implementation is. A chat has one. */
export const planRecordSchema = z.strictObject({
  id: z.string(),
  selection: selectionSchema,
  title: z.string(),
  updated: z.string(),
  /** How many times it was written, which tells the page that it has something new to show. */
  revision: z.int().positive(),
  knots: z.array(planKnotSchema),
  questions: z.array(questionSchema),
  layers: z.array(layerStatusSchema),
  /** The flow that the chat shows, and when it showed it: the same flow that is shown again is another showing of it. */
  flow: flowSchema.extend({ shown: z.string() }).optional(),
  work: workSchema.optional(),
  comparison: comparisonSchema.optional(),
  /** The code is as the plan says: what the chat decides next is a new plan. */
  done: z.boolean(),
});
export type PlanRecord = z.infer<typeof planRecordSchema>;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const idPattern = /^[0-9a-f-]{32,36}$/;

/** Whether a path is that of a folder that is there. */
export const isFolder = async (path: string) => !!(await stat(path).catch(missingFile))?.isDirectory();

/** The folder that a chat says that it works in, by its real path: nothing but the chat knows it, whichever host it is in. */
export async function projectRoot(directory: string): Promise<string> {
  if (!isAbsolute(directory) || !(await isFolder(directory))) {
    throw new Error(texts.plans.noFolder(directory));
  }
  return realpath(directory);
}

/** Where Studio keeps the plans of one workspace: in the directory of Studio of the user, by the real path of the workspace. */
const workspaceDirectory = (root: string) => join(studioDirectory(), "chats", sha(root).slice(0, 16));

const missingFile = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
    throw error;
  }
  return undefined;
};

const replaceJson = (path: string, value: unknown) => replaceFile(path, `${JSON.stringify(value)}\n`);

/** What was shown last of a plan, or of a folder with none: the folder, with the plan and the graph that it is at. */
const screenSchema = z.object({
  directory: z.string(),
  planId: z.string().optional(),
  selection: selectionSchema.optional(),
});
export type Screen = z.infer<typeof screenSchema>;

/**
 * The screens are the user's, the one that was written last first: one for each plan, and one for each folder that was read with none.
 * The chats write them and every page reads them, whichever host and server each of them has.
 */
const screensPath = () => join(studioDirectory(), "screens.json");

export async function readScreens(): Promise<Screen[]> {
  const text = await readFile(screensPath(), "utf8").catch(missingFile);
  return text === undefined ? [] : z.array(screenSchema).parse(JSON.parse(text));
}

/** Keep this screen in place of the one that its plan had, or that its folder had with none. */
export async function writeScreen(screen: Screen): Promise<void> {
  const others = (await readScreens()).filter(
    ({ directory, planId }) => directory !== screen.directory || planId !== screen.planId,
  );
  await replaceJson(screensPath(), [screen, ...others]);
}

/** The plans of the chats of one workspace, by its real path, each in a folder of its own. A file appears whole: a reader sees it as it was or as it is. */
export class PlanStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  /** The folder of a plan, which holds what its implementation is compared with too. */
  folder(id: string): string {
    if (!idPattern.test(id)) {
      throw new Error(texts.plans.unknown);
    }
    return join(workspaceDirectory(this.#root), id);
  }

  /** Begin the plan of a chat: it is known by its ID from now on, and has no record until something is decided or shown. */
  async begin(): Promise<string> {
    const id = randomUUID();
    await mkdir(this.folder(id), { recursive: true, mode: 0o700 });
    return id;
  }

  /** Whether there is such a plan, with a record or only begun. */
  async has(id: string): Promise<boolean> {
    return isFolder(this.folder(id));
  }

  async read(id: string): Promise<PlanRecord | undefined> {
    const path = join(this.folder(id), "plan.json");
    const text = await readFile(path, "utf8").catch(missingFile);
    if (text === undefined) {
      return undefined;
    }
    const parsed = planRecordSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      throw new Error(texts.plans.notValid(path, parsed.error.message));
    }
    return parsed.data;
  }

  /** The plans that are not done, the one that was written last first: a chat that has none may go on with one of them. */
  async open(): Promise<PlanRecord[]> {
    return (await this.all()).filter(({ knots, done }) => knots.length && !done);
  }

  /** Every plan that has a decision or a flow, the one that was written last first. */
  async all(): Promise<PlanRecord[]> {
    const ids = (await readdir(workspaceDirectory(this.#root)).catch(missingFile)) ?? [];
    const read = await Promise.allSettled(ids.filter((id) => idPattern.test(id)).map((id) => this.read(id)));
    return read
      .flatMap((one) => (one.status === "fulfilled" && one.value ? [one.value] : []))
      .sort((a, b) => b.updated.localeCompare(a.updated));
  }

  async write(record: Omit<PlanRecord, "revision" | "updated">): Promise<PlanRecord> {
    const before = await this.read(record.id);
    const written = { ...record, revision: (before?.revision ?? 0) + 1, updated: new Date().toISOString() };
    await this.keep(record.id, "plan.json", written);
    return written;
  }

  /** Keep a value beside a plan. What the plans hold is the user's, and no other user's. */
  async keep(id: string, name: string, value: unknown): Promise<void> {
    await replaceJson(join(this.folder(id), name), value);
  }

  async kept(id: string, name: string): Promise<unknown> {
    return JSON.parse(await readFile(join(this.folder(id), name), "utf8"));
  }
}
