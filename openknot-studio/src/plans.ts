import { selectionSchema } from "./application-graph.ts";
import { layerSchema, layerStatusSchema, questionSchema } from "./layers.ts";
import { codedSchema, planKnotSchema } from "./plan-knot.ts";
import { nothingIfMissing, readJson } from "./read-file.ts";
import { inTurn, replaceFile } from "./replace-file.ts";
import { studioDirectory } from "./settings-file.ts";
import { shortHash } from "./short-hash.ts";
import { texts } from "./texts/index.ts";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

/** A flow that a chat asks for: what it is called, and what is said at each knot that it goes through. */
export const flowSchema = z.strictObject({
  title: z.string().min(1),
  /** A knot by its identity, or by its name when the plan adds it. */
  steps: z.array(z.strictObject({ knot: z.string().min(1), text: z.string().min(1) })).min(1),
});
export type Flow = z.infer<typeof flowSchema>;

export const workSteps = ["wire", "end"] as const;

/**
 * Where an entry of a comparison is, for the page to go there: the knot that it is of, by its identity, or by its name when the plan
 * adds it, and the file that it is in, by its whole path, since the plan may be written in another folder than the page is of, with its line.
 */
const placeSchema = z.strictObject({
  knot: z.string().optional(),
  path: z.string().optional(),
  line: z.int().positive().optional(),
});
export type Place = z.infer<typeof placeSchema>;

/** What the workspace has against the plan: what is not as agreed, and what is only told. */
export const comparisonSchema = z.strictObject({
  step: z.enum(workSteps),
  agreed: z.boolean(),
  missing: z.array(z.string()),
  unexpected: z.array(z.string()),
  conflicts: z.array(z.string()),
  outside: z.array(z.string()),
  guards: z.array(z.string()),
  /** The files of the tests that the change has. */
  tests: z.array(z.string()),
  /** What the analysis could not settle of the code as it is now, and could before the change. */
  problems: z.array(z.string()).optional(),
  /** Where each entry is, by its text: the chat is told the entries, and the page goes to them. */
  places: z.record(z.string(), placeSchema).optional(),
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
  /** What was decided, where the knots have more that follows from it (see `Planned`). */
  decided: z.array(planKnotSchema).optional(),
  coded: codedSchema.optional(),
  questions: z.array(questionSchema),
  layers: z.array(layerStatusSchema),
  /**
   * The flow that the chat shows, with the graph that it is on when that is not the graph of the plan, and when it showed it: the
   * same flow that is shown again is another showing of it.
   */
  flow: flowSchema.extend({ selection: selectionSchema.optional(), shown: z.string() }).optional(),
  work: workSchema.optional(),
  comparison: comparisonSchema.optional(),
  /** The code is as the plan says: what the chat decides next is a new plan. */
  done: z.boolean(),
});
export type PlanRecord = z.infer<typeof planRecordSchema>;

const idPattern = /^[0-9a-f-]{32,36}$/;

/** Whether a path is that of a folder that is there. */
export const isFolder = async (path: string) => !!(await stat(path).catch(nothingIfMissing))?.isDirectory();

/** The folder that a chat says that it works in, by its real path: nothing but the chat knows it, whichever host it is in. */
export async function projectRoot(directory: string): Promise<string> {
  if (!isAbsolute(directory) || !(await isFolder(directory))) {
    throw new Error(texts.plans.noFolder(directory));
  }
  return realpath(directory);
}

/** Where Studio keeps the plans of one workspace: in the directory of Studio of the user, by the real path of the workspace. */
const workspaceDirectory = (root: string) => join(studioDirectory(), "chats", shortHash(root));

const replaceJson = (path: string, value: unknown) => replaceFile(path, `${JSON.stringify(value)}\n`);

/** What is there of several files, by their names, and the names of those that cannot be read: one hides no other. */
async function readEach<T>(names: string[], read: (name: string) => Promise<T | undefined>) {
  const outcomes = await Promise.allSettled(names.map(read));
  return {
    found: outcomes.flatMap((one) => (one.status === "fulfilled" && one.value !== undefined ? [one.value] : [])),
    unread: names.filter((_, at) => outcomes[at]!.status === "rejected"),
  };
}

/** What was shown last of a plan, or of a folder with none: the folder, with the plan and the graph that it is at. */
const screenSchema = z.object({
  directory: z.string(),
  planId: z.string().optional(),
  selection: selectionSchema.optional(),
});
export type Screen = z.infer<typeof screenSchema>;
/** A screen as it is kept, with when it was shown. */
const keptScreenSchema = screenSchema.extend({ shown: z.string() });

/**
 * The screens are the user's: one for each plan, and one for each folder that was read with none, each in a file of its own. The chats
 * write them and every page reads them, whichever host and server each of them has, so no two chats write one file.
 */
const screensDirectory = () => join(studioDirectory(), "screens");
const screenFile = ({ directory, planId }: Pick<Screen, "directory" | "planId">) =>
  `${planId ?? shortHash(directory)}.json`;

const readKept = (file: string) => readJson(join(screensDirectory(), file), keptScreenSchema);

export const readScreen = (of: Pick<Screen, "directory" | "planId">): Promise<Screen | undefined> =>
  readKept(screenFile(of));

/** Every screen, the one that was written last first. One that cannot be read is written again when its plan is shown. */
export async function readScreens(): Promise<Screen[]> {
  const files = (await readdir(screensDirectory()).catch(nothingIfMissing)) ?? [];
  const { found } = await readEach(
    files.filter((file) => file.endsWith(".json")),
    readKept,
  );
  return found.sort((a, b) => b.shown.localeCompare(a.shown));
}

/** Keep this screen in place of the one that its plan had, or that its folder had with none. */
export const writeScreen = (screen: Screen): Promise<void> =>
  replaceJson(join(screensDirectory(), screenFile(screen)), { ...screen, shown: new Date().toISOString() });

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

  #file(id: string): string {
    return join(this.folder(id), "plan.json");
  }

  async read(id: string): Promise<PlanRecord | undefined> {
    return readJson(this.#file(id), planRecordSchema);
  }

  /** The plans that are not done, the one that was written last first: a chat that has none may go on with one of them. */
  async open(): Promise<{ plans: PlanRecord[]; unread: string[] }> {
    const { plans, unread } = await this.all();
    return { plans: plans.filter(({ knots, done }) => knots.length && !done), unread };
  }

  /** Every plan that has a decision or a flow, the one that was written last first, and the IDs of those that cannot be read. */
  async all(): Promise<{ plans: PlanRecord[]; unread: string[] }> {
    const ids = (await readdir(workspaceDirectory(this.#root)).catch(nothingIfMissing)) ?? [];
    const { found, unread } = await readEach(
      ids.filter((id) => idPattern.test(id)),
      (id) => this.read(id),
    );
    return { plans: found.sort((a, b) => b.updated.localeCompare(a.updated)), unread };
  }

  /**
   * Write a plan in place of what was read of it (`from`, nothing for one that had no record). It is refused when the plan was written
   * since, by this server or another: what is written now was made without knowing of that, and would drop it. `beside` puts in place what
   * the plan is kept with, once it is sure that the plan is written.
   */
  write(
    from: PlanRecord | undefined,
    record: Omit<PlanRecord, "revision" | "updated">,
    beside?: () => Promise<void>,
  ): Promise<PlanRecord> {
    const file = this.#file(record.id);
    return inTurn(file, async () => {
      const before = await this.read(record.id);
      if (before?.revision !== from?.revision) {
        throw new Error(texts.plans.changedSince);
      }
      await beside?.();
      const written = { ...record, revision: (before?.revision ?? 0) + 1, updated: new Date().toISOString() };
      await replaceJson(file, written);
      return written;
    });
  }

  /** Keep a value beside a plan. What the plans hold is the user's, and no other user's. */
  async keep(id: string, name: string, value: unknown): Promise<void> {
    await replaceJson(join(this.folder(id), name), value);
  }

  async kept(id: string, name: string): Promise<unknown> {
    return JSON.parse(await readFile(join(this.folder(id), name), "utf8"));
  }
}
