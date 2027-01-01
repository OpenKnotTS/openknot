import { shortPath } from "../src/short-path.ts";
import { skip, startBrowser } from "./fixtures/blueprint-page.ts";
import { hostPage } from "./fixtures/host-page.ts";
import { hostSettings } from "./fixtures/settings.ts";
import { connectStudioIn, temporaryWorkspace } from "./fixtures/workspace.ts";
import type { McpUiHostCapabilities } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";

// The declaration that the snippet is of is on line 6, and the file has eight lines, so that the snippet is a part of it.
const source = `import { defineApplication, runApplication } from "@openknot-ts/wire";
import { command, expose, guard } from "@openknot-ts/flow";
// A comment that comes before the declarations.
const access = guard()({ run() { return true; } });
const handler = command()({ run() { return 1; } });
const endpoint = expose({ handler, guards: { access } });
runApplication(defineApplication({ inputs: [endpoint] }));
// The last line of the file.
`;
const snippetLine = 6;

describe("A snippet of code that is clicked opens the whole file", { skip }, () => {
  let started: Awaited<ReturnType<typeof startBrowser>>;
  before(async () => {
    started = await startBrowser();
  });
  after(() => started?.browser.close());

  /**
   * The page of Studio in a host whose tools are the real server's, started in the workspace, and that records the links that
   * the page asks it to open. `refuseLinks` makes it refuse them, and `failRead` makes the tool of the file fail.
   */
  async function open(
    t: { after(run: () => unknown): void },
    root: string,
    options: {
      capabilities?: McpUiHostCapabilities;
      refuseLinks?: boolean;
      failRead?: boolean;
      /**
       * The tool of the file answers, whether it reads the file or fails, when this is settled, and not before: the answer of
       * a read that is slow. A function says it of each path that is asked for, and nothing of the others.
       */
      holdRead?: Promise<unknown> | ((path: string) => Promise<unknown> | undefined);
    } = {},
  ) {
    const { client } = await connectStudioIn(root);
    t.after(() => client.close());
    const page = await hostPage(started.browser);
    t.after(() => page.close());
    page.setDefaultTimeout(8000);
    const links: string[] = [];
    const calls: { name: string; arguments?: Record<string, unknown> | undefined }[] = [];
    /** The calls of the tool of the file that the host has answered. */
    const answered: unknown[] = [];
    const settings = hostSettings();
    await page.exposeFunction("receiveMessage", () => ({}));
    await page.exposeFunction("receiveLink", (url: string) => {
      links.push(url);
      return options.refuseLinks ? { isError: true } : {};
    });
    await page.exposeFunction("receiveDisplayMode", () => {});
    await page.exposeFunction("receiveTool", async (call: (typeof calls)[number]) => {
      const kept = settings.answer(call);
      if (kept) {
        return kept;
      }
      calls.push(call);
      if (call.name === "studio_source_file") {
        const { holdRead } = options;
        await (typeof holdRead === "function" ? holdRead(String(call.arguments?.path)) : holdRead);
        const answer = options.failRead
          ? { isError: true, content: [{ type: "text", text: "the file is gone" }] }
          : ((await client.callTool(call)) as CallToolResult);
        answered.push(answer);
        return answer;
      }
      return (await client.callTool(call)) as CallToolResult;
    });
    await page.addScriptTag({ content: started.host });
    await page.evaluate((args) => openStudio(...args), [
      started.html,
      (await client.callTool({ name: "graph" })) as CallToolResult,
      {},
      options.capabilities ?? { openLinks: {}, serverTools: {}, message: { text: {}, resourceLink: {} } },
    ] as Parameters<typeof openStudio>);
    const studio = page.frameLocator("iframe");
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    return { page, studio, links, calls, answered };
  }
  type Opened = Awaited<ReturnType<typeof open>>;

  const knot = ({ studio }: Opened, name: string) =>
    studio
      .locator(".node:not(.inactive)")
      .filter({ has: studio.locator(".node-name", { hasText: new RegExp(`^${name}$`) }) });

  /**
   * A workspace with the files, the first of which is the one of the App, and the page that has the snippet of the declaration
   * of `endpoint` in view.
   */
  async function withSnippet(
    t: TestContext,
    options?: Parameters<typeof open>[2],
    files: Record<string, string> = { "app.ts": source },
  ) {
    const root = await temporaryWorkspace(t, "studio-file-view-");
    for (const [name, text] of Object.entries(files)) {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), text);
    }
    const file = join(root, Object.keys(files)[0]!);
    const opened = await open(t, root, options);
    await opened.studio
      .locator("#headline")
      .filter({ hasText: basename(root) })
      .waitFor();
    await knot(opened, "endpoint").click();
    await opened.studio.locator("#headline").filter({ hasText: "endpoint" }).waitFor();
    await opened.studio.locator("#source-toggle").click();
    await opened.studio.locator("#source-code").filter({ hasText: "expose" }).waitFor();
    return { ...opened, root, file: await realpath(file) };
  }
  const snippet = ({ studio }: Pick<Opened, "studio">) => studio.locator("#source-code .source-line").first();

  test("clicking the snippet shows the whole file, with the lines of the snippet marked and in view", async (t) => {
    const { studio, calls, file } = await withSnippet(t);
    assert.equal(await studio.locator("#file-view").isHidden(), true);

    await snippet({ studio }).click();
    await studio.locator("#file-view").waitFor();

    // The tool is asked for the file of the knot, by the path that the knot says, and it answers the absolute path. The host
    // adds to every request what is its own (a progress token), which is not what the page asks.
    assert.deepEqual(
      calls
        .filter(({ name }) => name === "studio_source_file")
        .map(({ name, arguments: args }) => ({ name, arguments: args })),
      [{ name: "studio_source_file", arguments: { directory: dirname(file), path: "app.ts" } }],
    );
    assert.equal(await studio.locator("#file-view-name").innerText(), shortPath(file));
    const lines = studio.locator("#file-view-code .source-line");
    assert.equal(await lines.count(), 8);
    assert.equal(await lines.first().innerText(), source.split("\n")[0]);
    assert.match(await lines.last().innerText(), /The last line of the file/);
    // Only the lines of the snippet are marked, and they are the declaration that was clicked.
    const marked = studio.locator("#file-view-code .source-line-hit");
    assert.equal(await marked.count(), 1);
    assert.equal(await marked.getAttribute("data-line"), String(snippetLine));
    assert.match(await marked.innerText(), /const endpoint = expose/);
    assert.equal(await studio.locator("#file-view-lines").innerText(), `Line ${snippetLine}`);
    // The words of the language are told apart, as they are in the snippet.
    assert.ok((await studio.locator("#file-view-code .source-keyword").count()) > 0);
    // The marked lines are in view: inside the box that scrolls the file.
    const inside = await studio.locator("#file-view-pre").evaluate((pre) => {
      const hit = pre.querySelector(".source-line-hit")!.getBoundingClientRect();
      const box = pre.getBoundingClientRect();
      return hit.top >= box.top - 1 && hit.bottom <= box.bottom + 1;
    });
    assert.equal(inside, true);
  });

  test("Escape closes the file and is not Back, and the close button does the same", async (t) => {
    const opened = await withSnippet(t);
    const { studio, page } = opened;
    const back = studio.locator("#back");
    assert.equal(await back.isEnabled(), true);

    await snippet(opened).click();
    await studio.locator("#file-view").waitFor();
    await page.keyboard.press("Escape");
    await studio.locator("#file-view").waitFor({ state: "hidden" });
    // Where the user was is where they are: the knot is still open, and Back has not been taken.
    await studio.locator("#headline").filter({ hasText: "endpoint" }).waitFor();
    assert.equal(await back.isEnabled(), true);
    assert.equal(await studio.locator("#source-code").filter({ hasText: "expose" }).count(), 1);

    await snippet(opened).click();
    await studio.locator("#file-view").waitFor();
    await studio.locator("#file-view-close").click();
    await studio.locator("#file-view").waitFor({ state: "hidden" });
    await studio.locator("#headline").filter({ hasText: "endpoint" }).waitFor();

    // With the file closed, Escape is Back again.
    await page.keyboard.press("Escape");
    await studio
      .locator("#headline")
      .filter({ hasText: basename(opened.root) })
      .waitFor();
    assert.equal(await back.isDisabled(), true);
  });

  test("Open in host asks the host to open the file at the line of the snippet, and a refusal is told in the status line", async (t) => {
    const opened = await withSnippet(t);
    const { studio, links, file } = opened;
    await snippet(opened).click();
    await studio.locator("#file-view").waitFor();

    const button = studio.locator("#file-view-open");
    assert.equal(await button.innerText(), "Open in host");
    assert.equal(await button.isEnabled(), true);
    await button.click();
    await until(() => links.length);
    assert.deepEqual(links, [`${pathToFileURL(file)}#L${snippetLine}`]);
    // The file stays in view: it is the user who closes it.
    assert.equal(await studio.locator("#file-view").isVisible(), true);

    const refused = await withSnippet(t, { refuseLinks: true });
    await snippet(refused).click();
    await refused.studio.locator("#file-view").waitFor();
    await refused.studio.locator("#file-view-open").click();
    await refused.studio.locator("#notice.error").filter({ hasText: "could not open" }).waitFor();
  });

  test("Open in host is disabled, and says why, when the host does not open links", async (t) => {
    const opened = await withSnippet(t, {
      capabilities: { serverTools: {}, message: { text: {}, resourceLink: {} } },
    });
    const { studio, links } = opened;
    await snippet(opened).click();
    await studio.locator("#file-view").waitFor();

    const button = studio.locator("#file-view-open");
    assert.equal(await button.isDisabled(), true);
    assert.match((await button.getAttribute("title")) ?? "", /does not open links/);
    // The file is still shown whole: only the button is lacking.
    assert.equal(await studio.locator("#file-view-code .source-line").count(), 8);
    await button.click({ force: true }).catch(() => {});
    assert.deepEqual(links, []);
  });

  test("a file that is not read is told in the status line, and nothing is shown", async (t) => {
    const opened = await withSnippet(t, { failRead: true });
    const { studio } = opened;
    await snippet(opened).click();

    await studio.locator("#notice.error").filter({ hasText: "The file was not read: the file is gone" }).waitFor();
    assert.equal(await studio.locator("#file-view").isHidden(), true);
  });

  test("the file closes when the graph is read again", async (t) => {
    const opened = await withSnippet(t);
    const { studio } = opened;
    await snippet(opened).click();
    await studio.locator("#file-view").waitFor();
    await studio.locator("#refresh").click();
    await studio.locator("#file-view").waitFor({ state: "hidden" });
    await studio.locator('#stage[aria-busy="false"]').waitFor();
    assert.equal(await studio.locator("#file-view").isHidden(), true);
  });

  test("the file closes when the view is another", async (t) => {
    const opened = await withSnippet(t);
    const { studio } = opened;
    await snippet(opened).click();
    await studio.locator("#file-view").waitFor();
    await studio.locator("#graph-view").selectOption("flow");
    await studio.locator("#file-view").waitFor({ state: "hidden" });
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");
  });

  for (const [where, control] of [
    ["the whole graph", "#overview"],
    ["the knot before it", "#back"],
  ] as const) {
    test(`the file closes when the user goes to ${where}`, async (t) => {
      const opened = await withSnippet(t);
      const { studio } = opened;
      await snippet(opened).click();
      await studio.locator("#file-view").waitFor();
      await studio.locator(control).click();
      await studio.locator("#file-view").waitFor({ state: "hidden" });
      await studio.locator(".node.selected").waitFor({ state: "detached" });
    });
  }

  /**
   * The snippet is clicked, and the host does not answer the file until `act` has been done in the page; the page has taken the
   * answer when this returns.
   */
  async function answeredLate(
    t: TestContext,
    act: (opened: Opened) => Promise<void>,
    options: Parameters<typeof open>[2] = {},
  ) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opened = await withSnippet(t, { ...options, holdRead: held });
    await snippet(opened).click();
    await until(() => opened.calls.some(({ name }) => name === "studio_source_file"));
    await act(opened);
    release();
    await until(() => opened.answered.length);
    // The answer is on its way through the host to the page: what the page does with it is done in a task of its own.
    await opened.studio.locator("body").evaluate(() => new Promise((resolve) => setTimeout(resolve, 150)));
    return opened;
  }

  test("the answer of a file that arrives after a Refresh does not open it", async (t) => {
    const { studio } = await answeredLate(t, async ({ studio }) => {
      await studio.locator("#refresh").click();
      await studio.locator('#stage[aria-busy="false"]').waitFor();
    });
    assert.equal(await studio.locator("#file-view").isHidden(), true);
  });

  test("the answer of a file that arrives after Escape was pressed does not open it", async (t) => {
    // The view is not open yet while the read is held: Escape is not for a view, and it is for the read that is not wanted now.
    const { studio } = await answeredLate(t, async ({ page, studio }) => {
      assert.equal(await studio.locator("#file-view").isHidden(), true);
      await page.keyboard.press("Escape");
    });
    assert.equal(await studio.locator("#file-view").isHidden(), true);
  });

  test("the answer of a file that arrives after another knot was opened does not open it", async (t) => {
    const { studio } = await answeredLate(t, async (opened) => {
      await knot(opened, "handler").click();
      await opened.studio.locator("#headline").filter({ hasText: "handler" }).waitFor();
    });
    assert.equal(await studio.locator("#file-view").isHidden(), true);
  });

  test("the answer of a file that arrives after a switch of the view does not open it", async (t) => {
    const { studio } = await answeredLate(t, async ({ studio }) => {
      await studio.locator("#graph-view").selectOption("flow");
    });
    assert.equal(await studio.locator("#graph-view").inputValue(), "flow");
    assert.equal(await studio.locator("#file-view").isHidden(), true);
  });

  // The notice that the host's refusal to open a link puts in the status line, which is what a late answer must leave there.
  const refusal = "The host could not open this source location.";
  const refusedLink = async ({ studio }: Opened) => {
    await studio.locator("#source-filename").click();
    await studio.locator("#notice.error").filter({ hasText: refusal }).waitFor();
  };
  const refreshed = async ({ studio }: Opened) => {
    await studio.locator("#refresh").click();
    await studio.locator('#stage[aria-busy="false"]').waitFor();
  };
  /** The notice is what the refusal put in it, and the file is not shown. */
  const untouched = async ({ studio }: Opened) => {
    assert.equal(await studio.locator("#file-view").isHidden(), true);
    assert.equal(await studio.locator("#notice.error").filter({ hasText: refusal }).count(), 1);
    assert.equal(await studio.locator("#notice").innerText(), refusal);
  };

  test("the answer of a file that arrives late does not clear the notice that is in the status line", async (t) => {
    // The host refuses the links, so that the notice is one that is not about the file: the snippet is clicked, the graph is read
    // again (which closes the request), the link is refused, and only then the host answers the file.
    const opened = await answeredLate(
      t,
      async (page) => {
        await refreshed(page);
        await refusedLink(page);
      },
      { refuseLinks: true },
    );
    await untouched(opened);
  });

  test("the error of a file that arrives late does not take the status line either", async (t) => {
    const opened = await answeredLate(
      t,
      async (page) => {
        await refreshed(page);
        await refusedLink(page);
      },
      { refuseLinks: true, failRead: true },
    );
    await untouched(opened);
  });

  test("a snippet that is asked for after another is shown, and the answer of the first, which arrives last, is dropped", async (t) => {
    // The snippet of `endpoint` is in a file, and the snippet of `handler` in another. The first is asked for, and the host holds
    // its answer; the second is asked for and answered; then the first is answered, and must not take the place of the second.
    const files = {
      "app.ts": [
        'import { defineApplication, runApplication } from "@openknot-ts/wire";',
        'import { expose } from "@openknot-ts/flow";',
        'import { handler } from "./handler";',
        "const endpoint = expose({ handler });",
        "runApplication(defineApplication({ inputs: [endpoint] }));",
        "",
      ].join("\n"),
      "handler.ts": [
        'import { command } from "@openknot-ts/flow";',
        "// The handler of the endpoint, which is in a file of its own.",
        "export const handler = command()({ run() { return 1; } });",
        "",
      ].join("\n"),
    };
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const opened = await withSnippet(t, { holdRead: (path) => (path === "app.ts" ? held : undefined) }, files);
    const { studio, calls, root } = opened;
    const reads = () =>
      calls.filter(({ name }) => name === "studio_source_file").map(({ arguments: args }) => args?.path);

    await snippet(opened).click();
    await until(() => reads().length === 1);
    await knot(opened, "handler").click();
    await studio
      .locator("#headline")
      .filter({ hasText: /^handler$/ })
      .waitFor();
    await studio.locator("#source-code").filter({ hasText: "command" }).waitFor();
    await snippet(opened).click();
    await studio.locator("#file-view").waitFor();
    assert.deepEqual(reads(), ["app.ts", "handler.ts"]);
    const handlerFile = await realpath(join(root, "handler.ts"));
    assert.equal(await studio.locator("#file-view-path").innerText(), shortPath(handlerFile));

    // The first answer comes after the second is shown: both are answered, and what is shown is still the second.
    release();
    await until(() => opened.answered.length === 2);
    await studio.locator("body").evaluate(() => new Promise((resolve) => setTimeout(resolve, 150)));
    assert.equal(await studio.locator("#file-view-path").innerText(), shortPath(handlerFile));
    assert.match(await studio.locator("#file-view-code").innerText(), /The handler of the endpoint/);
    assert.doesNotMatch(await studio.locator("#file-view-code").innerText(), /runApplication/);
  });

  test("Open in host asks for the address that the server gives for a path that has `%` in it", async (t) => {
    // `100%25` reads as an escape, and `50%.ts` is not one: each is a name, and is `%25` in the address that the server gives,
    // which the page takes as it is, with the line.
    const opened = await withSnippet(t, {}, { "100%25/50%.ts": source });
    const { studio, links, file } = opened;
    await snippet(opened).click();
    await studio.locator("#file-view").waitFor();
    await studio.locator("#file-view-open").click();
    await until(() => links.length);

    assert.deepEqual(links, [`${pathToFileURL(file)}#L${snippetLine}`]);
    assert.match(links[0]!, /\/100%2525\/50%25\.ts#L6$/);
  });

  test("the path at the top is the short path of the file, which the name of the file has whole as its title, and has no `/` after it", async (t) => {
    const { studio, file } = await withSnippet(t);
    await snippet({ studio }).click();
    await studio.locator("#file-view").waitFor();

    const label = await studio.locator("#file-view-path").evaluate((path) => {
      const text = path.firstChild as Text;
      const at = (from: number, to: number) => {
        const range = document.createRange();
        range.setStart(text, from);
        range.setEnd(text, to);
        return range.getBoundingClientRect().left;
      };
      return { text: path.textContent, first: at(0, 1), last: at(text.length - 1, text.length) };
    });
    assert.equal(label.text, shortPath(file));
    // The label is read from its first character to its last, left to right: the `/` that the path starts with is before it.
    assert.ok(label.first < label.last, "the first character of the path is shown after the last");
    assert.equal(await studio.locator("#file-view-name").innerText(), shortPath(file));
    assert.equal(await studio.locator("#file-view-name").getAttribute("title"), file);
  });

  test("the file stays below the HUD when the HUD grows", async (t) => {
    const opened = await withSnippet(t, { refuseLinks: true });
    const { studio } = opened;
    await snippet(opened).click();
    await studio.locator("#file-view").waitFor();
    const measure = () =>
      studio.locator("#file-view").evaluate((view) => ({
        top: view.getBoundingClientRect().top,
        hud: document.getElementById("hud")!.getBoundingClientRect().bottom,
      }));
    const before = await measure();
    assert.ok(before.top >= before.hud, "the file starts above the end of the HUD");

    // The host refuses to open the file, and says so in a notice of the HUD, which is another line of it.
    await studio.locator("#file-view-open").click();
    await studio.locator("#notice.error").filter({ hasText: "could not open" }).waitFor();
    let after = await measure();
    for (let waited = 0; after.top < after.hud && waited < 4000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      after = await measure();
    }
    assert.ok(after.hud > before.hud, "the HUD has not grown");
    assert.ok(after.top >= after.hud, `the file starts at ${after.top}, above the end of the HUD at ${after.hud}`);
  });

  test("Tab stays inside the file while it is open, and the focus goes back to the snippet when it is closed", async (t) => {
    const opened = await withSnippet(t);
    const { studio, page } = opened;
    await snippet(opened).click();
    await studio.locator("#file-view").waitFor();
    const inside = () =>
      studio.locator("#file-view").evaluate((view) => view.contains(view.ownerDocument.activeElement));
    assert.equal(await inside(), true);

    for (let step = 0; step < 6; step++) {
      await page.keyboard.press("Tab");
      assert.equal(await inside(), true, `Tab ${step + 1} left the file`);
    }
    for (let step = 0; step < 6; step++) {
      await page.keyboard.press("Shift+Tab");
      assert.equal(await inside(), true, `Shift+Tab ${step + 1} left the file`);
    }
    // What is behind the file does not have the focus, however it is given it.
    await studio.locator("#refresh").focus();
    assert.equal(await inside(), true);
    await page.keyboard.press("Tab");
    assert.equal(await inside(), true);

    await page.keyboard.press("Escape");
    await studio.locator("#file-view").waitFor({ state: "hidden" });
    assert.equal(await studio.locator("#source-pre").evaluate((pre) => pre === pre.ownerDocument.activeElement), true);
  });
});

/** Wait until the page has told the host what the test looks for. */
async function until(done: () => unknown) {
  for (let waited = 0; !done(); waited += 20) {
    assert.ok(waited < 8000, "the host was not told in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
