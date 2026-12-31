import { texts } from "../src/texts/index.ts";
import { base, checkout, judge, patchOf } from "./fixtures/conformance.ts";
import type { PlannedKnot } from "./fixtures/plan.ts";
import { packageManifest } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

/** What a package gives: commands that a factory makes, each with a tag of its own, and the errors that they fail with. */
const commands = `const Denied = error("Denied");
const Expired = error("Expired");
function denial(id: string) {
  return id === "" ? failure(Denied()) : failure(Expired());
}
function accessCommands(events: Publisher<string>) {
  const assign = command<string, string>()({
    tag: "access.assign",
    requirements: { events },
    run: (id) => (id === "admin" ? success(id) : denial(id)),
  });
  return { assign };
}
`;
const behavior = 'import { error, failure, success } from "@openknot-ts/behavior";\n';
const access = `${behavior}import { command } from "@openknot-ts/flow";
import type { Publisher } from "@openknot-ts/flow";
${commands.replace("function accessCommands", "export function accessCommands")}`;
const extra = { "access/package.json": packageManifest({ name: "access" }), "access/index.ts": access };

const link = (relation: string, name: string) => ({ to: name, relation });
const existing = (relation: string, kind: string, name: string) => ({ to: { kind, name }, relation });
const knot = (action: string, kind: string, name: string, ...links: object[]) =>
  ({
    action,
    kind,
    name,
    description: `Changes ${name}.`,
    ...(action === "modify" ? { target: { kind, name } } : {}),
    links,
  }) as PlannedKnot;

/** What the comparison of a patch with the plan finds: what is missing, and what is not in the plan. */
async function found(
  t: TestContext,
  edit: (text: string) => string,
  knots: PlannedKnot[],
  before = base,
  files: Record<string, string> = extra,
) {
  const { root, selection } = await checkout(t, files, before);
  const { conformance } = await judge(root, selection, await patchOf(root, edit, before), knots);
  assert.ok(conformance);
  return {
    missing: conformance.missing,
    unexpected: conformance.unexpected.map(({ text }) => text.replace(/ \([^)]*\)$/, "")).sort(),
  };
}

const taken = "const { assign: assignCommand } = accessCommands(outgoing);\n";
const required = (text: string) =>
  text.replace("requirements: { outgoing }", "requirements: { outgoing, assignCommand }");
const imported = (text: string) =>
  required(text)
    .replace("const policy", 'import { accessCommands } from "./access/index.ts";\nconst policy')
    .replace("const handler", `${taken}const handler`);
/** The knots of the command, by the name that the code gives it, and of the command that requires it. */
const assigned = (name: string, ...links: object[]) => [
  knot("add", "command", name, existing("requirements", "publisher", "outgoing"), ...links),
  knot("modify", "command", "handler", existing("requirements", "publisher", "outgoing"), link("requirements", name)),
];

/** The errors that the command of the package fails with. */
const failures = ["Denied", "Expired"];

test("a knot is the definition of a factory that the code binds to its name, whatever its tag is", async (t) => {
  assert.deepEqual(
    await found(t, imported, [
      ...assigned("assignCommand", ...failures.map((name) => link("errors", name))),
      ...failures.map((name) => knot("add", "error", name)),
    ]),
    { missing: [], unexpected: [] },
  );
});

test("a knot of a name that nothing binds is missing, and the definition of the factory is not in the plan", async (t) => {
  const { missing, unexpected } = await found(t, imported, assigned("revokeCommand"));
  assert.ok(
    missing.includes(texts.architecture.missing("add", "command", "revokeCommand", texts.architecture.missingNode)),
  );
  assert.deepEqual(unexpected, ["added command access.assign"]);
});

test("a command fails with the errors that a function it calls fails with, and one that the plan has not is told", async (t) => {
  assert.deepEqual(
    await found(t, imported, [...assigned("assignCommand", link("errors", "Denied")), knot("add", "error", "Denied")]),
    {
      missing: [
        texts.architecture.missing(
          "add",
          "command",
          "assignCommand",
          texts.architecture.unplannedLink("errors", "Expired"),
        ),
      ],
      unexpected: [],
    },
  );
});

test("an error that the patch itself declares is not in the plan, unlike one that comes with a package", async (t) => {
  const written = (text: string) =>
    required(text)
      .replace("const policy", `${behavior}import type { Publisher } from "@openknot-ts/flow";\nconst policy`)
      .replace("const handler", `${commands}${taken}const handler`);
  assert.deepEqual((await found(t, written, assigned("assignCommand"))).unexpected, [
    "added error Denied",
    "added error Expired",
  ]);
});

const stored = base
  .replace("const policy", 'import { reader } from "@openknot-ts/behavior";\nconst policy')
  .replace(
    "const transport",
    `const findKept = reader<() => string>();
const findOther = reader<() => string>();
const storage = plug({ port: findKept, bind: () => ({}) as never });
const transport`,
  )
  .replace("[transport, output]", "[transport, output, storage]");
const ported = (members: string) => (text: string) =>
  text
    .replace(
      "const storage",
      `const findOne = reader<(id: string) => string>();
const storedReaders = reader.compose({ ${members} });
const storage`,
    )
    .replace("port: findKept", "port: storedReaders");
const storage = [
  knot("add", "reader", "findOne"),
  knot("modify", "plug", "storage", existing("port", "reader", "findKept"), link("port", "findOne")),
];

test("the composition by which a plug implements the ports of its knot is the wiring of the plug", async (t) => {
  assert.deepEqual(await found(t, ported("findKept, findOne"), storage, stored, {}), { missing: [], unexpected: [] });
});

test("a composition of a port that the knot of its plug does not have is not in the plan", async (t) => {
  const { unexpected } = await found(t, ported("findKept, findOne, findOther"), storage, stored, {});
  assert.ok(unexpected.includes("added composition storedReaders"), JSON.stringify(unexpected));
});
