import { nodeIdentity } from "../src/identity.ts";
import { texts } from "../src/texts/index.ts";
import { knotBox, descriptionPixels } from "../src/ui/knot-size.ts";
import { flow } from "./fixtures/blueprint-frames.ts";
import { declaring, definition, openPage } from "./fixtures/blueprint-page.ts";
import { choosePick } from "./fixtures/blueprint-picker.ts";
import { apart, named, opens, sceneAtRest, settled } from "./fixtures/blueprint-scene.ts";
import { planOf, plannedKnot } from "./fixtures/chat.ts";
import { skip, startBrowser } from "./fixtures/host-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

type Definition = ReturnType<typeof definition>;
type Relations = {
  events?: { type: string }[];
  raises?: { type: string; expected?: boolean }[];
  models?: { name: string; id: number }[];
};
const operation = (id: number, name: string, relations: Relations) =>
  ({ ...definition(id, "operation", name), ...relations }) as unknown as Definition;

describe(
  "No knot says a summary: every knot is as high as a plain knot, and the open knot says its sections beside it",
  { skip },
  () => {
    let started: Awaited<ReturnType<typeof startBrowser>>;
    before(async () => {
      started = await startBrowser();
    });
    after(() => started?.browser.close());

    type Opened = Awaited<ReturnType<typeof openPage>>;
    const nodes = ({ studio }: Opened) => studio.locator(".node:not(.inactive)");
    const summaries = ({ studio }: Opened) => studio.locator(".knot-summary, .summary-line").count();
    /** The size that each knot that is shown has on the page, before the camera scales it. */
    const sizes = (opened: Opened) =>
      nodes(opened).evaluateAll((all) =>
        all.map((el) => ({
          name: el.querySelector(".node-name")!.textContent!,
          selected: el.classList.contains("selected"),
          passive: el.classList.contains("passive"),
          size: `${(el as HTMLElement).offsetWidth}x${(el as HTMLElement).offsetHeight}`,
          // Measure the rows themselves. The decorative blur extends beyond the hit area.
          holds: [...el.children].every(
            (row) => row.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom,
          ),
        })),
      );
    const plain = `${knotBox(false).width}x${knotBox(false).height}`;

    // A model with ten operations, which publish events and raise errors, an event that two listeners listen to, and a command
    // that publishes through a publisher, below an exposure.
    const definitions = () => [
      definition(1, "model", "Activity"),
      ...Array.from({ length: 10 }, (_, i) =>
        operation(2 + i, `job${i}`, {
          events: [{ type: `Done${i}` }, { type: "Closed" }],
          raises: [{ type: "Gone", expected: true }],
          models: [{ name: "Activity", id: 1 }],
        }),
      ),
      { ...definition(20, "listener", "onClosed"), listens: [{ type: "Closed" }] } as unknown as Definition,
      { ...definition(21, "listener", "onClosedToo"), listens: [{ type: "Closed" }] } as unknown as Definition,
      definition(22, "publisher", "store"),
      definition(23, "command", "handler", [22]),
      definition(24, "expose", "endpoint", [23]),
    ];

    test("no knot says a summary, in the Application, in Flow, and in every kind of Behavior", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions() });
      await named(opened, "endpoint").click();
      await opens(opened, "endpoint");
      await named(opened, "handler").waitFor();
      await settled(opened);
      assert.equal(await summaries(opened), 0);
      assert.deepEqual(
        (await sizes(opened)).filter(({ selected }) => !selected).map(({ size }) => size),
        [plain],
      );

      await flow(opened);
      await settled(opened);
      assert.equal(await summaries(opened), 0);

      await opened.studio.locator("#graph-view").selectOption("behavior");
      await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
      await opened.studio.locator("#group-by-model").check();
      await named(opened, "Activity").click();
      await named(opened, "job9").waitFor();
      await settled(opened);
      assert.equal(await summaries(opened), 0);

      await choosePick(opened.studio, "event");
      await opened.studio.locator("#headline").filter({ hasText: "Behavior · Event" }).waitFor();
      await named(opened, "Closed").waitFor();
      await settled(opened);
      assert.equal(await summaries(opened), 0);
    });

    test("a name takes two lines at most, and the part that tells it from those alike has the second", async (t) => {
      const names = {
        'activityStreamSubscriber("watch:ended-executions.all", null)': [
          "activityStreamSubscriber(",
          '"watch:ended-executions.all", null)',
        ],
        "access.requires.watch:announcements": ["access.requires.", "watch:announcements"],
        endEngagementsListener: ["end", "Engagements", "Listener"],
      };
      const opened = await openPage(started, t, {
        definitions: Object.keys(names).map((name, i) => definition(i + 1, "guard", name)),
        height: 900,
      });
      await opened.studio.locator("#graph-view").selectOption("flow");
      await choosePick(opened.studio, "guard");
      for (const [name, parts] of Object.entries(names)) {
        const shown = await named(opened, name)
          .locator(".node-name")
          .evaluate((element) => ({
            parts: element.innerHTML.split("<wbr>").map((part) => part.replaceAll("&quot;", '"')),
            lines: element.clientHeight / Number.parseFloat(getComputedStyle(element).lineHeight),
          }));
        assert.deepEqual(shown.parts, parts);
        assert.ok(shown.lines < 2.1, `${name}: ${shown.lines} lines`);
      }
    });

    test("a knot that has guards is wrapped, names the only one or says how many they are, and shows all of them under the pointer", async (t) => {
      const guarded = (id: number, kind: string, name: string, entries: { name: string; id?: number }[]) =>
        ({ ...definition(id, kind, name), sections: [{ name: "guards", entries }] }) as unknown as Definition;
      const opened = await openPage(started, t, {
        definitions: [
          guarded(1, "expose", "secured", [{ name: "access", id: 4 }, { name: "tenant" }]),
          guarded(2, "topic", "news", [{ name: "access", id: 4 }]),
          definition(3, "expose", "open"),
          definition(4, "guard", "access.requires.read:news"),
        ],
        height: 900,
      });
      await settled(opened);
      // A guard that the analysis does not resolve guards the knot too.
      for (const [name, guards, label] of [
        ["secured", ["access.requires.read:news", "tenant"], texts.engine.guards(2)],
        ["news", ["access.requires.read:news"], "access.requires.read:news"],
      ] as const) {
        const card = named(opened, name);
        assert.ok((await card.getAttribute("aria-label"))!.includes(texts.engine.guardedBy([...guards])));
        const wrap = (await card.locator(".node-guarded").boundingBox())!;
        const text = (await card.locator(".node-copy").boundingBox())!;
        assert.ok(wrap.x < text.x && wrap.x + wrap.width > text.x + text.width, "the line is around what it says");
        const seal = (await card.locator(".guard-seal").boundingBox())!;
        assert.ok(wrap.y < text.y && seal.y > text.y + text.height, "the seal is below what it says");
        const list = card.locator(".guard-list");
        assert.equal(await card.locator(".guard-label").textContent(), label);
        assert.ok(!(await list.isVisible()));
        await card.hover();
        assert.ok(await list.isVisible());
        assert.deepEqual(await list.locator("span").allInnerTexts(), guards);
        await opened.page.mouse.move(0, 0);
      }
      assert.equal(await named(opened, "open").locator(".node-guarded").count(), 0);
    });

    test("the guards of a knot that is open are knots, and wrap it no more: only one that has no knot does", async (t) => {
      const guarded = (id: number, kind: string, name: string, entries: { name: string; id?: number }[]) =>
        ({ ...definition(id, kind, name), sections: [{ name: "guards", entries }] }) as unknown as Definition;
      const opened = await openPage(started, t, {
        definitions: [
          guarded(1, "expose", "secured", [
            { name: "access", id: 4 },
            { name: "tenant", id: 5 },
          ]),
          guarded(2, "expose", "partly", [{ name: "access", id: 4 }, { name: "unresolved" }]),
          guarded(3, "topic", "news", [{ name: "access", id: 4 }]),
          definition(4, "guard", "access"),
          definition(5, "guard", "tenant"),
        ],
        height: 900,
      });
      const label = async (name: string) => {
        await settled(opened);
        const labels = named(opened, name).locator(".guard-label");
        return (await labels.count()) ? labels.textContent() : null;
      };
      for (const [view, name, unsaid, guards] of [
        ["application", "secured", null, ["access", "tenant"]],
        ["flow", "partly", "unresolved", ["access"]],
        ["flow", "news", null, ["access"]],
        ["flow", "secured", null, ["access", "tenant"]],
      ] as const) {
        await opened.studio.locator("#graph-view").selectOption(view);
        if (view === "flow") {
          await choosePick(opened.studio, "");
        }
        await named(opened, name).click();
        assert.equal(await label(name), unsaid, `${view}: ${name} is open`);
        for (const guard of guards) {
          assert.equal(await named(opened, guard).count(), 1, `${view}: ${guard} is a knot`);
        }
      }
      // A guard that is open is a knot too: what it guards says only the others.
      await named(opened, "access").click();
      assert.equal(await label("secured"), "tenant");
      // The knot that is closed again is wrapped by all of them.
      await opened.studio.locator("#overview").click();
      assert.equal(await label("secured"), texts.engine.guards(2));
    });

    test("the open knot lists what it leads to that is no knot beside it, and all of it when it is closed", async (t) => {
      const opened = await openPage(started, t, {
        definitions: [
          definition(1, "model", "Role"),
          {
            ...declaring(definition(2, "operation", "grant"), { models: [1] }),
            models: [{ name: "Role", id: 1 }],
            events: [{ type: "Granted" }],
          },
          definition(3, "reader", "find"),
          declaring(definition(4, "command", "run"), { requirements: [2, 3] }),
          declaring(definition(5, "expose", "api"), { handler: [4] }),
        ] as Definition[],
        height: 900,
      });
      const toggle = (name: string) => named(opened, name).locator("[data-expand]");
      const open = async (name: string) => {
        await named(opened, name).click();
        await settled(opened);
      };
      for (const view of ["application", "flow"]) {
        await opened.studio.locator("#graph-view").selectOption(view);
        await settled(opened);
        await open("api");
        assert.equal(await toggle("run").innerText(), "Requirements (2)", `${view}: the command is closed`);
        await open("run");
        const beside = (await settled(opened)).knots.map(({ name }) => name);
        const count = 2 - ["grant", "find"].filter((name) => beside.includes(name)).length;
        assert.ok(beside.includes("grant"));
        assert.deepEqual(await toggle("run").allInnerTexts(), count ? [`Requirements (${count})`] : [], view);
        if (view === "application") {
          // The model of the open operation is a knot below it, and no row beside it, as its event, which is no knot there, is.
          await open("grant");
          assert.equal(await named(opened, "Role").count(), 1);
          const rows = await named(opened, "grant").locator(".section-row strong").allInnerTexts();
          assert.ok(rows.includes("Granted") && !rows.includes("Role"), rows.join());
          await opened.studio.locator("#overview").click();
        }
      }
    });

    test("an operation lists input names and types without object syntax", async (t) => {
      const fields = [
        { name: "accountId", type: "string" },
        { name: "roles?", type: "Role[]" },
      ];
      const opened = await openPage(started, t, {
        definitions: [
          {
            ...definition(1, "operation", "save"),
            sections: [
              {
                name: "input",
                entries: [{ name: "input", value: "{ accountId: string; roles?: Role[] }", fields }],
              },
            ],
          } as Definition,
        ],
      });
      await opened.studio.locator("#graph-view").selectOption("behavior");
      await named(opened, "save").click();
      await opens(opened, "save");
      const input = opened.studio.locator(".node:not(.inactive) .detail-fields");
      assert.deepEqual(
        await input.locator("dt").allInnerTexts(),
        fields.map((f) => f.name),
      );
      assert.deepEqual(
        await input.locator("dd").allInnerTexts(),
        fields.map((f) => f.type),
      );
      assert.doesNotMatch(await input.innerText(), /[{};]/);
    });

    test("an operation separates input variants without splitting literal field unions", async (t) => {
      const opened = await openPage(started, t, {
        definitions: [
          {
            ...definition(1, "operation", "edit"),
            sections: [
              {
                name: "input",
                entries: [
                  {
                    name: "input",
                    value: '{ kind: "set"; value: string | number } | { kind: "reset" }',
                    fields: [
                      { name: "kind", type: '"set"' },
                      { name: "value", type: "string | number" },
                      { name: "kind", type: '"reset"', alternative: true },
                    ],
                  },
                ],
              },
            ],
          } as Definition,
        ],
      });
      await opened.studio.locator("#graph-view").selectOption("behavior");
      await named(opened, "edit").click();
      await opens(opened, "edit");
      const rows = opened.studio.locator(".node:not(.inactive) .detail-fields");
      assert.deepEqual(await rows.locator("dt,dd").allInnerTexts(), [
        "kind",
        '"set"',
        "value",
        "string | number",
        "or",
        "kind",
        '"reset"',
      ]);
    });

    test("an exposure lists the fields of its output under the name of their type", async (t) => {
      const opened = await openPage(started, t, {
        definitions: [
          {
            ...definition(1, "expose", "teams"),
            sections: [
              {
                name: "output",
                entries: [
                  {
                    name: "output",
                    value: "Array[Team]",
                    fields: [
                      { name: "", type: "Array[Team]" },
                      { name: "id", type: "TeamId" },
                      { name: "note?", type: "string" },
                    ],
                  },
                ],
              },
            ],
          } as Definition,
        ],
      });
      await opened.studio.locator("#graph-view").selectOption("flow");
      await named(opened, "teams").click();
      await opens(opened, "teams");
      const row = opened.studio.locator(".node:not(.inactive) .node-detail-row");
      assert.equal(await row.locator(".node-name").innerText(), "Output");
      assert.deepEqual(await row.locator("dt,dd").allInnerTexts(), ["Array[Team]", "id", "TeamId", "note?", "string"]);
    });

    test("the backdrop fades around the content without blurring the knot or intercepting clicks", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions() });
      await opened.studio.locator("#graph-view").selectOption("behavior");
      await opened.studio.locator("#group-by-model").check();
      const activity = named(opened, "Activity");
      await activity.waitFor();
      await sceneAtRest(opened.studio);
      const backdrop = await activity.evaluate((el) => {
        const style = getComputedStyle(el, "::before");
        return {
          blur: style.backdropFilter,
          mask: style.maskImage,
          pointer: style.pointerEvents,
          text: getComputedStyle(el).filter,
          width: parseFloat(style.width),
          content: parseFloat(style.getPropertyValue("--content-width")),
        };
      });
      assert.match(backdrop.blur, /blur\(/);
      assert.match(backdrop.mask, /radial-gradient/);
      assert.equal(backdrop.pointer, "none");
      assert.equal(backdrop.text, "none");
      assert.ok(backdrop.width > backdrop.content);
      await activity.click();
      await named(opened, "job9").waitFor();
    });

    test("exposure cards show the return type below the path and keep it visible at compact zoom", async (t) => {
      const definitions = [
        "Team",
        "Array[Team]",
        "Stream[ActivityWithOrganizationDataParticipationInfo]",
        "Envelope<Team>",
      ].map((value, i) => ({
        ...definition(i + 1, "expose", `endpoint${i}`),
        sections: [{ name: "output", entries: [{ name: "output", value }] }],
      }));
      const opened = await openPage(started, t, { definitions });
      await opened.studio.locator("#graph-view").selectOption("flow");
      await settled(opened);
      const card = named(opened, "endpoint1");
      assert.equal(await card.locator(".node-output").innerText(), "→\u00a0Array[Team]");
      assert.match((await card.getAttribute("aria-label")) ?? "", /Returns Array\[Team\]/);
      assert.equal(await named(opened, "endpoint3").locator(".node-output").innerText(), "→\u00a0Envelope<Team>");
      assert.ok(await card.locator(".node-detail + .node-output").isVisible());
      assert.ok(
        (await sizes(opened)).every(
          (k) => k.size === `${knotBox(false).width}x${knotBox(false, 0, false, true).height}` && k.holds,
        ),
      );
      for (let i = 0; i < 10 && !(await card.evaluate((e) => e.classList.contains("compact"))); i++) {
        await opened.studio.locator("#minus").click();
        await sceneAtRest(opened.studio);
      }
      assert.ok(await card.evaluate((e) => e.classList.contains("compact")));
      assert.ok(await card.locator(".node-output").isVisible());
      const stream = named(opened, "endpoint2");
      const label = stream.locator(".node-output");
      assert.ok(await label.evaluate((e) => e.scrollWidth > e.clientWidth));
      await stream.focus();
      await opened.page.keyboard.press("Tab");
      await opened.page.keyboard.press("Shift+Tab");
      assert.ok(await stream.evaluate((el) => el.matches(":focus-visible")));
      assert.ok(await label.evaluate((e) => e.scrollWidth <= e.clientWidth));
      await card.focus();
      await stream.hover();
      assert.ok(await label.evaluate((e) => e.scrollWidth <= e.clientWidth));
    });

    test("a knot says where it is by its short path, and the whole path is its title", async (t) => {
      const plainKnot = definition(1, "command", "handler");
      const handler = { ...plainKnot, location: { ...plainKnot.location!, file: "/apps/services/src/handler.ts" } };
      const opened = await openPage(started, t, { definitions: [handler] });
      await flow(opened);
      await settled(opened);
      const detail = named(opened, "handler").locator(".node-detail");
      assert.equal(await detail.innerText(), "a/s/src/handler.ts:1");
      await detail.hover();
      assert.equal(await detail.innerText(), "apps/services/src/handler.ts:1");
      assert.equal(await detail.getAttribute("title"), "apps/services/src/handler.ts:1");
      // A small knot has no room for its path, which its own title says whole.
      const card = named(opened, "handler");
      for (let i = 0; i < 10 && (await detail.isVisible()); i++) {
        await opened.studio.locator("#minus").click();
        await sceneAtRest(opened.studio);
      }
      assert.ok(!(await detail.isVisible()));
      assert.match((await card.getAttribute("title")) ?? "", /\napps\/services\/src\/handler\.ts:1$/);
      assert.doesNotMatch((await card.getAttribute("aria-label")) ?? "", /handler\.ts/);
    });

    test("the knots of a grid are as high as a plain knot, hold what they say, and do not cover each other", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions() });
      await opened.studio.locator("#graph-view").selectOption("behavior");
      await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
      await opened.studio.locator("#group-by-model").check();
      await named(opened, "Activity").click();
      await named(opened, "job9").waitFor();
      const { knots } = await settled(opened);

      // The ten operations and the model that is open.
      assert.equal(knots.length, 11);
      const shown = await sizes(opened);
      assert.deepEqual([...new Set(shown.filter(({ selected }) => !selected).map(({ size }) => size))], [plain]);
      assert.deepEqual(
        shown.filter(({ holds }) => !holds),
        [],
      );
      for (const [i, a] of knots.entries()) {
        for (const b of knots.slice(i + 1)) {
          assert.ok(apart(a, b), `${a.name} and ${b.name} cover each other`);
        }
      }
    });

    test("hover and keyboard focus reveal a truncated description in place, an inert knot does not, and a short description stays the same size", async (t) => {
      const endpoint = definition(1, "expose", "endpoint", [2]);
      const handler = definition(2, "command", "handler");
      const identity = (node: Definition) => nodeIdentity(node, "/")!;
      const long =
        "Accepts requests to register volunteer activity, checks that the submitted activity belongs to the requesting volunteer, " +
        "and forwards the validated details to the handler. Reports whether the activity was accepted so the caller can show " +
        "the result and retry when needed.";
      const short = "Records volunteer activity.";
      const knots = [
        {
          ...plannedKnot("endpoint", "modify", long, [{ rel: "handler", to: identity(handler) }], "expose"),
          identity: identity(endpoint),
        },
        { ...plannedKnot("handler", "modify", short, [], "command"), identity: identity(handler) },
      ];
      const opened = await openPage(started, t, {
        definitions: [endpoint, handler],
        theme: "light",
        plan: planOf(knots),
      });
      const { studio } = opened;
      await studio.locator('#focus-view button[data-view="normal"]').click();
      await sceneAtRest(studio);

      const exposure = named(opened, "endpoint");
      const command = named(opened, "handler");
      const away = studio.locator("#fit");
      const description = (knot: typeof exposure) =>
        knot.locator(".node-description").evaluate((el) => ({
          text: el.textContent,
          clamp: getComputedStyle(el).webkitLineClamp,
          clipped: el.scrollHeight > el.clientHeight,
        }));
      const world = () => studio.locator("#canvas").evaluate((canvas) => canvas.dataset.world);

      await exposure.click();
      await opens(opened, "endpoint");
      await away.hover();
      await sceneAtRest(studio);
      assert.deepEqual(await description(exposure), {
        text: long,
        clamp: String(descriptionPixels.lines),
        clipped: true,
      });
      const rest = await exposure.boundingBox();
      const neighbour = await command.boundingBox();
      const layout = await world();
      assert.ok(rest && neighbour && layout);

      /** The knot says all of its description, and is taller by it alone: it is where it was, and no other knot or the scene moved. */
      const revealed = async () => {
        assert.deepEqual(await description(exposure), { text: long, clamp: "none", clipped: false });
        const expanded = await exposure.boundingBox();
        assert.ok(expanded && expanded.height > rest.height);
        assert.deepEqual({ ...expanded, height: rest.height }, rest);
        assert.deepEqual(await command.boundingBox(), neighbour);
        assert.equal(await world(), layout);
      };
      /** The lines that the description is cut to, as they are the moment that the knot is made inert, which it is no longer after. */
      const inertClamp = (knot: typeof exposure) =>
        knot.evaluate((el) => {
          const element = el as HTMLElement;
          element.inert = true;
          const { webkitLineClamp } = getComputedStyle(element.querySelector(".node-description")!);
          element.inert = false;
          return webkitLineClamp;
        });

      await exposure.hover();
      await revealed();
      // A knot that is inert is not reached by the pointer, and says no more than it does at rest.
      assert.equal(await inertClamp(exposure), String(descriptionPixels.lines));
      await away.hover();
      assert.deepEqual(await exposure.boundingBox(), rest);

      // The keyboard reaches the knot as the pointer does: the focus comes to it by Tab, and is on it with the pointer away.
      await exposure.focus();
      await opened.page.keyboard.press("Tab");
      await opened.page.keyboard.press("Shift+Tab");
      assert.equal(await exposure.evaluate((el) => el.matches(":focus-visible")), true);
      await revealed();
      assert.equal(await inertClamp(exposure), String(descriptionPixels.lines));
      await exposure.evaluate((el) => (el as HTMLElement).blur());
      assert.deepEqual(await exposure.boundingBox(), rest);

      await command.click();
      await opens(opened, "handler");
      await away.hover();
      await sceneAtRest(studio);
      const shortRest = await command.boundingBox();
      assert.ok(shortRest);
      assert.deepEqual(await description(command), {
        text: short,
        clamp: String(descriptionPixels.lines),
        clipped: false,
      });
      await command.hover();
      assert.deepEqual(await command.boundingBox(), shortRest);
    });

    test("the knot of a command that is open says what it publishes beside it, and the message leads to its publisher in Flow", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions() });
      await named(opened, "endpoint").click();
      await named(opened, "handler").click();
      await opens(opened, "handler");
      const sections = nodes(opened).locator(".knot-sections");
      await sections.waitFor();
      assert.match(await sections.innerText(), /Publishes\s+store/i);
      await sections.locator("[data-event-link] strong").click();
      await opens(opened, "store");
      assert.equal(await opened.studio.locator("#graph-view").inputValue(), "flow");
    });

    test("the knot that is open in a view of a layer says no list beside it, and an operation is as high as a plain knot", async (t) => {
      const opened = await openPage(started, t, { definitions: definitions() });
      await opened.studio.locator("#graph-view").selectOption("behavior");
      await opened.studio.locator("#headline").filter({ hasText: "Behavior · Operation" }).waitFor();
      await opened.studio.locator("#group-by-model").check();
      for (const name of ["Activity", "job0"]) {
        await settled(opened);
        await named(opened, name).click();
        await opens(opened, name);
      }
      await settled(opened);
      assert.equal(await opened.studio.locator(".knot-sections").count(), 0);
      const shown = await sizes(opened);
      assert.deepEqual(
        [...new Set(shown.filter(({ selected, passive }) => !selected && !passive).map(({ size }) => size))],
        [plain],
      );
      // Both events remain visible as individual knots.
      const events = shown.filter(({ name }) => ["Done0", "Closed"].includes(name));
      assert.deepEqual(
        events.map(({ name, size, holds }) => [name, size, holds]),
        [
          ["Closed", plain, true],
          ["Done0", plain, true],
        ],
      );
    });
  },
);
