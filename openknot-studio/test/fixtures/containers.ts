import { graphResult, withApplicationGraphs } from "../../src/application-graph.ts";
import type { ApplicationTarget, Selection } from "../../src/application-graph.ts";
import type { ContainerEntry, Graph, Launch } from "../../src/graph.ts";
import { discoveredKinds, withStaticTargets } from "../../src/static-graph.ts";
import assert from "node:assert/strict";

/** What `studio_graph` answers for a workspace, read in this process: the first target when none is named. */
export const applicationGraph = (root: string, applicationId?: string) =>
  withStaticTargets(root, undefined, (targets, describe) => graphResult(root, applicationId, targets, describe));

/** A container that a Flow lists, with the graph of its own. */
export type ContainerGraph = ContainerEntry & { graph: Graph };

/** A Flow or Behavior of a workspace with the graph of its own, and the containers that it lists with the graph of each. */
export type FlowGraph = Graph & { containers: ContainerGraph[] };

/** The targets of the picker in its order, which is by their kind. */
const inPickerOrder = (targets: ApplicationTarget[]) =>
  targets.toSorted((a, b) => discoveredKinds.indexOf(a.kind) - discoveredKinds.indexOf(b.kind));

const containersOf = (target: ApplicationTarget): ContainerGraph[] =>
  target.containers().map(({ id, name, file, line, launch, ambiguous, describe }) => ({
    id,
    name,
    file,
    line,
    launch: launch!,
    ...(ambiguous ? { ambiguous } : {}),
    graph: describe(),
  }));

/** What `studio_graph`, `studio_containers` and `studio_container` tell of a target, read from one snapshot: the first target when none is named. */
export const flowGraph = (root: string, applicationId?: string): Promise<FlowGraph> =>
  withApplicationGraphs(root, [], (targets) => {
    const target = inPickerOrder(targets).find(({ id }) => applicationId === undefined || id === applicationId);
    assert.ok(target, "the workspace has the target");
    return { ...target.describe(), containers: containersOf(target) };
  });

/** Every Flow and Behavior that a workspace has in the picker, each with the same, read from one snapshot. */
export const targetsOf = (root: string) =>
  withApplicationGraphs(root, [], (targets) =>
    inPickerOrder(targets).map((target) => ({
      name: target.name,
      graph: target.describe(),
      containers: containersOf(target),
    })),
  );

/** What a workspace offers to select: each target of the picker, and each container of each Flow, with what tells it to people. */
export type Offered = Selection & { name: string; file: string; launch?: Launch; graph?: Graph };

export const selectionsOf = (root: string) =>
  withApplicationGraphs(root, [], (targets) =>
    inPickerOrder(targets).flatMap((target): Offered[] => [
      { applicationId: target.id, name: target.name, file: target.file },
      ...containersOf(target).map(({ id, name, file, launch, graph }) => ({
        applicationId: target.id,
        container: id,
        name,
        file,
        launch,
        graph,
      })),
    ]),
  );

export const launchesOf = async (root: string) =>
  (await selectionsOf(root)).filter(({ container }) => container !== undefined);

/** The first container that a workspace lists: what the picker selected of the application of a workspace that has one. */
export const firstContainer = async (root: string) => {
  const [first] = await launchesOf(root);
  assert.ok(first, "the workspace has a container");
  return first;
};

/** What a tool is given of what the picker offers, which says more of it. */
const selectionOf = ({ applicationId, container }: Selection): Selection => ({
  applicationId,
  ...(container === undefined ? {} : { container }),
});

/** The first Flow or Behavior target of a checkout, as a selection: what a checkout with no launch is tested with. */
export async function targetSelection(root: string) {
  const [target] = await selectionsOf(root);
  assert.ok(target, "the checkout has a target");
  return selectionOf(target);
}

/**
 * The Flow of a checkout, and the selection of its container that the checkout is tested with: the one that `file` holds, or the first
 * that the Flow lists. A checkout without one is no checkout of a container.
 */
export async function containerSelections(root: string, file?: string) {
  const offered = await selectionsOf(root);
  const flow = offered.find(({ container }) => container === undefined);
  assert.ok(flow, "the checkout has a Flow");
  const container = offered.find((one) => one.container !== undefined && (file === undefined || one.file === file));
  assert.ok(container, `${file ?? "the checkout"} holds a container`);
  return { flow: selectionOf(flow), selection: selectionOf(container) };
}
