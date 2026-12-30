import type { Progress } from "../making.ts";
import type { PlanKnot } from "../plan-knot.ts";
import type { Comparison, PlanRecord } from "../plans.ts";
import { texts } from "../texts/index.ts";
import { planIdentity } from "./blueprint-data.ts";
import { kindName } from "./blueprint-data/shared.ts";
import type { PlanItems } from "./blueprint/index.js";

const text = texts.planPanel;
const statuses = { new: "new", modify: "change", rename: "rename", remove: "remove" } as const;

/** What the plan says of each of its knots, by the identity of the knot, and how far each is while the plan is implemented and once it is done. */
export const planMarks = (knots: readonly PlanKnot[], progress: Progress | undefined, done: boolean) =>
  knots.map((knot, at) => ({
    identity: planIdentity(knot),
    item: {
      status: statuses[knot.status],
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

/** Where the plan stands, in one line, and whether that is something for the user to look at. */
function standing({ work, comparison, done, layers }: PlanRecord): { state: string; content: string } | undefined {
  if (done || !work) {
    return undefined;
  }
  const through = texts.layers.names[work.through] ?? work.through;
  if (comparison && !comparison.agreed) {
    return { state: "different", content: text.different(comparison.step) };
  }
  if (comparison?.step !== "end") {
    return { state: "working", content: text.implementing(through) };
  }
  const at = layers.findIndex(({ layer }) => layer === work.through);
  const pending = layers.flatMap(({ layer, state }, index) =>
    index > at && state !== "none" ? [texts.layers.names[layer] ?? layer] : [],
  );
  return { state: "working", content: text.agreedThrough(through, pending) };
}

/** What the code has against the plan, each kind of difference that there is with its title. */
function differences({ missing, unexpected, conflicts, outside, guards, tests }: Comparison) {
  return (
    [
      ["missing", missing],
      ["unexpected", unexpected],
      ["conflicts", conflicts],
      ["guards", guards],
      ["outside", outside],
      ["tests", tests],
    ] as const
  ).flatMap(([kind, entries]) =>
    entries.length
      ? [
          make(
            "section",
            { className: `plan-difference plan-${kind}` },
            make("h3", { content: text.differences[kind] }),
            listOf(entries),
          ),
        ]
      : [],
  );
}

/** The panel of the plan of the chat: what it changes, where each layer stands, and, once it is implemented, how the code differs. */
export function planPanel(hooks: { focus(knot: PlanKnot): void; replay(): void; close(): void }) {
  const title = make("h2", { id: "plan-title", content: text.title });
  const close = make("button", { className: "btn plan-close", content: "×" });
  close.type = "button";
  close.title = text.close;
  close.setAttribute("aria-label", text.close);
  close.onclick = () => hooks.close();
  const body = make("div", { id: "plan-body", className: "plan-body" });
  body.tabIndex = 0;
  const empty = make("p", { className: "plan-empty", content: text.empty });
  body.append(empty);

  /** How far the implementation is: it stays in view above the rest of the panel, and changes without it. */
  const progress = make("section", { id: "plan-progress", className: "plan-progress" });
  progress.setAttribute("aria-label", text.implementation);
  progress.hidden = true;

  const row = (knot: PlanKnot) => {
    const button = make(
      "button",
      { className: `plan-knot review-${statuses[knot.status]}` },
      make("strong", {
        content: knot.renamed === undefined ? knot.name : text.renames(knot.name, knot.renamed),
      }),
      make("small", { content: kindName(knot.kind) }),
      make("span", { content: knot.description }),
    );
    button.type = "button";
    button.onclick = () => hooks.focus(knot);
    return button;
  };

  return {
    mount(panel: HTMLElement) {
      panel.setAttribute("aria-labelledby", title.id);
      panel.append(make("header", { className: "plan-head" }, title, close), progress, body);
    },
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
      const writing = plan.knots.flatMap(({ name, renamed = name }, knot) =>
        now?.knots[knot] === "writing" ? [renamed] : [],
      );
      const line = writing.length
        ? text.writing(writing)
        : current === "wire" && counted && made === told.length
          ? text.wired
          : undefined;
      progress.replaceChildren(
        make(
          "ol",
          { className: "plan-steps" },
          ...steps.map((step, index) => {
            const item = make("li", {
              content: step === current && counted ? `${text.steps[step]} ${made}/${told.length}` : text.steps[step],
            });
            item.dataset.state = index < at ? "done" : index === at ? "current" : "todo";
            if (index === at) {
              item.setAttribute("aria-current", "step");
              item.style.setProperty("--made", String(counted ? made / told.length : 0));
            }
            return item;
          }),
        ),
        ...(line ? [make("p", { className: "plan-writing", content: line })] : []),
        ...(plan.done ? [make("p", { id: "plan-done", className: "plan-done", content: text.done })] : []),
      );
    },
    show(plan: PlanRecord | undefined) {
      const top = body.scrollTop;
      title.textContent = plan?.knots.length || plan?.questions.length ? plan.title : text.title;
      if (!plan) {
        body.replaceChildren(empty);
        return;
      }
      const now = standing(plan);
      const status = now && make("p", { id: "plan-status", className: "plan-status", content: now.content });
      if (status) {
        status.dataset.state = now.state;
      }
      // The layers say what is ready to implement, which is nothing once all of it is in the code.
      const layers = plan.done ? [] : plan.layers.filter(({ state }) => state !== "none");
      const list = make(
        "ul",
        { id: "plan-layers", className: "plan-layers" },
        ...layers.map(({ layer, state, missing }) => {
          const item = make(
            "li",
            {},
            make("strong", { content: texts.layers.names[layer] ?? layer }),
            make("span", { className: "plan-layer-state", content: text.layerStates[state] }),
            ...(missing.length ? [listOf(missing)] : []),
          );
          item.dataset.state = state;
          return item;
        }),
      );
      const replay =
        plan.flow && make("button", { id: "plan-flow", className: "btn", content: text.flow(plan.flow.title) });
      if (replay) {
        replay.type = "button";
        replay.onclick = () => hooks.replay();
      }
      const groups = (["new", "modify", "rename", "remove"] as const).flatMap((wanted) => {
        const knots = plan.knots.filter(({ status }) => status === wanted);
        return knots.length
          ? [
              make(
                "section",
                { className: "plan-knots" },
                make("h3", { content: text.groups[wanted](knots.length) }),
                ...knots.map(row),
              ),
            ]
          : [];
      });
      body.replaceChildren(
        ...(status ? [status] : []),
        ...(replay ? [replay] : []),
        ...(plan.comparison ? differences(plan.comparison) : []),
        ...(layers.length ? [list] : []),
        ...groups,
      );
      if (!body.childElementCount) {
        body.append(empty);
      }
      body.scrollTop = top;
    },
  };
}
