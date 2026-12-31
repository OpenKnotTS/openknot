import type { Progress } from "../making.ts";
import { planKnotSchema } from "../plan-knot.ts";
import type { PlanKnot } from "../plan-knot.ts";
import type { Comparison, Place, PlanRecord } from "../plans.ts";
import { texts } from "../texts/index.ts";
import { planIdentity } from "./blueprint-data.ts";
import { kindName } from "./blueprint-data/shared.ts";
import type { PlanItems } from "./blueprint/index.js";

const text = texts.planPanel;

/** What the plan says of each of its knots, by the identity of the knot, and how far each is while the plan is implemented and once it is done. */
export const planMarks = (knots: readonly PlanKnot[], progress: Progress | undefined, done: boolean) =>
  knots.map((knot, at) => ({
    identity: planIdentity(knot),
    item: {
      status: knot.status,
      making: progress?.knots[at] ?? null,
      done,
      renamed: knot.renamed === undefined ? null : { from: knot.name, to: knot.renamed },
      reason: knot.description,
    } satisfies PlanItems[string],
  }));

function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  { className, content, id }: { className?: string; content?: string; id?: string } = {},
  ...children: Node[]
) {
  const element = document.createElement(tag);
  if (className) {
    element.className = className;
  }
  if (id) {
    element.id = id;
  }
  if (content !== undefined) {
    element.textContent = content;
  }
  element.append(...children);
  return element;
}

const listOf = (entries: readonly string[]) =>
  make("ul", { className: "plan-entries" }, ...entries.map((content) => make("li", { content })));

/** A line of the panel, which shows what is under it when it is opened. The key is what it is of, from one drawing to the next. */
function disclosure(key: string, className: string, head: Node[], detail: Node[]) {
  const summary = make("summary", { className: `plan-line ${className}`.trim() }, ...head);
  const element = make("details", {}, summary, make("div", { className: "plan-detail" }, ...detail));
  element.dataset.key = key;
  return { element, summary };
}

const steps = ["wire", "code", "test", "review"] as const;
type Step = (typeof steps)[number];

/**
 * The step that the implementation of a plan is in, or nothing when it is through all of them. The files tell of the knots and the
 * comparisons of the graph: once every body is written the tests are next, until the graph is compared.
 */
function stepOf({ comparison, done }: PlanRecord, progress: Progress | undefined): Step | undefined {
  if (done || (comparison?.step === "end" && comparison.agreed)) {
    return undefined;
  }
  if (!comparison || (comparison.step === "wire" && !comparison.agreed)) {
    return "wire";
  }
  if (!progress || progress.knots.some((making) => making !== null && making !== "made")) {
    return "code";
  }
  return comparison.step === "end" ? "review" : "test";
}

/** Where the implementation stands, in one line: the knots that are being written, else what the last comparison or the step says. */
function standing(
  { knots, work, comparison, layers }: PlanRecord & { work: NonNullable<PlanRecord["work"]> },
  progress: Progress | undefined,
  wired: boolean,
): { state: "working" | "different"; content: string } {
  const writing = knots.flatMap(({ name, renamed = name }, at) => (progress?.knots[at] === "writing" ? [renamed] : []));
  if (writing.length) {
    return { state: "working", content: text.writing(writing) };
  }
  if (comparison && !comparison.agreed) {
    return { state: "different", content: text.different(comparison.step) };
  }
  if (wired) {
    return { state: "working", content: text.wired };
  }
  const through = texts.layers.names[work.through] ?? work.through;
  if (comparison?.step !== "end") {
    return { state: "working", content: text.implementing(through) };
  }
  const at = layers.findIndex(({ layer }) => layer === work.through);
  const pending = layers.flatMap(({ layer, state }, index) =>
    index > at && state !== "none" ? [texts.layers.names[layer] ?? layer] : [],
  );
  return { state: "working", content: text.agreedThrough(through, pending) };
}

/**
 * What the code has against the plan, on a card: a line for each kind, which counts it and opens to its entries. An entry that is
 * somewhere is a link there: to its knot, or else to its file.
 */
function differences(comparison: Comparison, open: (place: Place) => void) {
  const { places = {} } = comparison;
  const entryOf = (entry: string) => {
    const place = places[entry];
    if (!place) {
      return make("li", { content: entry });
    }
    const link = make("button", { className: "plan-link", content: entry });
    link.type = "button";
    link.onclick = () => open(place);
    return make("li", {}, link);
  };
  const kinds = (["missing", "unexpected", "conflicts", "problems", "guards", "outside", "tests"] as const).flatMap(
    (kind) => {
      const entries = comparison[kind];
      if (!entries?.length) {
        return [];
      }
      const { element } = disclosure(
        kind,
        "",
        [make("h3", { content: text.differences[kind] }), make("small", { content: String(entries.length) })],
        [make("ul", { className: "plan-entries" }, ...entries.map(entryOf))],
      );
      element.className = `plan-difference plan-${kind}`;
      return [element];
    },
  );
  return kinds.length ? [make("section", { id: "plan-differences", className: "plan-card" }, ...kinds)] : [];
}

/** The layers that the plan changes, on a card, in the order that they are built: where each stands, and what it lacks. */
function layersCard(layers: PlanRecord["layers"]) {
  return layers.length
    ? [
        make(
          "ul",
          { id: "plan-layers", className: "plan-card plan-layers" },
          ...layers.map(({ layer, state, missing }) => {
            const item = make(
              "li",
              {},
              make("strong", { content: texts.layers.names[layer] ?? layer }),
              make("small", { content: text.layerStates[state] }),
              ...(missing.length ? [listOf(missing)] : []),
            );
            item.dataset.state = state;
            return item;
          }),
        ),
      ]
    : [];
}

/** The panel of the plan of the chat: what it changes, where each layer stands, and, once it is implemented, how the code differs. */
export function planPanel(hooks: {
  focus(knot: PlanKnot): void;
  open(place: Place): void;
  plan(): void;
  flow(): void;
}) {
  const title = make("h2", { id: "plan-title", content: text.title });
  /** What the graph shows, which the user chooses between while the chat has a flow: the plan, or the flow, told from its start. */
  const shows = make("div", { id: "plan-shows", className: "view-switch" });
  shows.setAttribute("role", "group");
  shows.setAttribute("aria-label", text.shows.label);
  shows.hidden = true;
  const shown = (["plan", "flow"] as const).map((what) => {
    const button = make("button", { content: text.shows[what] });
    button.type = "button";
    button.onclick = () => hooks[what]();
    shows.append(button);
    return { what, button };
  });
  const narrating = (on: boolean) => {
    for (const { what, button } of shown) {
      button.setAttribute("aria-pressed", String((what === "flow") === on));
    }
  };
  narrating(false);
  const body = make("div", { id: "plan-body", className: "plan-body" });
  body.tabIndex = 0;
  const empty = make("p", { className: "plan-empty", content: text.empty });
  body.append(empty);

  /**
   * How far the implementation is: it stays in view above the rest of the panel, and changes without it. The steps are a marker each
   * with a line to the next, as the knots of the graph are, and stay the same elements, so that what changes in them is seen to.
   */
  const stepItems = steps.map((step) => {
    const marker = make("i", { className: "plan-step-marker" });
    marker.setAttribute("aria-hidden", "true");
    return make("li", {}, marker, make("span", { content: text.steps[step] }));
  });
  let status = make("p", { id: "plan-status", className: "plan-status" });
  const progress = make(
    "section",
    { id: "plan-progress", className: "plan-progress" },
    make("ol", { className: "plan-steps" }, ...stepItems),
    status,
  );
  progress.setAttribute("aria-label", text.implementation);
  progress.hidden = true;

  /** A knot is its name, and what it is and what changes in it are under it while it is open: one at a time, the one that the graph goes to. */
  const row = (knot: PlanKnot) => {
    const name = make("span", { content: knot.renamed ?? knot.name });
    name.title = name.textContent;
    const { element, summary } = disclosure(
      planIdentity(knot),
      "plan-knot",
      [name],
      [
        make("small", { className: "plan-kind", content: kindName(knot.kind) }),
        ...(knot.renamed === undefined
          ? []
          : [make("p", { className: "plan-renames", content: text.renames(knot.name, knot.renamed) })]),
        ...(knot.description ? [make("p", { content: knot.description })] : []),
      ],
    );
    element.name = "plan-knot";
    summary.onclick = () => {
      if (!element.open) {
        hooks.focus(knot);
      }
    };
    return element;
  };

  /**
   * What the plan changes, on a card that is one line until it is opened: the line counts the knots by what happens to them, and they
   * are under it.
   */
  const changesCard = (knots: readonly PlanKnot[]) => {
    const groups = planKnotSchema.shape.status.options.flatMap((status) => {
      const those = knots.filter((knot) => knot.status === status);
      return those.length ? [{ status, those, title: text.groups[status](those.length) }] : [];
    });
    if (!groups.length) {
      return [];
    }
    const { element } = disclosure(
      "changes",
      "plan-changes",
      [
        make("strong", { content: text.changes }),
        make("small", { content: String(knots.length) }),
        make(
          "span",
          { className: "plan-counts" },
          ...groups.map(({ status, those, title }) => {
            const count = make("span", {
              className: `review-${status}`,
              content: `${text.marks[status]}${those.length}`,
            });
            count.title = title;
            return count;
          }),
        ),
      ],
      groups.map(({ status, those, title }) =>
        make(
          "section",
          { className: `plan-knots review-${status}` },
          make("h3", { content: title }),
          ...those.map(row),
        ),
      ),
    );
    element.id = "plan-changes";
    element.className = "plan-card";
    return [element];
  };

  return {
    mount(panel: HTMLElement) {
      panel.setAttribute("aria-labelledby", title.id);
      panel.append(make("header", { className: "plan-head" }, title, shows), progress, body);
    },
    /** The graph tells a flow, or does not any more. */
    narrating,
    progress(plan: PlanRecord | undefined, now: Progress | undefined) {
      progress.hidden = !plan?.work;
      if (!plan?.work) {
        return;
      }
      const current = stepOf(plan, now);
      const at = current === undefined ? steps.length : steps.indexOf(current);
      const told = now?.knots.filter((making) => making !== null) ?? [];
      const made = told.filter((making) => making === "made").length;
      const counted = told.length > 0 && (current === "wire" || current === "code");
      const { work, done } = plan;
      const stands = done
        ? { state: "done", content: text.done }
        : standing({ ...plan, work }, now, current === "wire" && counted && made === told.length);
      progress.dataset.state = stands.state;
      for (const [index, item] of stepItems.entries()) {
        item.dataset.state = index < at ? "done" : index === at ? "current" : "todo";
        if (index === at) {
          item.setAttribute("aria-current", "step");
        } else {
          item.removeAttribute("aria-current");
        }
        // The line to the next step is as full as the step is far.
        item.style.setProperty("--made", String(index < at ? 1 : index === at && counted ? made / told.length : 0));
      }
      const content = counted ? text.counted(made, told.length, stands.content) : stands.content;
      // Another thing to say is another line, which comes in: the same one stays as it is.
      if (status.textContent !== content) {
        const next = make("p", { id: status.id, className: status.className, content });
        status.replaceWith(next);
        status = next;
      }
    },
    show(plan: PlanRecord | undefined) {
      const top = body.scrollTop;
      title.textContent = plan?.knots.length || plan?.questions.length ? plan.title : text.title;
      shows.hidden = !plan?.flow;
      if (!plan) {
        body.replaceChildren(empty);
        return;
      }
      // What the user opened and closed stays so when the plan goes on, and what they are at has the focus.
      const at = document.activeElement?.closest<HTMLElement>("#plan-body details")?.dataset.key;
      const opened = new Map([...body.querySelectorAll("details")].map(({ dataset, open }) => [dataset.key, open]));
      // The layers say what is ready to implement, which is nothing once all of it is in the code.
      const layers = plan.done ? [] : plan.layers.filter(({ state }) => state !== "none");
      body.replaceChildren(
        ...layersCard(layers),
        ...(plan.comparison ? differences(plan.comparison, hooks.open) : []),
        ...changesCard(plan.knots),
      );
      if (!body.childElementCount) {
        body.append(empty);
      }
      for (const details of body.querySelectorAll("details")) {
        details.open = !!opened.get(details.dataset.key);
        if (details.dataset.key === at) {
          details.querySelector("summary")!.focus({ preventScroll: true });
        }
      }
      body.scrollTop = top;
    },
  };
}
