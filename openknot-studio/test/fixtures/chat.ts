import type { Progress } from "../../src/making.ts";
import type { KeptSelection } from "../../src/plan-analysis.ts";
import type { PlanKnot } from "../../src/plan-knot.ts";
import type { Flow, PlanRecord } from "../../src/plans.ts";
import type { Project } from "../../src/projects.ts";
import type { Opened, Presentation } from "../../src/studio.ts";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** A knot of a plan, as the server tells it to the page. */
export const plannedKnot = (
  name: string,
  status: PlanKnot["status"] = "new",
  description = `${name} does its part.`,
  links: PlanKnot["links"] = [],
  kind = "guard",
): PlanKnot => ({ status, kind, name, description, links });

/** The plan of a chat on the target that the host of the tests has, with what a test says of it. */
export const planOf = (knots: PlanKnot[], more: Partial<PlanRecord> = {}): PlanRecord => ({
  id: "chat-1",
  selection: { applicationId: "static:flow:app.ts" },
  title: "The change",
  updated: "2026-12-05T00:00:00.000Z",
  revision: 1,
  knots,
  questions: [],
  layers: [],
  done: false,
  ...more,
});

/** A flow that the chat shows, as the server keeps it: `shown` tells one showing of it from another. */
export const shownFlow = (title: string, steps: Flow["steps"], shown = title) => ({ title, steps, shown });

/** The folder that the hosts of the tests say that the chat works in. */
export const directory = "/work/shop";

/**
 * What the chats show, for a host whose server tells it to the page: a test shows another plan, or none, with `show`, and another
 * folder or graph, or that no chat has used Studio, with `turn`. A page that is of a plan is told of that plan alone, and one of a
 * folder of what was shown there last.
 */
export function hostChat(plan?: PlanRecord, at: Partial<Presentation> = {}) {
  let progress: Progress | undefined;
  let kept: { current: boolean } & Partial<KeptSelection> = { current: false };
  /** What was shown, the last one first. */
  let shown: Presentation[] = [{ directory, ...at, ...(plan ? { selection: plan.selection, plan } : {}) }];
  const calls: Record<string, unknown>[] = [];
  let projects: Project[] = [];
  const shownFor = ({ directory: folder, planId }: Opened): Presentation | undefined =>
    folder === undefined
      ? shown[0]
      : (shown.find((one) => one.directory === folder && (planId === undefined || one.plan?.id === planId)) ?? {
          directory: folder,
        });
  return {
    /** What the page asked with, each time that it asked. */
    calls,
    /** Told of each change of what the page is answered with. */
    changed: undefined as (() => void) | undefined,
    show(next: PlanRecord | undefined) {
      this.turn({
        directory: shown[0]?.directory ?? directory,
        ...(next ? { selection: next.selection, plan: next } : {}),
      });
    },
    turn(next: Presentation | undefined) {
      shown = next ? [next, ...shown] : [];
      this.changed?.();
    },
    /** The projects that the page may go to: with none said, the folder that is shown is the only one. */
    offer(next: Project[]) {
      projects = next;
      this.changed?.();
    },
    /** How far the implementation is: it is no other thing to show, so the page is told of nothing else. */
    progress(next: Progress | undefined) {
      progress = next;
      this.changed?.();
    },
    /** What the server kept of the workspace: with none said, the workspace was never read. */
    keep(next: { current: boolean } & Partial<KeptSelection>) {
      kept = next;
    },
    /** The answer to the page when it asks what it is to show, and nothing for another tool. */
    answer(call: { name: string; arguments?: Record<string, unknown> | undefined }): CallToolResult | undefined {
      if (call.name === "studio_kept") {
        return { content: [], structuredContent: kept };
      }
      if (call.name !== "studio_presentation") {
        return undefined;
      }
      const asked = call.arguments ?? {};
      calls.push(asked);
      if (projects.length && asked.directory !== undefined && !projects.flat().includes(asked.directory as string)) {
        return { isError: true, content: [{ type: "text", text: `${asked.directory as string} is gone.` }] };
      }
      const now = shownFor(asked);
      const state = JSON.stringify(now ?? null);
      return {
        content: [],
        structuredContent: {
          state,
          ...(state === asked.seen || !now ? {} : { ...now, projects: projects.length ? projects : [[now.directory]] }),
          ...(progress ? { progress } : {}),
        },
      };
    },
  };
}
