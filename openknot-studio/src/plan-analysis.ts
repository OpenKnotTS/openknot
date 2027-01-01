import type { Inputs, Stamp } from "./analysis-inputs.ts";
import { applicationsOf, graphResult, listedContainer, targetGraph } from "./application-graph.ts";
import type { Selection } from "./application-graph.ts";
import { conformance, newNames, resolveKnots } from "./architecture.ts";
import type { Architecture, Conformance } from "./architecture.ts";
import { blueprintDiff } from "./blueprint-diff.ts";
import type { ChangedPath, Observed } from "./blueprint-diff.ts";
import { collectReferences, indexReferences } from "./code-coverage.ts";
import type { ReferenceSnapshot } from "./code-coverage.ts";
import { graphNodes, selectionKey } from "./graph.ts";
import type { ContainerEntry, Graph } from "./graph.ts";
import { keep, keptRead } from "./kept-reads.ts";
import type { Kept } from "./kept-reads.ts";
import { ANALYSIS_MEMORY_MB, analysisIdleMs } from "./limits.ts";
import { reasonOf } from "./reason.ts";
import { Uncovered, withStaticTargets } from "./static-graph.ts";
import type { ContainerMatch, ReadBefore, Scope, SourceInspection, Target } from "./static-graph.ts";
import { texts } from "./texts/index.ts";
import { nodeIdentities } from "./ui/blueprint-data/identity.ts";
import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

/** The graph that the working state has for a selection, and the references in its code. */
export type Analysis = { graph: Graph; references: ReferenceSnapshot };

/**
 * What is wrong with a graph that was read, so that nothing can be planned from it: it has no list of nodes, or no node, or a node of
 * it lacks a number, a kind, names or links, or two nodes have one number. A link to a number that no node has is left out by the
 * plan, and a node with no links is a knot, so neither is a problem: a small application is a valid graph.
 */
export function graphProblem(graph: Graph): string | undefined {
  const problems = texts.plan.graphProblems;
  if (!Array.isArray(graph.definitions)) {
    return problems.noNodes;
  }
  const nodes = graphNodes(graph);
  if (nodes.length === 0) {
    return problems.empty;
  }
  const numbers = new Set<number>();
  for (const node of nodes) {
    if (
      typeof node !== "object" ||
      node === null ||
      !Number.isInteger(node.id) ||
      typeof node.kind !== "string" ||
      ![node.names, node.dependencies, node.references, node.decorations].every(Array.isArray)
    ) {
      return problems.notNode;
    }
    if (numbers.has(node.id)) {
      return problems.repeated(node.id);
    }
    numbers.add(node.id);
  }
  return undefined;
}

/** What the process of an analysis is told by, in its arguments: what it is for, and the folder it reads. */
const CHILD = "--openknot-plan-analysis";

/** What the `studio_graph` tool answers: what its analysis tells, whichever selection it was asked for. */
export type GraphResult = ReturnType<typeof graphResult>;
/** What the `studio_container` tool answers: the graph of the container, or that the Flow lists none of that ID. */
export type ContainerResult = Graph | { missing: true };
/** What the process says when the work of an answer is not done: ask again, and what was asked meanwhile is answered first. */
type Pending = { pending: true };
/** What the comparison of a plan with the code reads: two checkouts of a selection, the change between them, and the knots that it is judged by. */
export type DiffRequest = {
  base: string;
  preview: string;
  project: string;
  selection: Selection;
  files: ChangedPath[];
  architecture: Architecture;
  patch: string;
  wiring: boolean;
};
/**
 * What the comparison tells: how the two graphs differ, and how that agrees with the knots, or nothing when the knots do not mean on
 * the baseline what they meant when they were planned.
 */
export type DiffResult = Awaited<ReturnType<typeof blueprintDiff<Conformance | undefined>>>;

/** The containers that a Flow lists, with the graph of each by its ID. */
type Listing = { entries: ContainerEntry[]; graphs: Record<string, Graph> };
/**
 * What is kept of a workspace, by what it is called: the graph of a target, the containers of a Flow, what a Plan reads, and the
 * targets of the workspace, which a read of what changed since takes as they were where nothing did.
 */
type KeptAnswers = { graph: GraphResult; listing: Listing; references: Analysis; targets: Target[] };
/** The target that a graph is of, or nothing when the workspace has none of the ID that was asked for. */
const targetOf = ({ structuredContent }: GraphResult) =>
  "selectedApplicationId" in structuredContent ? structuredContent.selectedApplicationId : undefined;
const keptName = (kind: keyof KeptAnswers, of: string | undefined) => JSON.stringify([kind, of]);

/** What a process of an analysis is asked, for each kind of request. */
type Requests = {
  references: Selection;
  diff: DiffRequest;
  graph: { applicationId: string | undefined };
  containers: { applicationId: string };
  container: { applicationId: string; containerId: string };
};
/** What the process answers to each kind of request. */
type Responses = {
  references: Analysis | Pending;
  diff: DiffResult;
  graph: GraphResult | Pending;
  containers: { containers: ContainerEntry[] } | Pending;
  container: ContainerResult | Pending;
};
type Kind = keyof Requests;
type Handlers = { [K in Kind]: (request: Requests[K]) => Promise<Responses[K]> };
/** One request and its answer: the process receives only one at a time. */
type Call<K extends Kind = Kind> = { kind: K; request: Requests[K] };
type Reply = { result: unknown } | { failure: string } | { outdated: true };
/** Node goes on resolving an import as it once did for as long as its process runs, so what leads elsewhere now is for another process. */
class Outdated extends Error {}

/** What the workspace was when it was read, and what has been found of it since. */
type Generation = {
  targets: Target[];
  describe(target: Target): Graph;
  containersOf(target: Target): ContainerMatch[];
  inspect: SourceInspection;
  inputs: Inputs;
  /** What the read holds of the workspace: all of it, or the packages that it was opened for. */
  scope: Scope;
  /** Whether the compiler that holds the workspace still runs. */
  running(): boolean;
  /** The launches: the targets that start an application, whether or not a Flow lists one. */
  launches: Target[];
  /** What has been described, one target at a time: `containersOf` finds the rest of what it needs in what was described. */
  described: Set<Target>;
  /** The containers that each Flow lists, once all the launches are described. */
  listings: Map<string, Listing>;
  /** The analysis of each selection that was read, by `selectionKey`: what a Plan reads again before it is written is this. */
  analyses: Map<string, Analysis>;
  close(): Promise<void>;
};

/**
 * Hold the compiler snapshot until the generation is replaced or the process ends. With what the workspace was read as `before`, the
 * snapshot is of the packages that changed since and of those that the targets it wants are described from.
 */
function openGeneration(root: string, before?: ReadBefore): Promise<Generation> {
  const ready = Promise.withResolvers<Generation>();
  const released = Promise.withResolvers<void>();
  const finished: Promise<void> = withStaticTargets(
    root,
    undefined,
    (targets, describe, _importers, inspect, containersOf, inputs, running, scope) => {
      ready.resolve({
        targets,
        describe,
        containersOf,
        inspect,
        inputs,
        scope,
        running,
        launches: targets.filter(({ application }) => application.kind === "app"),
        described: new Set(),
        listings: new Map(),
        analyses: new Map(),
        async close() {
          released.resolve();
          await finished;
        },
      });
      return released.promise;
    },
    before,
  );
  void finished.catch(ready.reject);
  return ready.promise;
}

/**
 * One step towards the containers of a Flow: the launches that can be its containers are described one by one, as the Flow is, and each
 * is a request of its own, so that what is asked meanwhile does not wait for all of them. When all are described, `containersOf` reads
 * what they were described as.
 */
function listingOf(root: string, read: Generation, applicationId: string): Listing | Pending {
  const known = read.listings.get(applicationId);
  if (known) {
    return known;
  }
  const target = read.targets.find(({ application }) => application.id === applicationId);
  if (target?.application.kind !== "flow") {
    return { entries: [], graphs: {} };
  }
  // Which launches can be its containers is told by the graph of the Flow.
  const next = read.described.has(target)
    ? read.scope.candidates(target).find((one) => !read.described.has(one))
    : target;
  if (next) {
    read.described.add(next);
    read.describe(next);
    return { pending: true };
  }
  const listed: Listing = { entries: [], graphs: {} };
  for (const { target: launch, ambiguous } of read.containersOf(target)) {
    const { id, name, file, line, launch: location } = launch.application;
    listed.entries.push({ id, name, file, line, launch: location!, ...(ambiguous ? { ambiguous } : {}) });
    listed.graphs[id] = targetGraph(root, launch, read.describe(launch));
  }
  read.listings.set(applicationId, listed);
  return listed;
}

/**
 * One step towards the graph that the workspace has for a selection and the names that its code refers to: a container is known once the
 * containers of its Flow are (see `listingOf`). What a selection was read as is kept for as long as the workspace is what it was.
 */
function analysisOf(root: string, read: Generation, selection: Selection): Analysis | Pending {
  const key = selectionKey(selection);
  const known = read.analyses.get(key);
  if (known) {
    return known;
  }
  const target = read.targets.find(
    ({ application }) => application.kind !== "app" && application.id === selection.applicationId,
  );
  if (!target) {
    throw new Error(texts.server.unknownApplication);
  }
  let graph: Graph;
  if (selection.container === undefined) {
    graph = targetGraph(root, target, read.describe(target));
  } else {
    const listed = listingOf(root, read, selection.applicationId);
    if ("pending" in listed) {
      return listed;
    }
    graph = listed.graphs[listedContainer(listed.entries, selection.container).id]!;
  }
  const problem = graphProblem(graph);
  if (problem !== undefined) {
    throw new Error(texts.plan.graphUnusable(problem));
  }
  const analysis = { graph, references: collectReferences(graph, read.inspect) };
  read.analyses.set(key, analysis);
  return analysis;
}

/** The same analysis as `analyseInChild`, made in this process, which it holds while it works: the compiler's analysis is synchronous. */
export async function inspectSelection(root: string, selection: Selection): Promise<Analysis> {
  const read = await openGeneration(root);
  try {
    return await untilDone(async () => analysisOf(root, read, selection), new AbortController().signal);
  } finally {
    await read.close();
  }
}

/** Whether the knots mean in a graph what they were resolved to: they name a node that nothing declares as the Plan did (see `nodeIdentities`). */
function holds({ knots }: Architecture, { graph, inspect }: Observed["base"]): boolean {
  const references = indexReferences(collectReferences(graph, inspect));
  const resolved = resolveKnots(graph, knots, references, nodeIdentities(graph).identityOf);
  return "knots" in resolved && isDeepStrictEqual(resolved.knots, knots);
}

/** The same comparison as `diffInChild`, made in this process, which it holds while it works: the compiler's analysis is synchronous. */
export const compareCheckouts = ({
  base,
  preview,
  project,
  selection,
  files,
  architecture,
  patch,
  wiring,
}: DiffRequest): Promise<DiffResult> =>
  blueprintDiff(
    base,
    preview,
    project,
    selection.applicationId,
    files,
    selection.container,
    (observed) =>
      holds(architecture, observed.base) ? conformance(architecture, observed, patch, files, wiring) : undefined,
    newNames(architecture.knots),
  );

/** An answer that was kept: the targets that it was read from, and the paths that are not what they were then. */
type Asked = { from: readonly string[]; changed: readonly Readonly<Stamp>[] };

/** The paths that an answer was read from and that are what they were then, each as it was. */
const unchanged = ({ inputs }: Kept<unknown>, changed: readonly Readonly<Stamp>[]) => {
  const other = new Set(changed.map(([path]) => path));
  return inputs.filter(([path]) => !other.has(path));
};

/** The handlers of the process of a folder: the workspace as it was read is held between requests, until it is not what the folder is. */
function handlersOf(root: string): Handlers {
  let generation: Generation | undefined;
  /** Whether a read has begun and has not ended well, so that what it looked at is not known. */
  let unfinished = false;
  /** The targets that the reads of this process describe: what was asked for once is described by every read that follows. */
  const wanted = new Set<string>();
  /** Whether a read of a part did not hold what it was opened for, so that the reads of this process are of all the workspace. */
  let whole = false;
  const end = async () => {
    const stale = generation;
    generation = undefined;
    if (stale?.running()) {
      await stale.close();
    }
  };
  /**
   * Read the workspace: the packages that changed since its targets were kept, and those that the targets asked for are described from,
   * or all of it when no targets were kept or what changed cannot be placed. `asked` is an answer that was kept, which is read again
   * with the rest when it does not hold. The targets are kept as they are now, for the next read.
   */
  const open = async (asked: Asked | undefined) => {
    const name = keptName("targets", undefined);
    const kept = whole ? undefined : await keptRead<Target[]>(root, name);
    const changed = kept?.changed();
    const read = await openGeneration(
      root,
      kept && changed
        ? {
            targets: kept.answer,
            changed,
            wanted(holds) {
              for (const id of asked && !holds(asked.from, asked.changed) ? asked.from : []) {
                wanted.add(id);
              }
              return wanted;
            },
          }
        : undefined,
    );
    if (kept && changed && !read.scope.whole) {
      read.inputs.adopt(unchanged(kept, changed));
    }
    await keep(root, name, read.inputs, read.targets);
    return read;
  };
  /**
   * The workspace as it is: what was read is kept while its inputs are what they were and its compiler runs, and is read again when
   * not, by another process when an import may lead elsewhere. A compiler that has ended has nothing left to close.
   */
  const current = async (asked?: Asked) => {
    const changed = generation?.inputs.changed();
    if (unfinished || (changed && generation?.inputs.redirected())) {
      throw new Outdated();
    }
    if (generation && (changed || !generation.running())) {
      await end();
    }
    if (!generation) {
      unfinished = true;
      generation = await open(asked);
      unfinished = false;
    }
    return generation;
  };
  /**
   * An answer as it was kept, when the workspace is still what it was read from or what changed is in no package of its targets, or
   * as the workspace gives it now, which is kept with the targets that it was read `from`. `renewed` is what a kept answer is when a
   * change elsewhere leaves its targets as they were, or nothing when it is of more than them and that is no longer what it was.
   */
  const answered = async <K extends keyof KeptAnswers>(
    kind: K,
    of: string | undefined,
    make: (read: Generation) => KeptAnswers[K] | Pending,
    from: (read: Generation, answer: KeptAnswers[K]) => string[],
    renewed: (read: Generation, kept: Kept<KeptAnswers[K]>) => KeptAnswers[K] | undefined = (_read, { answer }) =>
      answer,
  ): Promise<KeptAnswers[K] | Pending> => {
    const name = keptName(kind, of);
    const kept = await keptRead<KeptAnswers[K]>(root, name);
    if (kept?.current()) {
      return kept.answer;
    }
    const changed = kept?.changed();
    for (;;) {
      const read = await current(kept && changed && { from: kept.from, changed });
      const held = kept && changed && read.scope.holds(kept.from, changed) ? renewed(read, kept) : undefined;
      if (kept && changed && held) {
        // What it was read from besides the workspace's own files, which this read may not have looked at, is still what it depends on.
        read.inputs.adopt(unchanged(kept, changed));
        await keep(root, name, read.inputs, held, kept.from);
        return held;
      }
      try {
        const answer = make(read);
        if (!("pending" in answer)) {
          await keep(root, name, read.inputs, answer, from(read, answer));
        }
        return answer;
      } catch (error) {
        if (!(error instanceof Uncovered)) {
          throw error;
        }
        // A read that was opened for these targets and does not hold them cannot tell what they are described from.
        whole ||= error.targets.every((id) => wanted.has(id));
        for (const id of error.targets) {
          wanted.add(id);
        }
        await end();
      }
    }
  };
  /** The targets that the containers of a Flow were read from: the Flow and every launch, as any of them can become its container. */
  const withLaunches = (read: Generation, applicationId: string) => {
    const target = read.targets.find(({ application }) => application.id === applicationId);
    if (!target) {
      return [];
    }
    return target.application.kind === "flow"
      ? [applicationId, ...read.launches.map(({ application }) => application.id)]
      : [applicationId];
  };
  /** Whether no launch has appeared since the containers of a target were read: one that has is in none of the targets they were read from. */
  const sameLaunches = (read: Generation, applicationId: string, { from }: Kept<unknown>) =>
    withLaunches(read, applicationId).every((id) => from.includes(id));
  const graph = async (applicationId: string | undefined): Promise<GraphResult | Pending> => {
    const result = await answered(
      "graph",
      applicationId,
      (read) => graphResult(root, applicationId, read.targets, read.describe),
      (_read, answer) => [targetOf(answer)].flatMap((id) => id ?? []),
      // The applications are of the workspace: they are listed as they are now, and the first of them may be another.
      (read, { answer }) => {
        const applications = applicationsOf(read.targets);
        return applicationId === undefined && applications[0]?.id !== targetOf(answer)
          ? undefined
          : ({ ...answer, structuredContent: { ...answer.structuredContent, applications } } as GraphResult);
      },
    );
    const first = applicationId === undefined && !("pending" in result) ? targetOf(result) : undefined;
    // The first target is asked for by its ID once the page has it.
    return first === undefined ? result : graph(first);
  };
  const listing = (applicationId: string) =>
    answered(
      "listing",
      applicationId,
      (read) => listingOf(root, read, applicationId),
      (read) => withLaunches(read, applicationId),
      (read, kept) => (sameLaunches(read, applicationId, kept) ? kept.answer : undefined),
    );
  return {
    references: (selection) =>
      answered(
        "references",
        selectionKey(selection),
        (read) => analysisOf(root, read, selection),
        (read) =>
          selection.container === undefined ? [selection.applicationId] : withLaunches(read, selection.applicationId),
        (read, kept) =>
          selection.container === undefined || sameLaunches(read, selection.applicationId, kept)
            ? kept.answer
            : undefined,
      ),
    diff: compareCheckouts,
    graph: ({ applicationId }) => graph(applicationId),
    containers: async ({ applicationId }) => {
      const listed = await listing(applicationId);
      return "pending" in listed ? listed : { containers: listed.entries };
    },
    container: async ({ applicationId, containerId }) => {
      const listed = await listing(applicationId);
      return "pending" in listed ? listed : (listed.graphs[containerId] ?? { missing: true });
    },
  };
}

if (process.argv[2] === CHILD && process.send) {
  const handlers = handlersOf(process.argv[3]!);
  const answer = <K extends Kind>(kind: K, request: Requests[K]) => handlers[kind](request);
  process.on("disconnect", () => process.exit(0));
  process.on("message", async ({ kind, request }: Call) => {
    try {
      const result = await answer(kind, request);
      await new Promise<void>((resolve, reject) =>
        process.send!({ result } satisfies Reply, (error) => (error ? reject(error) : resolve())),
      );
    } catch (error) {
      process.send!((error instanceof Outdated ? { outdated: true } : { failure: reasonOf(error) }) satisfies Reply);
    }
  });
}

/**
 * One request that waits for the process, or is with it. The process takes one at a time, in the order they were asked, so a request
 * that is cancelled before it is sent is never sent, and one that is with the process is waited for no more, as the process is busy
 * with it all the same.
 */
type Slot = {
  call: Call;
  waiter: PromiseWithResolvers<unknown> | undefined;
};
type Session = {
  child: ChildProcess;
  /** The request that the process works on: the only one it has. */
  flight: Slot | undefined;
  queue: Slot[];
  /** Why the process was stopped by Studio, when it was. */
  stopped: Error | undefined;
  /** What ends the process when it has had nothing to do for `analysisIdleMs`. */
  idle: NodeJS.Timeout | undefined;
};
/** The processes that are held for a folder, which serve the tools that read the workspace for the page and the host. */
const running = new Map<string, Session>();
/** Every process there is, held or not. */
const sessions = new Set<Session>();

/** End a process, and what it started: it is in a group of its own. */
function stop(child: ChildProcess): void {
  try {
    if (process.platform !== "win32" && child.pid !== undefined) {
      process.kill(-child.pid, "SIGKILL");
    } else {
      child.kill("SIGKILL");
    }
  } catch (error) {
    // The group is gone already: it ended by itself between the decision to stop it and the stop.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
}

/** End the analyses that go on, without waiting. */
export function stopAnalyses(): void {
  for (const { child } of sessions) {
    stop(child);
  }
  sessions.clear();
  running.clear();
}

function start(directory: string): Session {
  const child = fork(fileURLToPath(import.meta.url), [CHILD, directory], {
    cwd: directory,
    detached: process.platform !== "win32",
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    execArgv: [
      ...process.execArgv.filter((flag) => !flag.startsWith("--test")),
      `--max-old-space-size=${ANALYSIS_MEMORY_MB}`,
    ],
  });
  const session: Session = { child, flight: undefined, queue: [], stopped: undefined, idle: undefined };
  sessions.add(session);
  child.on("message", (value) => {
    // What a process sends is what `handlersOf` answers: it is the only thing that is run by it.
    const reply = value as Reply;
    const slot = session.flight;
    if (!slot) {
      return;
    }
    session.flight = undefined;
    if ("outdated" in reply) {
      replace(directory, session, [slot, ...session.queue]);
      return;
    }
    if ("failure" in reply) {
      slot.waiter?.reject(new Error(reply.failure));
    } else {
      slot.waiter?.resolve(reply.result);
    }
    send(session);
  });
  let ended = false;
  const end = (reason: string) => {
    if (ended) {
      return;
    }
    ended = true;
    clearTimeout(session.idle);
    sessions.delete(session);
    let directory: string | undefined;
    for (const [key, held] of running) {
      if (held === session) {
        directory = key;
        running.delete(key);
      }
    }
    const failed = new Error(texts.plan.analysisFailed(reason));
    const { flight, queue } = session;
    session.flight = undefined;
    session.queue = [];
    // Only the request sent to the process failed; the others can be served by its replacement.
    flight?.waiter?.reject(session.stopped ?? failed);
    const waiting = queue.filter((slot) => slot.waiter);
    if (directory) {
      handOver(directory, waiting);
    } else {
      for (const slot of waiting) {
        slot.waiter?.reject(failed);
      }
    }
  };
  child.on("close", (code, signal) => end(texts.plan.analysisEnded(code, signal)));
  child.on("error", (error) => end(reasonOf(error)));
  return session;
}

/** Send the process the next request, when it has none: a request that was cancelled has left the queue, and is not sent. */
function send(session: Session): void {
  const { child } = session;
  let slot = session.flight ? undefined : session.queue.shift();
  while (slot && !slot.waiter) {
    slot = session.queue.shift();
  }
  if (slot) {
    const current = slot;
    session.flight = current;
    child.send(current.call, (error) => {
      if (error) {
        session.stopped = error;
        stop(child);
      }
    });
  }
  // A process that has nothing to do does not hold this one up: a request that was cancelled while it waited is nothing to do.
  const busy = session.flight !== undefined || session.queue.some((queued) => queued.waiter);
  child[busy ? "ref" : "unref"]();
  child.channel?.[busy ? "ref" : "unref"]();
  clearTimeout(session.idle);
  session.idle = busy ? undefined : setTimeout(() => release(session), analysisIdleMs).unref();
}

/** End a process, for the memory it holds or for what it holds in it: the next request of its folder starts another. */
function release(session: Session): void {
  // It is let go of before it ends, so that a request that is asked meanwhile is not given to it.
  for (const [directory, held] of running) {
    if (held === session) {
      running.delete(directory);
    }
  }
  stop(session.child);
}

/** Ask a process one request. The request is no more waited for when `signal` is aborted: the process goes on with what it has. */
function ask<K extends Kind>(
  session: Session,
  kind: K,
  request: Requests[K],
  signal: AbortSignal,
): Promise<Responses[K]> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error(texts.plan.cancelled));
  }
  const waiter = Promise.withResolvers<unknown>();
  const slot: Slot = { call: { kind, request }, waiter };
  const abort = () => {
    session.queue = session.queue.filter((queued) => queued !== slot);
    slot.waiter = undefined;
    waiter.reject(signal.reason instanceof Error ? signal.reason : new Error(texts.plan.cancelled));
  };
  signal.addEventListener("abort", abort, { once: true });
  session.queue.push(slot);
  send(session);
  // The answer is what the handler of the kind gave, which the type of `ask` says.
  return (waiter.promise as Promise<Responses[K]>).finally(() => signal.removeEventListener("abort", abort));
}

/** Hand the requests that wait to the process that is held for a folder now, which is started when there is none. */
function handOver(directory: string, waiting: Slot[]): void {
  if (waiting.length) {
    const session = heldIn(directory);
    session.queue.push(...waiting);
    send(session);
  }
}

/** End the process of a folder, and hand what waits to the one that replaces it. */
function replace(directory: string, session: Session, slots: Slot[]): void {
  session.queue = [];
  release(session);
  handOver(
    directory,
    slots.filter((slot) => slot.waiter),
  );
}

/** The process that is held for a folder: the one that is there, or one that is started. */
function held(root: string): Session {
  return heldIn(realpathSync(root));
}

/** The process that is held for the real path of a folder. */
function heldIn(directory: string): Session {
  let session = running.get(directory);
  if (!session) {
    session = start(directory);
    running.set(directory, session);
  }
  return session;
}

/**
 * The graph that the workspace has for a selection and the names that its code refers to, from the process that is held for the folder:
 * what it read is read again only when the workspace is not what it was, so a Plan that reads its selection again before it is written
 * pays nothing when nothing changed. It has no limit of time: a request that is cancelled is waited for no more, and a read that is
 * stuck is started again by `restartAnalysis`.
 */
export function analyseInChild(root: string, selection: Selection, signal: AbortSignal): Promise<Analysis> {
  return untilDone(() => ask(held(root), "references", selection, signal), signal);
}

/** One request, to a process of its own that ends with the answer, or when the request is cancelled. */
async function once<T>(root: string, work: (session: Session) => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const session = start(realpathSync(root));
  try {
    return await work(session);
  } finally {
    sessions.delete(session);
    stop(session.child);
  }
}

/**
 * The comparison of a plan with the code, by a process of its own: this one goes on answering while the two checkouts are read and compared. It takes
 * the memory of two workspaces, so what the processes that have nothing to do hold is let go of first.
 */
export function diffInChild(request: DiffRequest, signal: AbortSignal): Promise<DiffResult> {
  for (const session of running.values()) {
    if (!session.flight && !session.queue.length) {
      release(session);
    }
  }
  return once(request.base, (session) => ask(session, "diff", request, signal), signal);
}

/**
 * Read the workspace of a folder from the start, when its process works on a request: the process is ended, the request fails with
 * why, and what waits is answered by the process that replaces it. It is how a read that is stuck is left, when the user asks for it.
 * A process that has nothing to do holds what it read, and is kept, until it has been idle for `analysisIdleMs`.
 */
export function restartAnalysis(root: string): void {
  const directory = realpathSync(root);
  const session = running.get(directory);
  if (!session?.flight) {
    return;
  }
  session.stopped = new Error(texts.plan.analysisRestarted);
  replace(directory, session, session.queue);
}

/**
 * What the `studio_graph` tool answers for a selection (the first application when it names none), without the containers: they are
 * asked for next. It reads the workspace as it is when it is asked, and an analysis that fails is thrown, as the tool reports it.
 */
export function graphInChild(
  root: string,
  applicationId: string | undefined,
  signal: AbortSignal,
): Promise<GraphResult> {
  return untilDone(() => ask(held(root), "graph", { applicationId }, signal), signal);
}

/** What the page draws of a selection before the workspace is read: `current` says that there is nothing to read. */
export type KeptSelection = {
  graph: GraphResult["structuredContent"];
  /** The containers of the Flow, when they were found. */
  containers?: ContainerEntry[];
  /** The graph of the container that is selected, when it was found: without it there is something to read. */
  container?: Graph;
  current: boolean;
};

/**
 * What the workspace of a folder was read as last for a selection, at once and without a process, or nothing when its target was not.
 * The containers are found long after the graph of their Flow, which is there without them when the read was ended in between.
 */
export async function keptSelection(
  root: string,
  { applicationId, container: containerId }: { [Name in keyof Selection]?: string | undefined },
): Promise<KeptSelection | undefined> {
  const directory = realpathSync(root);
  const read = <K extends keyof KeptAnswers>(kind: K, of: string | undefined) =>
    keptRead<KeptAnswers[K]>(directory, keptName(kind, of));
  const target = await read("graph", applicationId);
  const id = target && targetOf(target.answer);
  if (!target || id === undefined) {
    return undefined;
  }
  const listing = await read("listing", id);
  const container = containerId === undefined ? undefined : listing?.answer.graphs[containerId];
  return {
    graph: target.answer.structuredContent,
    ...(listing ? { containers: listing.answer.entries } : {}),
    ...(container ? { container } : {}),
    current: (containerId === undefined || !!container) && target.current() && (!listing || listing.current()),
  };
}

/**
 * What a request is answered with when its work is done in steps: the process says that it is not done, and the request is asked
 * again, so that what was asked in between is answered before the next step is.
 */
async function untilDone<T>(step: () => Promise<T | Pending>, signal: AbortSignal): Promise<T> {
  for (;;) {
    const answer = await step();
    if (!(typeof answer === "object" && answer !== null && "pending" in answer)) {
      return answer;
    }
    signal.throwIfAborted();
  }
}

/** What the `studio_containers` tool answers: the containers that a Flow lists, none for a Behavior or for an ID that is none. */
export function containersInChild(
  root: string,
  applicationId: string,
  signal: AbortSignal,
): Promise<{ containers: ContainerEntry[] }> {
  return untilDone(() => ask(held(root), "containers", { applicationId }, signal), signal);
}

/** What the `studio_container` tool answers: the graph that the process holds for a container of a Flow, or that it has none. */
export function containerInChild(
  root: string,
  applicationId: string,
  containerId: string,
  signal: AbortSignal,
): Promise<ContainerResult> {
  return untilDone(() => ask(held(root), "container", { applicationId, containerId }, signal), signal);
}
