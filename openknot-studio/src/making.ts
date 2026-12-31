import { isScriptSource } from "./analysis-inputs.ts";
import { parseIdentity } from "./identity.ts";
import { isMissing } from "./missing.ts";
import type { PlanKnot } from "./plan-knot.ts";
import { changedSince, textThen } from "./snapshots.ts";
import { isTestFile } from "./test-files.ts";
import { texts } from "./texts/index.ts";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import { z } from "zod";

/**
 * How far a knot is in the step that a plan is implemented in: `waiting` for the chat to come to it, `writing` when its declaration was
 * written a moment ago, and `made` when the step has nothing left to do in it.
 */
const makingSchema = z.enum(["waiting", "writing", "made"]);
export type Making = z.infer<typeof makingSchema>;

/** How far the implementation of a plan is: its step, and each knot of the plan, in their order; none for one of a later layer. */
export const progressSchema = z.strictObject({
  step: z.enum(["wire", "code"]),
  knots: z.array(makingSchema.nullable()),
});
export type Progress = z.infer<typeof progressSchema>;

/** How long a knot is being written after its declaration was, in milliseconds: about what a chat takes to write the next. */
const writingMs = 30_000;

/** The names that a source file declares, each with the text that declares it and when that was written. */
type Declared = ReadonlyMap<string, { text: string; at: number }>;
/** What is read of a changed source file: when it was written, what it declares, and the names whose placeholder it has. */
type Written = { at: number; declares: Declared; left: ReadonlySet<string> };

const unwritten = new RegExp(`${texts.plan.placeholder}([\\w$]+(?:\\.[\\w$]+)*)`, "g");

/** What a source file declares, a type among them since an event is one, by name: the text of each declaration, of all of one name. */
function declarationsOf(file: string, text: string): ReadonlyMap<string, string> {
  const declarations = new Map<string, string>();
  type Declaration = { id: { type: string; name?: string } | null; start: number; end: number };
  const declare = ({ id, start, end }: Declaration) => {
    if (id?.type === "Identifier") {
      declarations.set(id.name!, (declarations.get(id.name!) ?? "") + text.slice(start, end));
    }
  };
  new Visitor({
    VariableDeclarator: declare,
    FunctionDeclaration: declare,
    ClassDeclaration: declare,
    TSInterfaceDeclaration: declare,
    TSTypeAliasDeclaration: declare,
  }).visit(parseSync(file, text).program);
  return declarations;
}

/** A source file as it was written at `at`: a declaration that `before` has as it is was not written then. */
function writtenAt(file: string, at: number, text: string, before?: Declared): Written {
  const declarations = declarationsOf(file, text.replaceAll("\r\n", "\n"));
  const declares = [...declarations].map(([name, own]) => {
    const same = before?.get(name);
    return [name, same?.text === own ? same : { text: own, at }] as const;
  });
  return { at, declares: new Map(declares), left: new Set([...text.matchAll(unwritten)].map(([, name]) => name!)) };
}

/**
 * Tells how far each knot of a plan is from the files of the workspace alone, beside what they were when the implementation started,
 * which `start` keeps (see `snapshot`): whatever chat writes them, in whatever host and with however many subagents, all of them write
 * there. A knot is of the file that has it, and a new one is of the changed file that declares its name. While the knots are wired one
 * is made when its declaration is another, or is gone where the plan removes it; once the wiring is agreed, when its placeholder is
 * gone. A knot that is declared by no name of its own is told by its file. A file is read again only when it was written since. There
 * is nothing to tell when the workspace is gone.
 */
export function makingIn(workspace: string, start: string) {
  let known = new Map<string, Written>();
  const then = new Map<string, Promise<Declared | undefined>>();

  /** What a file declared when the implementation started: nothing when it was not there. */
  function before(file: string) {
    const kept =
      then.get(file) ??
      textThen(start, file).then((text) => (text === undefined ? undefined : writtenAt(file, 0, text).declares));
    then.set(file, kept);
    // What could not be read this time is read again the next.
    kept.catch(() => then.delete(file));
    return kept;
  }

  /** The source files that are not as they were, but those of the tests: what each has now, or nothing for one that is gone. */
  async function changed(): Promise<Map<string, Written | undefined> | undefined> {
    const files = await changedSince(workspace, start);
    if (!files) {
      return undefined;
    }
    const read = await Promise.all(
      files
        .filter((file) => isScriptSource(file) && !isTestFile(file.split("/")))
        .map(async (file) => {
          try {
            const path = join(workspace, file);
            const { mtimeMs: at } = await stat(path);
            const last = known.get(file);
            if (last?.at === at) {
              return [file, last] as const;
            }
            // What was not written a moment ago is not being written, whatever of it changed.
            const earlier = last?.declares ?? (at > Date.now() - writingMs ? await before(file) : undefined);
            return [file, writtenAt(file, at, await readFile(path, "utf8"), earlier)] as const;
          } catch (error) {
            if (isMissing(error)) {
              return [file, undefined] as const;
            }
            throw error;
          }
        }),
    );
    known = new Map(read.flatMap(([file, written]) => (written ? [[file, written]] : [])));
    return new Map(read);
  }

  return async (knots: readonly PlanKnot[], step: Progress["step"]): Promise<Making[] | undefined> => {
    const files = await changed();
    if (!files) {
      return undefined;
    }
    const present = [...files.values()].filter((written) => written !== undefined);
    const since = Date.now() - writingMs;
    return Promise.all(
      knots.map(async ({ status, identity, name, renamed = name }): Promise<Making> => {
        const file = identity === undefined ? undefined : parseIdentity(identity)?.file;
        if (file !== undefined && !files.has(file)) {
          return step === "wire" ? "waiting" : "made";
        }
        const own = file === undefined ? undefined : files.get(file);
        // A declaration that left its file is where it is declared now.
        const holding =
          own && (own.declares.has(renamed) || status === "remove")
            ? [own]
            : present.filter(({ declares }) => declares.has(renamed));
        const waits = async () => {
          if (step === "code") {
            return holding.some(({ left }) => left.has(renamed));
          }
          const was = file === undefined ? undefined : (await before(file))?.get(name)?.text;
          if (status === "remove") {
            return was !== undefined && !!own?.declares.has(name);
          }
          return file !== undefined && was === undefined
            ? false
            : !holding.some(({ declares }) => declares.get(renamed)!.text !== was);
        };
        if (await waits()) {
          return "waiting";
        }
        const written = holding.length || !own ? holding : [own];
        return written.some(({ at, declares }) => (declares.get(renamed)?.at ?? at) > since) ? "writing" : "made";
      }),
    );
  };
}
