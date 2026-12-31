import type { Progress } from "../making.ts";
import type { Project } from "../projects.ts";
import { reasonOf } from "../reason.ts";
import type { Opened, Presentation } from "../studio.ts";
import { texts } from "../texts/index.ts";
import { toolError } from "./tool-error.ts";
import type { App } from "@modelcontextprotocol/ext-apps";

/** How often the page asks what it is to show, in milliseconds: the server has no way to tell a page by itself. */
const interval = 1500;

/** What the page is told to show, and the projects that the user may have it go to instead. */
export type Presented = Presentation & { projects: Project[] };

/**
 * What the page shows, which it follows: that of the plan that it was opened for, as the host gave it the answer of the call that
 * opened it. Studio keeps it where every server of the user finds it, so it is the same in whichever host and server the chat goes on.
 * `changed` is told of each change, also while the page still goes to the one before, and of the first answer whatever it is. How far
 * the implementation is changes much more often, and is told by itself with `progressed`: it takes the page nowhere.
 */
export function followPlan(
  app: App,
  opened: Opened,
  {
    changed,
    progressed,
    report,
  }: {
    changed(shown: Presented | undefined): Promise<void>;
    progressed(progress: Progress | undefined): void;
    report(message: string, error?: boolean): void;
  },
) {
  let followed = opened;
  let seen: string | undefined;
  let failed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let reading: Promise<void> | undefined;
  /** What was asked of the folder that the user chose last: the answer of one that was chosen before it is not followed. */
  let going: ReturnType<typeof ask> | undefined;

  async function ask(of: Opened) {
    const result = await app.callServerTool({
      name: "studio_presentation",
      arguments: { ...of, ...(seen === undefined ? {} : { seen }) },
    });
    if (result.isError) {
      throw toolError(result);
    }
    return result.structuredContent as { state: string } & Partial<Presented>;
  }
  const fail = (error: unknown) => {
    failed = true;
    report(texts.problems.chatNotRead(reasonOf(error)), true);
  };

  function show({ state, directory, projects = [], ...at }: { state: string } & Partial<Presented>) {
    if (failed) {
      failed = false;
      report("");
    }
    if (state === seen) {
      progressed(at.progress);
      return;
    }
    seen = state;
    // The graph of a folder may be long in coming, and the user may go to another folder meanwhile.
    void changed(directory === undefined ? undefined : { directory, projects, ...at }).catch(fail);
  }

  async function read() {
    const of = followed;
    try {
      const answer = await ask(of);
      if (!stopped && of === followed) {
        show(answer);
      }
    } catch (error) {
      if (of === followed) {
        fail(error);
      }
    }
  }

  function next() {
    clearTimeout(timer);
    reading ??= read().finally(() => {
      reading = undefined;
      if (!stopped && !document.hidden) {
        timer = setTimeout(next, interval);
      }
    });
    return reading;
  }
  const visible = () => {
    if (!document.hidden) {
      void next();
    }
  };
  document.addEventListener("visibilitychange", visible);

  return {
    /** Ask now, as the page does by itself from then on. */
    now: next,
    /** The user has the page go to a folder, and it follows that one: its own plan when the folder is that of it. It fails for one that is gone. */
    async goTo(directory: string) {
      const of = directory === opened.directory ? opened : { directory };
      const asked = ask(of);
      going = asked;
      const answer = await asked.catch((error: unknown) => {
        if (going === asked) {
          throw error;
        }
      });
      if (answer && going === asked) {
        followed = of;
        show(answer);
      }
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    },
  };
}
