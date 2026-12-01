import { definition, openPage, skip, startBrowser } from "./fixtures/blueprint-page.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

/** Exposures that nothing requires, so that each is a root of its view. */
const exposures = (count: number) =>
  Array.from({ length: count }, (_, i) => definition(i + 1, "expose", `route${String(i).padStart(2, "0")}`));

describe("Cards that do not fit the view are one group", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  const open = (t: Parameters<typeof openPage>[1], definitions: ReturnType<typeof exposures>) =>
    openPage(started, t, { definitions });
  type Opened = Awaited<ReturnType<typeof open>>;
  const flow = async ({ studio }: Opened) => {
    await studio.locator("#graph-view").selectOption("flow");
    await studio
      .locator("#headline")
      .filter({ hasText: /^Flow$/ })
      .waitFor();
  };
  const names = ({ studio }: Opened) => studio.locator(".node:not(.inactive) .node-name").allInnerTexts();
  /** The height of the frame that the page is shown in, which is what the view that fits the cards is of. */
  const resize = ({ page }: Opened, height: number) =>
    page.evaluate((value) => void (document.querySelector("iframe")!.style.height = `${value}px`), height);

  test("the cards of a kind that fit the view stay cards, and those that need too small a zoom are one group", async (t) => {
    const few = await open(t, exposures(6));
    await flow(few);
    assert.equal((await names(few)).length, 6);
    assert.equal(await few.studio.locator("#group-panel").isHidden(), true);

    const many = await open(t, exposures(40));
    await flow(many);
    assert.deepEqual(await names(many), ["Exposures (40)"]);
    await many.studio.locator(".node:not(.inactive)").filter({ hasText: "40 members" }).waitFor();
  });

  test("whether the cards fit is the fit of the view that they are in: the same cards are a group in a short frame", async (t) => {
    const opened = await open(t, exposures(16));
    await flow(opened);
    assert.deepEqual(await names(opened), ["Exposures (16)"]);
    await resize(opened, 1400);
    await opened.studio.locator(".node:not(.inactive)").nth(15).waitFor();
    assert.equal((await names(opened)).length, 16);
    await resize(opened, 600);
    await opened.studio.locator(".node:not(.inactive)").filter({ hasText: "Exposures (16)" }).waitFor();
    assert.deepEqual(await names(opened), ["Exposures (16)"]);
  });

  test("a group is a card for each kind that does not fit, and the kinds that fit stay cards", async (t) => {
    const opened = await open(t, [
      ...exposures(40),
      definition(41, "listener", "onOne"),
      definition(42, "listener", "onTwo"),
    ]);
    await flow(opened);
    assert.deepEqual((await names(opened)).sort(), ["Exposures (40)", "onOne", "onTwo"]);
  });

  test("an open group lists its members at the size of a card in a panel that scrolls, and closes with Back", async (t) => {
    const opened = await open(t, exposures(40));
    const { studio } = opened;
    await flow(opened);
    await studio.locator(".node:not(.inactive)").filter({ hasText: "Exposures (40)" }).click();
    const panel = studio.locator("#group-panel");
    await panel.waitFor();
    assert.equal(await studio.locator("#headline").innerText(), "Exposures (40)");
    const members = studio.locator("#group-panel .member");
    assert.equal(await members.count(), 40);
    assert.equal((await members.first().boundingBox())!.width, 224);
    assert.equal(await studio.locator(".node:not(.inactive)").count(), 1);
    const list = studio.locator("#group-panel .group-members");
    const { scrollable, scrolled } = await list.evaluate((element) => {
      const before = element.scrollTop;
      element.scrollTop = element.scrollHeight;
      return { scrollable: element.scrollHeight > element.clientHeight, scrolled: element.scrollTop > before };
    });
    assert.deepEqual([scrollable, scrolled], [true, true]);
    // Closing returns to the cards as they were collapsed.
    await studio.locator("#back").click();
    await panel.waitFor({ state: "hidden" });
    assert.deepEqual(await names(opened), ["Exposures (40)"]);
    await studio.locator(".node:not(.inactive)").filter({ hasText: "Exposures (40)" }).click();
    await panel.waitFor();
    await studio.getByRole("button", { name: "Close group" }).click();
    await panel.waitFor({ state: "hidden" });
  });

  test("a member of an open group is chosen as any card is: it opens, with its code, and Back returns to the group", async (t) => {
    const opened = await open(t, exposures(40));
    const { studio } = opened;
    await flow(opened);
    await studio.locator(".node:not(.inactive)").filter({ hasText: "Exposures (40)" }).click();
    const member = studio.locator("#group-panel .member").filter({ hasText: "route37" });
    await member.scrollIntoViewIfNeeded();
    await member.click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^route37$/ })
      .waitFor();
    await studio.locator("#group-panel").waitFor({ state: "hidden" });
    await studio.locator("#source-toggle").click();
    await studio.locator("#source-code").filter({ hasText: "const route37" }).waitFor();
    assert.equal(await studio.locator("#source-filename").innerText(), "app.ts:38");
    await studio.locator("#back").click();
    await studio.locator("#group-panel").waitFor();
    assert.equal(await studio.locator("#headline").innerText(), "Exposures (40)");
  });

  test("the cards below a card are a group too when they do not fit, in the picker as well", async (t) => {
    const commands = Array.from({ length: 40 }, (_, i) => definition(10 + i, "command", `run${i}`));
    const opened = await open(t, [
      definition(
        1,
        "expose",
        "endpoint",
        commands.map(({ id }) => id),
      ),
      ...commands,
    ]);
    const { studio } = opened;
    await flow(opened);
    assert.deepEqual(await names(opened), ["endpoint"]);
    await studio.locator(".node:not(.inactive)").filter({ hasText: "endpoint" }).click();
    await studio.locator(".node:not(.inactive)").filter({ hasText: "Commands (40)" }).waitFor();
    await studio.locator("#kind-picker").selectOption("command");
    await studio.locator("#headline").filter({ hasText: "Flow · Command" }).waitFor();
    assert.deepEqual(await names(opened), ["Commands (40)"]);
  });
});

describe("The panel of an open group", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  async function opened(t: Parameters<typeof openPage>[1]) {
    const page = await openPage(started, t, { definitions: exposures(60) });
    await page.studio.locator("#graph-view").selectOption("flow");
    await page.studio.locator(".node:not(.inactive)").filter({ hasText: "Exposures (60)" }).click();
    await page.studio.locator("#group-panel .member").first().waitFor();
    // The scene settles before what is on the screen is measured.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    return page.studio;
  }

  test("its cards do not overlap, and each has its full height, the card of the group among them", async (t) => {
    const studio = await opened(t);

    const boxes = await studio.locator("#canvas").evaluate(() => {
      const shown = [...document.querySelectorAll<HTMLElement>(".node, #group-panel .member")]
        .filter(
          (card) => getComputedStyle(card).visibility !== "hidden" && Number(getComputedStyle(card).opacity) > 0.05,
        )
        .map((card) => {
          const { left, top, right, bottom } = card.getBoundingClientRect();
          return { name: card.querySelector(".node-name")?.textContent ?? "", left, top, right, bottom };
        });
      const members = [...document.querySelectorAll<HTMLElement>("#group-panel .member")].map((card) => ({
        taken: card.offsetHeight,
        needed: card.scrollHeight,
      }));
      return { shown, members };
    });

    assert.ok(boxes.shown.length >= 8);
    const overlapping = boxes.shown.flatMap((a, i) =>
      boxes.shown
        .slice(i + 1)
        .filter((b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1)
        .map((b) => [a.name, b.name]),
    );
    assert.deepEqual(overlapping, []);
    assert.ok(boxes.members.every(({ taken, needed }) => taken >= needed));
    assert.equal(
      boxes.shown.some(({ name }) => name === "Exposures (60)"),
      false,
    );
  });

  test("the panel has no box of its own: only its cards are drawn", async (t) => {
    const studio = await opened(t);

    const styles = await studio.locator("#group-panel").evaluate((panel) => {
      const own = (element: Element) => {
        const style = getComputedStyle(element);
        return {
          background: style.backgroundColor,
          image: style.backgroundImage,
          border: ["Top", "Right", "Bottom", "Left"].map((side) =>
            style.getPropertyValue(`border-${side.toLowerCase()}-width`),
          ),
          shadow: style.boxShadow,
        };
      };
      return {
        panel: own(panel),
        members: own(panel.querySelector(".group-members")!),
        card: own(panel.querySelector(".member")!),
      };
    });

    for (const box of [styles.panel, styles.members]) {
      assert.deepEqual(box, {
        background: "rgba(0, 0, 0, 0)",
        image: "none",
        border: ["0px", "0px", "0px", "0px"],
        shadow: "none",
      });
    }
    // The cards are what is seen: each has its own surface.
    assert.notEqual(styles.card.background, "rgba(0, 0, 0, 0)");
  });

  test("a card fades out as it leaves the scroll area at the edge, and is whole in the middle", async (t) => {
    const studio = await opened(t);
    const list = studio.locator("#group-panel .group-members");
    await list.evaluate((element) => void (element.scrollTop = 140));
    await new Promise((resolve) => setTimeout(resolve, 300));

    const cards = await list.evaluate((element) => {
      const area = element.getBoundingClientRect();
      return [...element.querySelectorAll<HTMLElement>(".member")].map((card) => {
        const box = card.getBoundingClientRect();
        return {
          partial: box.top < area.top || box.bottom > area.bottom,
          whole: box.top >= area.top + 1 && box.bottom <= area.bottom - 1,
          opacity: Number(getComputedStyle(card).opacity),
        };
      });
    });

    const edge = cards.filter(({ partial, opacity }) => partial && opacity > 0 && opacity < 1);
    assert.ok(edge.length >= 1, "a card at the edge is partly faded");
    assert.ok(cards.filter(({ whole }) => whole).length >= 4);
    assert.deepEqual([...new Set(cards.filter(({ whole }) => whole).map(({ opacity }) => opacity))], [1]);
    assert.ok(cards.filter(({ partial }) => partial).every(({ opacity }) => opacity < 1));
  });
});
