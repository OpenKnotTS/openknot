import type { Definition, Lifetime } from "../providers.ts";
import { observesLifecycle } from "../providers.ts";
import type { ResolvedGraph } from "./composition.ts";

/** A resource to acquire and the resources of the same acquisition it waits for. */
export interface AcquisitionStep {
  readonly key: object;
  readonly after: readonly object[];
}

/** What opens when: the acquisition plans of resources and intake, and the singletons built around them. */
export function planAcquisitions(
  graph: ResolvedGraph,
  input: {
    readonly paths: ReadonlyMap<object, readonly string[]>;
    readonly resourceOrder: readonly Definition[];
    readonly serviceRoots: readonly Definition[];
  },
) {
  const { keyFor, providers, overrides, edges, deferred, wrapperEdges, definitions } = graph;
  const { paths } = input;

  // Resources need no list: every one the application reaches is acquired, singletons once at startup and
  // scoped ones for each scope. Each waits only for what it must: the resources it depends on, even through
  // other definitions, and the resources resourceOrder puts before it. Everything else is acquired in parallel.
  const dependencies = (key: object) => [...(edges.get(key) ?? []), ...wrapperEdges(key)];
  // The graph is fixed. A resource participates in the application plan and again in each scope that selects it.
  const resourceDependencies = new Map<object, readonly object[]>();
  function nearestResources(identity: object): readonly object[] {
    const known = resourceDependencies.get(identity);
    if (known) {
      return known;
    }
    const found: object[] = [];
    const visited = new Set<object>();
    function visit(key: object) {
      for (const { identity: dependency } of dependencies(key)) {
        if (dependency === undefined || visited.has(dependency) || overrides.has(dependency)) {
          continue;
        }
        visited.add(dependency);
        if (providers.get(dependency)?.kind === "resource") {
          found.push(dependency);
        } else {
          visit(dependency);
        }
      }
    }
    visit(identity);
    resourceDependencies.set(identity, found);
    return found;
  }
  /** For each resource of a set, the resources of the same set it must wait for. */
  function acquisitionPlan(members: readonly object[], first: readonly object[] = []): readonly AcquisitionStep[] {
    const included = new Set(members);
    const after = new Map(
      members.map((member) => [member, nearestResources(member).filter((dependency) => included.has(dependency))]),
    );

    // resourceOrder: each listed resource, with what it needs and nothing acquired before, one after another;
    // every other resource waits for the last of them. A listed resource that an earlier one already needs is
    // acquired in that one's group, so each group is headed by the listed resource that opened it, which completes
    // after everything in its group.
    const heads: object[] = [];
    const groups = new Map<object, number>();

    for (const resource of first) {
      if (!included.has(resource) || groups.has(resource)) {
        continue;
      }

      const index = heads.push(resource) - 1;
      const pending = [resource];

      for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        if (groups.has(next)) {
          continue;
        }

        groups.set(next, index);
        pending.push(...(after.get(next) ?? []));
      }
    }

    return members.map((key) => {
      const group = groups.get(key);
      const barrier = group === undefined ? heads.at(-1) : group > 0 ? heads[group - 1] : undefined;
      const waits = after.get(key) ?? [];
      return { key, after: barrier === undefined || waits.includes(barrier) ? waits : [...waits, barrier] };
    });
  }

  function acquired(lifetime: Lifetime): object[] {
    return [...paths.keys()].filter((identity) => {
      const provider = providers.get(identity);
      return provider?.kind === "resource" && provider.lifetime === lifetime && !overrides.has(identity);
    });
  }

  const firstKeys = input.resourceOrder.map((reference) => keyFor(reference));

  /** Classify each shared dependency once. A decision stops the walk, otherwise follow its construction edges. */
  function dependsOn(decide: (dependency: object) => boolean | undefined) {
    const results = new Map<object, boolean>();
    function reaches(key: object): boolean {
      const known = results.get(key);
      if (known !== undefined) {
        return known;
      }
      // Validation reports cyclic construction dependencies. Do not follow a back edge while planning that graph.
      results.set(key, false);
      const result = dependencies(key).some(
        ({ identity }) => identity !== undefined && !overrides.has(identity) && (decide(identity) ?? reaches(identity)),
      );
      results.set(key, result);
      return result;
    }
    return reaches;
  }

  // Intake brings work into the application: it opens after singletons and closes before scopes drain, so work
  // never meets a closed dependency. Sources open before what else leads to an execution, such as a server, and
  // close after it, so a request still running can reach them, unless resourceOrder lists them otherwise. Each opens
  // alone, in that order and then in module order, and closes in reverse. A resource that depends on intake leads to
  // an execution itself, so ordinary resources never wait for it.
  const reachesExecution = dependsOn((key) => (definitions.get(key)?.opensScope ? true : undefined));
  const singletonResources = acquired("singleton");
  const isSource = (key: object): boolean => definitions.get(key)?.source === true;
  const intakeKeys = [
    ...singletonResources.filter(isSource),
    ...singletonResources.filter((key) => !isSource(key) && reachesExecution(key)),
  ];
  const intakeSet = new Set(intakeKeys);
  const ordinaryResources = acquisitionPlan(
    singletonResources.filter((key) => !intakeSet.has(key)),
    firstKeys,
  );
  // What the units that observe the lifecycle need, with everything it waits for, opens before the rest.
  const observers = [...paths.keys()].filter(observesLifecycle);
  const observed = new Set(observers.flatMap((key) => (overrides.has(key) ? [] : nearestResources(key))));
  const waits = new Map(ordinaryResources.map(({ key, after }) => [key, after]));
  for (const key of observed) {
    for (const dependency of waits.get(key) ?? []) {
      observed.add(dependency);
    }
  }
  const observerResources = ordinaryResources.filter(({ key }) => observed.has(key));
  const resources = ordinaryResources
    .filter(({ key }) => !observed.has(key))
    .map(({ key, after }) => ({ key, after: after.filter((dependency) => !observed.has(dependency)) }));
  const intakeOrder = [...new Set([...firstKeys.filter((key) => intakeSet.has(key)), ...intakeKeys])];
  const intake = acquisitionPlan(intakeOrder, intakeOrder);
  const scopeResources = acquisitionPlan(acquired("scoped"), firstKeys);

  /**
   * A scope's own resource list: each through what builds it, once, with the scoped resources it depends on,
   * acquired in parallel by the same dependencies and in resourceOrder's order.
   */
  function scopeAcquisitionPlan(references: readonly Definition[]): readonly AcquisitionStep[] {
    const members = new Set<object>();
    const include = (key: object): void => {
      if (members.has(key) || overrides.has(key)) {
        return;
      }

      members.add(key);

      for (const dependency of nearestResources(key)) {
        if (providers.get(dependency)?.lifetime === "scoped") {
          include(dependency);
        }
      }
    };

    for (const reference of references) {
      include(keyFor(reference));
    }

    return acquisitionPlan([...members], firstKeys);
  }

  /**
   * The scoped resources an execution root may need, through every branch it may take: construction dependencies
   * and decorations, a bound optional dependency included, and the deferred references of everything that executes
   * in this scope. The root executes here; a definition that opens scopes of
   * its own acquires its deferred dependencies there. It predicts no branch; it leaves out what the root cannot reach.
   */
  function rootAcquisitionPlan(root: Definition): readonly AcquisitionStep[] {
    const rootKey = keyFor(root);
    const members: object[] = [];
    const visited = new Set<object>();
    const pending = [rootKey];

    for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
      if (visited.has(key) || overrides.has(key)) {
        continue;
      }

      visited.add(key);

      const provider = providers.get(key);

      if (provider?.kind === "resource" && provider.lifetime === "scoped") {
        members.push(key);
      }

      const ownScope = key !== rootKey && definitions.get(key)?.opensScope === true;

      for (const edge of [
        ...(edges.get(key) ?? []),
        ...wrapperEdges(key),
        ...(ownScope ? [] : (deferred.get(key) ?? [])),
      ]) {
        if (edge.identity !== undefined) {
          pending.push(edge.identity);
        }
      }
    }

    return acquisitionPlan(members, firstKeys);
  }

  // Every reachable singleton is built at startup, so a failing factory stops startup instead of a first call.
  const reachableSingletons = [...new Set([...input.serviceRoots.map(keyFor), ...paths.keys()])].filter((identity) => {
    const provider = providers.get(identity);
    return (
      provider?.lifetime === "singleton" &&
      (provider.kind === "unit" || provider.kind === "collection") &&
      // Listing a contract alone does not construct it; validation reports the ones something requires.
      !provider.required &&
      !overrides.has(identity)
    );
  });
  // A singleton built from an intake resource's value waits for it; all the others are ready before intake opens.
  const dependsOnIntake = dependsOn((key) =>
    providers.get(key)?.kind === "resource" ? intakeSet.has(key) : undefined,
  );
  const startupSingletons: object[] = [];
  const intakeSingletons: object[] = [];
  for (const identity of reachableSingletons) {
    const needsIntake = intakeSet.size > 0 && dependsOnIntake(identity);
    (needsIntake ? intakeSingletons : startupSingletons).push(identity);
  }

  return {
    observers,
    observerResources,
    resources,
    scopeResources,
    intake,
    scopeAcquisitionPlan,
    rootAcquisitionPlan,
    startupSingletons,
    intakeSingletons,
  };
}
