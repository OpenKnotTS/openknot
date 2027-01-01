import type { Selection } from "./application-graph.ts";
import { hasResultingNode, lacks } from "./architecture.ts";
import type { Architecture, ArchitectureKnot } from "./architecture.ts";
import { selectionKey } from "./graph.ts";
import type { Problem } from "./graph.ts";
import { inside } from "./inside.ts";
import { layerOf, layersOf } from "./layers.ts";
import type { LayerStatus, Question } from "./layers.ts";
import { makingIn } from "./making.ts";
import type { Progress } from "./making.ts";
import { analyseInChild, diffInChild, graphInChild } from "./plan-analysis.ts";
import type { Analysis } from "./plan-analysis.ts";
import type { PlanKnot } from "./plan-knot.ts";
import { codedOf, decide, graphLines, planContext, standingPlan, validatePlan } from "./plan.ts";
import type { Decision, PlanContext, Planned } from "./plan.ts";
import { isFolder, PlanStore, projectRoot, readScreen, readScreens, writeScreen } from "./plans.ts";
import type { Comparison, Flow, Place, PlanRecord, Screen } from "./plans.ts";
import { projectsOf } from "./projects.ts";
import type { Project } from "./projects.ts";
import { relationRules } from "./relations.ts";
import { changesSince, snapshot, withChanges, withScratch } from "./snapshots.ts";
import type { Hunk } from "./snapshots.ts";
import { sourceFile } from "./source-file.ts";
import type { SourceFile } from "./source-file.ts";
import { texts } from "./texts/index.ts";
import { planLayers } from "./ui/categories.ts";
import type { Layer } from "./ui/categories.ts";
import { randomUUID } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

/** What a tool is of: the folder that the chat works in, its plan once it has one, and the graph when it is not that of the plan. */
export type Subject = { directory: string } & { [Name in "planId" | keyof Selection]?: string | undefined };
/** What the page shows: a folder, the graph that it is at when a chat named one, and the plan of that chat with how far it is. */
export type Presentation = Omit<Screen, "planId"> & { plan?: PlanRecord; progress?: Progress };
/** What a page is of, as the call that opened it was answered: a plan, a folder when no chat opened it, or neither. */
export type Opened = { directory?: string | undefined; planId?: string | undefined };
/** Whether what the plan had is dropped, so that it begins again. */
type Fresh = { fresh?: boolean | undefined };
type OfPlan = { directory: string; planId: string };

/** A graph that a plan is made on, with the plan as it stands in it. */
type Standing = {
  root: string;
  plans: PlanStore;
  id: string;
  /** What the chat has: a plan, one that is done among them, or a flow alone. */
  found: PlanRecord | undefined;
  /** What the next decision is added to: nothing once the plan is done or dropped, since what is decided then is another plan of the chat. */
  record: PlanRecord | undefined;
  selection: Selection;
  context: PlanContext;
  planned: Planned;
};

const baseline = "baseline.json";
type KeptAnalysis = Omit<Analysis, "graph"> & {
  graph: Omit<Analysis["graph"], "problems"> & { problems: (Problem | string)[] };
};
/** Where a plan keeps what the workspace was when its implementation started. */
const startOf = (plans: PlanStore, id: string) => join(plans.folder(id), "git");
const last = planLayers.at(-1)!;

/** The graph that a plan is made on, as it was read. */
const contextOf = ({ graph, references }: Analysis) => planContext(graph, references);

/**
 * What the chat does on the graph of a workspace: it reads it, plans on it, shows a flow of it, and has the code compared with the
 * plan. A chat says where it works and which plan is its own.
 */
export class Studio {
  /** What reads how far the plan that is shown is: it knows the graph that the plan was started on, and what it read before. */
  #making: { of: string; context: PlanContext; read: ReturnType<typeof makingIn> } | undefined;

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

  /** The graph as it was when the implementation of a plan started. What was kept before a problem said its place has its text alone. */
  async #startedOn(plans: PlanStore, planId: string): Promise<PlanContext> {
    const { graph, references } = (await plans.kept(planId, baseline)) as KeptAnalysis;
    const problems = graph.problems.map((problem) => (typeof problem === "string" ? { message: problem } : problem));
    return contextOf({ graph: { ...graph, problems }, references });
  }

  /**
   * Once a plan is being implemented it stands on the graph that was there before, and not on what is half written. A `fresh` start
   * drops what the plan had, its implementation too, so it stands on the code as it is now.
   */
  async #standing({ fresh, ...subject }: Subject & Fresh, signal: AbortSignal): Promise<Standing> {
    const root = await projectRoot(subject.directory);
    const plans = new PlanStore(root);
    const found = subject.planId === undefined ? undefined : await this.#record(plans, subject.planId);
    const record = fresh || found?.done ? undefined : found;
    const selection = record?.work ? record.selection : await this.#selection(root, subject, found, signal);
    const context = record?.work
      ? await this.#startedOn(plans, record.id)
      : contextOf(await analyseInChild(root, selection, signal));
    return {
      root,
      plans,
      id: subject.planId ?? randomUUID(),
      found,
      record,
      selection,
      context,
      planned: standingPlan(context, record ?? { knots: [] }),
    };
  }

  /** The graph as the chat reads it, with the plan in it. */
  async read(subject: Subject & Fresh & { around?: string[] | undefined }, signal: AbortSignal): Promise<string> {
    const { root, plans, id, found, record, selection, context, planned } = await this.#standing(subject, signal);
    await writeScreen({ directory: root, planId: subject.planId, selection });
    const others = async () => {
      const { plans: open, unread } = await plans.open();
      return { open: open.filter((other) => other.id !== id), unread };
    };
    return texts.plan.graph({
      ...(subject.planId === undefined ? {} : { planId: id }),
      ...(record ? { layers: layersOf(context, planned.knots, record.questions) } : await others()),
      selection,
      digest: context.digest,
      started: !!record?.work,
      done: !!found?.done,
      problems: context.raw.problems.map(({ message, source }) =>
        source ? texts.located(message, inside(root, source.file) ?? source.file, source.line) : message,
      ),
      lines: graphLines(context, planned.knots, subject.around),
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
      ...subject
    }: Subject &
      Fresh & {
        graph: string;
        title?: string | undefined;
        decisions: Decision[];
        questions?: Question[] | undefined;
      },
    signal: AbortSignal,
  ): Promise<{ planId?: string; findings?: string[]; layers?: LayerStatus[] }> {
    const {
      root,
      plans,
      id,
      found,
      record,
      selection,
      context,
      planned: standing,
    } = await this.#standing(subject, signal);
    if (context.digest !== graph) {
      return { findings: [texts.plan.graphChanged] };
    }
    const planned = decide(context, standing.decided ?? standing.knots, decisions);
    if ("findings" in planned) {
      return { findings: planned.findings };
    }
    const { knots, decided } = planned;
    const asked = questions ?? record?.questions ?? [];
    const layers = layersOf(context, knots, asked);
    await plans.write(found, {
      id,
      selection,
      title: title ?? record?.title ?? texts.plans.untitled,
      knots,
      decided,
      coded: codedOf(context, knots),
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
    { graph, title, steps, ...subject }: Subject & Flow & { graph: string },
    signal: AbortSignal,
  ): Promise<{ planId?: string; findings?: string[] }> {
    const { root, plans, id, found, selection, context, planned } = await this.#standing(subject, signal);
    if (context.digest !== graph) {
      return { findings: [texts.plan.graphChanged] };
    }
    const names = new Map<string, string[]>();
    const call = (name: string, knot: string) => names.set(name, [...new Set([...(names.get(name) ?? []), knot])]);
    for (const [reference, identity] of context.references) {
      call(reference, identity);
      for (const name of context.namesOf(identity)) {
        call(name, identity);
      }
    }
    for (const knot of planned.knots) {
      call(knot.name, knot.identity ?? knot.name);
    }
    const named = steps.map(({ knot, text }) => ({ knot, text, knots: names.get(knot) ?? [] }));
    const findings = named.flatMap(({ knot, knots }) =>
      knots.length === 1 ? [] : [knots.length ? texts.plan.severalNodes(knot) : texts.plan.unknownIdentity(knot)],
    );
    if (findings.length) {
      return { findings: [...new Set(findings)] };
    }
    const plan = found ?? { id, title, selection, knots: [], questions: [], layers: [], done: false };
    await plans.write(found, {
      ...plan,
      flow: {
        title,
        ...(selectionKey(plan.selection) === selectionKey(selection) ? {} : { selection }),
        steps: named.map(({ knots, text }) => ({ knot: knots[0]!, text })),
        shown: new Date().toISOString(),
      },
    });
    await writeScreen({ directory: root, planId: id, selection });
    return { planId: id };
  }

  /**
   * The user said to go on: the plan is what the code is compared with from now on, through the layer that is given, and the
   * workspace as it is now is what the change is told from. A plan that is being implemented already goes on to a further layer, or in
   * another folder: the one that has its code now.
   */
  async start(
    {
      through: to = last,
      worktree,
      ...subject
    }: OfPlan & { through?: Layer | undefined; worktree?: string | undefined },
    signal: AbortSignal,
  ): Promise<{ planId: string; through: Layer; worktree: string; layers: LayerStatus[] }> {
    const { root, plans, record } = await this.#planned(subject);
    if (record.done) {
      throw new Error(texts.plans.done);
    }
    const { work } = record;
    const written =
      work && worktree === undefined ? await folderOf(work) : await projectRoot(resolve(root, worktree ?? "."));
    // What was shown was of the plan, and what is shown next is of the code.
    const { comparison: _comparison, flow: _flow, ...kept } = record;
    const goOn = async (now: PlanRecord, beside?: () => Promise<void>) => {
      const lacking = lackingThrough(now.layers, to);
      if (lacking.length) {
        throw new Error(texts.plans.open(lacking));
      }
      await plans.write(record, now, beside);
      await writeScreen({ directory: root, planId: record.id, selection: record.selection });
      return { planId: record.id, through: to, worktree: written, layers: now.layers };
    };
    if (work) {
      return goOn({ ...kept, work: { ...work, directory: written, through: to } });
    }
    // The start is made aside, and takes its place with the plan: what fails, or comes second, leaves nothing and spoils nothing.
    return withScratch(join(plans.folder(record.id), "start-"), async (aside) => {
      const { head, tree } = await snapshot(written, join(aside, "git"));
      const analysis = await analyseInChild(written, record.selection, signal);
      const context = contextOf(analysis);
      const { knots, decided } = standingPlan(context, record);
      const checked = validatePlan(context, knots);
      if ("findings" in checked) {
        throw new Error(texts.plans.stale(checked.findings));
      }
      const started = {
        ...kept,
        knots,
        decided,
        coded: codedOf(context, knots),
        layers: layersOf(context, knots, record.questions),
        work: { directory: written, head, tree, through: to },
      };
      return goOn(started, async () => {
        await rm(startOf(plans, record.id), { recursive: true, force: true });
        await rename(join(aside, "git"), startOf(plans, record.id));
        await plans.keep(record.id, baseline, analysis);
      });
    });
  }

  /**
   * A file for the page to show whole: of the folder that the page is of, or of the one that its plan is written in. Once the plan is
   * implemented, a file of the folder that it is written in has what it has against what it was when the implementation started.
   */
  async source(
    { directory, planId }: Pick<Subject, "directory" | "planId">,
    path: string,
  ): Promise<SourceFile & { changes?: Hunk[] }> {
    const root = await projectRoot(directory);
    const plans = new PlanStore(root);
    const record = planId === undefined ? undefined : await this.#record(plans, planId);
    if (!record?.work) {
      return sourceFile([root], path);
    }
    const { directory: written } = record.work;
    const file = await sourceFile([root, written], path);
    const own = inside(written, file.path);
    return own ? { ...file, changes: await changesSince(written, startOf(plans, record.id), own) } : file;
  }

  /**
   * Compare the code with the plan: the wiring alone, or all of it. The plan is done when all of it is as agreed, and stays so while the
   * wiring is.
   */
  async compare(
    { step, ...subject }: OfPlan & { step: Comparison["step"] },
    signal: AbortSignal,
  ): Promise<Comparison & { planId: string; done: boolean; pending: Layer[] }> {
    const { plans, record } = await this.#planned(subject);
    const { work } = record;
    if (!work) {
      throw new Error(texts.plans.notStarted);
    }
    const written = await folderOf(work);
    const context = await this.#startedOn(plans, record.id);
    const planned = validatePlan(context, record.knots);
    if ("findings" in planned) {
      throw new Error(texts.plans.stale(planned.findings));
    }
    const later = laterKnots(context, record.knots, work.through);
    // What was decided since the implementation started may leave a layer that it goes to with a question, or with less than it needs.
    const left = new Set([...later.values(), ...lackingThrough(record.layers, work.through).map(({ layer }) => layer)]);
    const pending = planLayers.filter((layer) => left.has(layer));
    const architecture = without(
      planned.architecture,
      new Set([...later.keys()].map(({ identity, name }) => identity ?? name)),
    );
    const store = join(startOf(plans, record.id), ".git", "objects");
    const comparison = await withChanges(written, { ...work, store }, async ({ base, preview, files, patch }) => {
      const { judged, conflicts, guards, problems } = await diffInChild(
        {
          base,
          preview,
          project: written,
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
      const unexpected = judged.unexpected.map(({ text }) => text);
      const outside = judged.outside.map((entry) => texts.architecture.outside(entry));
      const changed = guards.map(({ label, description, before, after }) =>
        texts.diff.guard(label, description, (after ?? before)?.path),
      );
      /** Where an entry is: the knot that it is of, and the file with its line, as far as each is known. */
      const placeAt = (knot?: string, path?: string, line?: number): Place => ({
        ...(knot === undefined ? {} : { knot }),
        ...(path === undefined ? {} : { path: resolve(written, path) }),
        ...(line === undefined ? {} : { line }),
      });
      const unsettled = problems.map(({ message, path, line }) =>
        path === undefined || line === undefined ? message : texts.located(message, path, line),
      );
      /** Where a node of either side is, by the side that the code has now when it has it. */
      const placeOf = ({ before, after }: (typeof guards)[number] | (typeof conflicts)[number]) => {
        const node = after ?? before;
        return placeAt(node?.identity, node?.path, node?.line);
      };
      return {
        step,
        agreed: !judged.missing.length && !unexpected.length && !conflicts.length,
        missing: judged.missing,
        unexpected,
        conflicts: conflicts.map(({ label }) => label),
        outside,
        guards: changed,
        tests: judged.tests,
        problems: unsettled,
        places: Object.fromEntries<Place>(
          [
            ...judged.knots.flatMap((knot) =>
              lacks(knot).map((text) => [text, placeAt(knot.identity ?? knot.name)] as const),
            ),
            ...judged.unexpected.map(
              ({ identity, path, line }, at) => [unexpected[at]!, placeAt(identity, path, line)] as const,
            ),
            ...conflicts.map((entry) => [entry.label, placeOf(entry)] as const),
            ...problems.map(({ path, line }, at) => [unsettled[at]!, placeAt(undefined, path, line)] as const),
            ...guards.map((entry, at) => [changed[at]!, placeOf(entry)] as const),
            ...judged.outside.map(({ path, line }, at) => [outside[at]!, placeAt(undefined, path, line)] as const),
            ...judged.tests.map((path) => [path, placeAt(undefined, path)] as const),
          ].filter(([, place]) => place.knot !== undefined || place.path !== undefined),
        ),
      };
    });
    const done = comparison.agreed && !pending.length && (step === "end" || record.done);
    await plans.write(record, { ...record, comparison, done });
    // The chat is told the entries: where each is, is for the page.
    const { places: _, ...told } = comparison;
    return { planId: record.id, ...told, done, pending };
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
    if (told === undefined) {
      return (await readScreens())[0];
    }
    const directory = await projectRoot(told);
    const [last] = planId === undefined ? (await new PlanStore(directory).all()).plans : [];
    const of = { directory, planId: planId ?? last?.id };
    return (await readScreen(of)) ?? of;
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
  async #progress(
    plans: PlanStore,
    { id, selection, knots, work, comparison, done }: PlanRecord,
  ): Promise<Progress | undefined> {
    if (!work || done || (comparison?.step === "end" && comparison.agreed)) {
      return undefined;
    }
    const start = startOf(plans, id);
    const of = JSON.stringify([start, work.directory, work.tree, selectionKey(selection)]);
    if (this.#making?.of !== of) {
      this.#making = { of, context: await this.#startedOn(plans, id), read: makingIn(work.directory, start) };
    }
    const { context, read } = this.#making;
    const step = comparison && (comparison.agreed || comparison.step === "end") ? "code" : "wire";
    const made = await read(knots, step);
    const later = laterKnots(context, knots, work.through);
    return made && { step, knots: made.map((making, at) => (later.has(knots[at]!) ? null : making)) };
  }
}

/** The folder that a plan is written in, which may have been removed since: a worktree goes when it is merged. */
async function folderOf({ directory }: NonNullable<PlanRecord["work"]>): Promise<string> {
  if (!(await isFolder(directory))) {
    throw new Error(texts.plans.gone(directory));
  }
  return directory;
}

/** The layers that lack something, of those that an implementation goes to: nothing is started, and no plan is done, while there is one. */
const lackingThrough = (layers: readonly LayerStatus[], through: Layer) =>
  layers.filter(({ layer, missing }) => missing.length && planLayers.indexOf(layer) <= planLayers.indexOf(through));

/** The knots of a plan that are of a layer after the last one that its implementation goes to, each with its layer. */
function laterKnots(context: PlanContext, knots: readonly PlanKnot[], through: Layer): Map<PlanKnot, Layer> {
  const reached = planLayers.indexOf(through);
  return new Map(
    knots.flatMap((knot) => {
      const layer = layerOf(context, knot, knots);
      return layer !== undefined && planLayers.indexOf(layer) > reached ? [[knot, layer] as const] : [];
    }),
  );
}

/** The knots that an implementation goes to, without those that it does not make yet, by identity or name, and the links to them. */
function without(knots: readonly ArchitectureKnot[], later: ReadonlySet<string>): Architecture {
  const isLater = ({ name, target }: ArchitectureKnot) => later.has(target?.identity ?? name);
  const left = new Set(knots.filter((knot) => isLater(knot) && hasResultingNode(knot)).map(({ name }) => name));
  return {
    knots: knots
      .filter((knot) => !isLater(knot))
      .map((knot) => ({ ...knot, links: knot.links.filter(({ to }) => !("knot" in to && left.has(to.knot))) })),
  };
}
