import type { Selection } from "./application-graph.ts";
import { hasResultingNode } from "./architecture.ts";
import type { Architecture, ArchitectureKnot } from "./architecture.ts";
import { layerOf, layersOf } from "./layers.ts";
import type { LayerStatus, Question } from "./layers.ts";
import { makingIn } from "./making.ts";
import type { Progress } from "./making.ts";
import { analyseInChild, diffInChild, graphInChild } from "./plan-analysis.ts";
import type { Analysis } from "./plan-analysis.ts";
import { decide, graphLines, planContext, resolveStored, validatePlan } from "./plan.ts";
import type { Decision, PlanContext } from "./plan.ts";
import { PlanStore, projectRoot, readScreens, writeScreen } from "./plans.ts";
import type { Comparison, Flow, PlanRecord, Screen } from "./plans.ts";
import { projectsOf } from "./projects.ts";
import type { Project } from "./projects.ts";
import { relationRules } from "./relations.ts";
import { snapshot, withChanges } from "./snapshots.ts";
import { texts } from "./texts/index.ts";
import { planLayerOf, planLayers } from "./ui/categories.ts";
import type { Layer } from "./ui/categories.ts";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

/** What a tool is of: the folder that the chat works in, its plan once it has one, and the graph when it is not that of the plan. */
export type Subject = { directory: string } & { [Name in "planId" | keyof Selection]?: string | undefined };
/** What the page shows: a folder, the graph that it is at when a chat named one, and the plan of that chat with how far it is. */
export type Presentation = Omit<Screen, "planId"> & { plan?: PlanRecord; progress?: Progress };
/** What a page is of, as the call that opened it was answered: a plan, a folder when no chat opened it, or neither. */
export type Opened = { directory?: string | undefined; planId?: string | undefined };
type OfPlan = { directory: string; planId: string };

/** A graph that a plan is made on, with the plan as it stands in it. */
type Standing = {
  root: string;
  plans: PlanStore;
  id: string;
  record: PlanRecord | undefined;
  selection: Selection;
  context: PlanContext;
  head: PlanRecord["knots"];
};

const baseline = "baseline.json";
/** Where a plan keeps what the workspace was when its implementation started. */
const startOf = (plans: PlanStore, id: string) => join(plans.folder(id), "git");
const last = planLayers.at(-1)!;

/**
 * What the chat does on the graph of a workspace: it reads it, plans on it, shows a flow of it, and has the code compared with the
 * plan. A chat says where it works and which plan is its own.
 */
export class Studio {
  /** What reads how far the plan that is shown is: it knows what it read before. */
  #making: { of: string; read: ReturnType<typeof makingIn> } | undefined;

  /** The record of a plan, or nothing when the plan was only begun. */
  async #record(plans: PlanStore, planId: string): Promise<PlanRecord | undefined> {
    if (!(await plans.has(planId))) {
      throw new Error(texts.plans.unknown);
    }
    return plans.read(planId);
  }

  async #planned({ directory, planId }: OfPlan): Promise<{ root: string; plans: PlanStore; record: PlanRecord }> {
    const root = await projectRoot(directory);
    const plans = new PlanStore(root);
    const record = await this.#record(plans, planId);
    if (!record?.knots.length) {
      throw new Error(texts.plans.none);
    }
    return { root, plans, record };
  }

  /** The selection that a tool is of: the one that it names, or that of the plan, or the only one that there is. */
  async #selection(
    root: string,
    { applicationId, container }: Subject,
    record: PlanRecord | undefined,
    signal: AbortSignal,
  ): Promise<Selection> {
    if (applicationId !== undefined) {
      return { applicationId, ...(container === undefined ? {} : { container }) };
    }
    if (record) {
      return container === undefined ? record.selection : { ...record.selection, container };
    }
    const { applications } = (await graphInChild(root, undefined, signal)).structuredContent;
    const [only, other] = applications;
    if (!only || other) {
      throw new Error(texts.plans.choose(applications));
    }
    return { applicationId: only.id, ...(container === undefined ? {} : { container }) };
  }

  /** Once a plan is being implemented it stands on the graph that was there before, and not on what is half written. */
  async #analysis(
    root: string,
    plans: PlanStore,
    record: PlanRecord | undefined,
    selection: Selection,
    signal: AbortSignal,
  ): Promise<Analysis> {
    return record?.work
      ? ((await plans.kept(record.id, baseline)) as Analysis)
      : analyseInChild(root, selection, signal);
  }

  async #standing(subject: Subject, signal: AbortSignal): Promise<Standing> {
    const root = await projectRoot(subject.directory);
    const plans = new PlanStore(root);
    const found = subject.planId === undefined ? undefined : await this.#record(plans, subject.planId);
    // What is decided after a plan is done is another plan of the chat.
    const record = found?.done ? undefined : found;
    const selection = record?.work ? record.selection : await this.#selection(root, subject, found, signal);
    const { graph, references } = await this.#analysis(root, plans, record, selection, signal);
    const context = planContext(graph, references);
    return {
      root,
      plans,
      id: subject.planId ?? randomUUID(),
      record,
      selection,
      context,
      head: resolveStored(context, record?.knots ?? []),
    };
  }

  /** The graph as the chat reads it, with the plan in it. */
  async read(subject: Subject & { around?: string[] | undefined }, signal: AbortSignal): Promise<string> {
    const { root, plans, id, record, selection, context, head } = await this.#standing(subject, signal);
    await writeScreen({ directory: root, planId: subject.planId, selection });
    return texts.plan.graph({
      ...(record
        ? { planId: id, layers: layersOf(context, head, record.questions) }
        : { open: await plans.open(), ...(subject.planId === undefined ? {} : { planId: subject.planId }) }),
      selection,
      digest: context.digest,
      started: !!record?.work,
      problems: context.raw.problems,
      lines: graphLines(context, head, subject.around),
      rules: subject.around?.length ? [] : relationRules,
    });
  }

  /** Add what was decided to the plan of the chat, or say what is wrong with it: then the plan is as it was. */
  async submit(
    {
      graph,
      title,
      decisions,
      questions,
      fresh,
      ...subject
    }: Subject & {
      graph: string;
      title?: string | undefined;
      decisions: Decision[];
      questions?: Question[] | undefined;
      fresh?: boolean | undefined;
    },
    signal: AbortSignal,
  ): Promise<{ planId?: string; findings?: string[]; layers?: LayerStatus[] }> {
    const standing = await this.#standing(subject, signal);
    const { root, plans, id, selection, context } = standing;
    if (context.digest !== graph) {
      return { findings: [texts.plan.graphChanged] };
    }
    const record = fresh ? undefined : standing.record;
    const planned = decide(context, fresh ? [] : standing.head, decisions);
    if ("findings" in planned) {
      return { findings: planned.findings };
    }
    const asked = questions ?? record?.questions ?? [];
    const layers = layersOf(context, planned.knots, asked);
    await plans.write({
      id,
      selection,
      title: title ?? record?.title ?? texts.plans.untitled,
      knots: planned.knots,
      questions: asked,
      layers,
      ...(record?.work ? { work: record.work } : {}),
      done: false,
    });
    await writeScreen({ directory: root, planId: id, selection });
    return { planId: id, layers };
  }

  /** Show a flow on the graph, a step for each knot. It changes nothing of the plan. */
  async show(
    { title, steps, ...subject }: Subject & Flow,
    signal: AbortSignal,
  ): Promise<{ planId?: string; findings?: string[] }> {
    const { root, plans, id, record, selection, context, head } = await this.#standing(subject, signal);
    const names = new Map<string, string[]>();
    const call = (name: string, knot: string) => names.set(name, [...new Set([...(names.get(name) ?? []), knot])]);
    for (const [reference, identity] of context.references) {
      call(reference, identity);
      call(context.byIdentity.get(identity)!.names[0] ?? reference, identity);
    }
    for (const knot of head) {
      call(knot.name, knot.identity ?? knot.name);
    }
    const found = steps.map(({ knot, text }) => ({ knot, text, knots: names.get(knot) ?? [] }));
    const findings = found.flatMap(({ knot, knots }) =>
      knots.length === 1 ? [] : [knots.length ? texts.plan.severalNodes(knot) : texts.plan.unknownIdentity(knot)],
    );
    if (findings.length) {
      return { findings: [...new Set(findings)] };
    }
    await plans.write({
      ...(record ?? { id, title, knots: [], questions: [], layers: [], done: false }),
      selection,
      flow: {
        title,
        steps: found.map(({ knots, text }) => ({ knot: knots[0]!, text })),
        shown: new Date().toISOString(),
      },
    });
    await writeScreen({ directory: root, planId: id, selection });
    return { planId: id };
  }

  /**
   * The user said to go on: the plan is what the code is compared with from now on, through the layer that is given, and the
   * workspace as it is now is what the change is told from. A plan that is being implemented already goes on to a further layer.
   */
  async start(
    { through, worktree, ...subject }: OfPlan & { through?: Layer | undefined; worktree?: string | undefined },
    signal: AbortSignal,
  ): Promise<{ planId: string; through: Layer; worktree: string; layers: LayerStatus[] }> {
    const { root, plans, record } = await this.#planned(subject);
    if (record.done) {
      throw new Error(texts.plans.done);
    }
    const to = through ?? last;
    const reached = planLayers.slice(0, planLayers.indexOf(to) + 1);
    const written = record.work?.directory ?? (await realpath(resolve(root, worktree ?? ".")));
    let { work, knots, layers } = record;
    if (work) {
      work = { ...work, through: to };
    } else {
      const { head, tree } = await snapshot(written, startOf(plans, record.id));
      const analysis = await analyseInChild(written, record.selection, signal);
      const context = planContext(analysis.graph, analysis.references);
      const checked = validatePlan(context, resolveStored(context, knots));
      if ("findings" in checked) {
        throw new Error(texts.plans.stale(checked.findings));
      }
      knots = checked.knots;
      layers = layersOf(context, knots, record.questions);
      await plans.keep(record.id, baseline, analysis);
      work = { directory: written, head, tree, through: to };
    }
    const lacking = layers.filter(({ layer, missing }) => reached.includes(layer) && missing.length);
    if (lacking.length) {
      throw new Error(texts.plans.open(lacking));
    }
    // What was shown was of the plan, and what is shown next is of the code.
    const { comparison: _comparison, flow: _flow, ...kept } = record;
    await plans.write({ ...kept, knots, layers, work });
    await writeScreen({ directory: root, planId: record.id, selection: record.selection });
    return { planId: record.id, through: to, worktree: written, layers };
  }

  /** Compare the code with the plan: the wiring alone, or all of it. The plan is done when all of it is as agreed. */
  async compare(
    { step, ...subject }: OfPlan & { step: Comparison["step"] },
    signal: AbortSignal,
  ): Promise<Comparison & { planId: string; done: boolean; pending: Layer[] }> {
    const { plans, record } = await this.#planned(subject);
    const { work } = record;
    if (!work) {
      throw new Error(texts.plans.notStarted);
    }
    const { graph, references } = (await plans.kept(record.id, baseline)) as Analysis;
    const context = planContext(graph, references);
    const planned = validatePlan(context, record.knots);
    if ("findings" in planned) {
      throw new Error(texts.plans.stale(planned.findings));
    }
    const later = new Set(planLayers.slice(planLayers.indexOf(work.through) + 1));
    const pending = [...later].filter((layer) => record.knots.some((knot) => layerOf(context, knot) === layer));
    const architecture = through(planned.architecture, context, later);
    const store = join(startOf(plans, record.id), ".git", "objects");
    const comparison = await withChanges(
      work.directory,
      { ...work, store },
      async ({ base, preview, files, patch }) => {
        const { judged, conflicts, guards } = await diffInChild(
          {
            base,
            preview,
            project: work.directory,
            selection: record.selection,
            files,
            architecture,
            patch,
            wiring: step === "wire",
          },
          signal,
        );
        if (!judged) {
          throw new Error(texts.plans.stale([]));
        }
        const unexpected = judged.unexpected.map((entry) => texts.architecture.said(entry));
        return {
          step,
          agreed: !judged.missing.length && !unexpected.length && !conflicts.length,
          missing: judged.missing,
          unexpected,
          conflicts: conflicts.map(({ label }) => label),
          outside: judged.outside.map((entry) => texts.architecture.outside(entry)),
          guards: guards.map(({ label, description }) => `${label}: ${description}`),
          tests: judged.tests,
        };
      },
    );
    const done = step === "end" && comparison.agreed && !pending.length;
    await plans.write({ ...record, comparison, done });
    return { planId: record.id, ...comparison, done, pending };
  }

  /**
   * What the page that a chat opens is of: the plan of the chat, which is begun when it has none, so that the page follows that chat and
   * no other. The graph is the one that is named, or that of the plan, or what was shown of the folder.
   */
  async open({ directory, planId, selection }: Screen): Promise<OfPlan> {
    const root = await projectRoot(directory);
    const plans = new PlanStore(root);
    const plan = planId === undefined ? undefined : await this.#record(plans, planId);
    const before = (await readScreens()).find((screen) => screen.directory === root);
    const id = planId ?? (await plans.begin());
    await writeScreen({ directory: root, planId: id, selection: selection ?? plan?.selection ?? before?.selection });
    return { directory: root, planId: id };
  }

  /** What was shown last for a page: of its plan, or of its folder, where the plan that was written last comes first, or of all. */
  async #screen({ directory: told, planId }: Opened): Promise<Screen | undefined> {
    const screens = await readScreens();
    if (told === undefined) {
      return screens[0];
    }
    const directory = await projectRoot(told);
    const [last] = planId === undefined ? await new PlanStore(directory).all() : [];
    return last
      ? { directory, planId: last.id, selection: last.selection }
      : (screens.find((one) => one.directory === directory && one.planId === planId) ?? { directory, planId });
  }

  /** What a page shows, with the plan as it is now, or nothing when there is nothing. */
  async presentation(opened: Opened = {}): Promise<Presentation | undefined> {
    const screen = await this.#screen(opened);
    if (!screen) {
      return undefined;
    }
    const { directory, planId, selection } = screen;
    const plans = new PlanStore(directory);
    const plan = planId === undefined ? undefined : await plans.read(planId);
    const progress = plan && (await this.#progress(plans, plan));
    return {
      directory,
      selection: selection ?? plan?.selection,
      ...(plan ? { plan } : {}),
      ...(progress ? { progress } : {}),
    };
  }

  /** The projects that a page may go to: those of the folders that were shown, the last one first, and of the one that it is at. */
  async projects(at?: string): Promise<Project[]> {
    return projectsOf([...(await readScreens()).map(({ directory }) => directory), ...(at === undefined ? [] : [at])]);
  }

  /** How far the implementation of a plan is, while there is one, as the files say it. The wiring goes on until it is as agreed. */
  async #progress(plans: PlanStore, { id, knots, work, comparison }: PlanRecord): Promise<Progress | undefined> {
    if (!work || (comparison?.step === "end" && comparison.agreed)) {
      return undefined;
    }
    const start = startOf(plans, id);
    const of = `${start} ${work.tree}`;
    if (this.#making?.of !== of) {
      this.#making = { of, read: makingIn(work.directory, start) };
    }
    const step = comparison && (comparison.agreed || comparison.step === "end") ? "code" : "wire";
    const made = await this.#making.read(knots, step);
    const later = planLayers.slice(planLayers.indexOf(work.through) + 1);
    return (
      made && {
        step,
        knots: made.map((making, at) => (later.some((layer) => layer === planLayerOf(knots[at]!)) ? null : making)),
      }
    );
  }
}

/** The knots that an implementation goes to, without the links to those that it does not make yet. */
function through(knots: ArchitectureKnot[], context: PlanContext, later: ReadonlySet<Layer>): Architecture {
  const isLater = ({ kind, target }: ArchitectureKnot) => {
    const layer = layerOf(context, { kind, identity: target?.identity });
    return layer !== undefined && later.has(layer);
  };
  const left = new Set(knots.filter((knot) => isLater(knot) && hasResultingNode(knot)).map(({ name }) => name));
  return {
    knots: knots
      .filter((knot) => !isLater(knot))
      .map((knot) => ({ ...knot, links: knot.links.filter(({ to }) => !("knot" in to && left.has(to.knot))) })),
  };
}
