import type { Graph, GraphNode } from "../src/graph.ts";
import { blueprintData } from "../src/ui/blueprint-data.ts";
import { applicationGraph } from "./fixtures/containers.ts";
import { temporaryWorkspace } from "./fixtures/workspace.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

/** The graph of a workspace that has these files, and the node that a name declares. */
async function graphOf(t: TestContext, files: Record<string, string>) {
  const root = await temporaryWorkspace(t, "studio-errors-");
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), text);
  }
  const { structuredContent } = await applicationGraph(root);
  assert.ok("descriptionGraph" in structuredContent);
  const graph = structuredContent.descriptionGraph as Graph;
  const nodes = (name: string): GraphNode[] => graph.definitions.filter((candidate) => candidate.names.includes(name));
  const node = (name: string): GraphNode => {
    const [found] = nodes(name);
    assert.ok(found, `the graph has ${name}`);
    return found;
  };
  return { root, graph, node, nodes };
}

const header = `import { error, failure, model, operation, success, unchanged, created } from "@openknot-ts/behavior";
import { defineApplication, runApplication } from "@openknot-ts/wire";
`;
const describing = (message: string) => `() => ({ message: "${message}" })`;

test("the options of error() are read as the runtime reads them: only a true `expected` is expected", async (t) => {
  const { node } = await graphOf(t, {
    "main.ts": `${header}
declare const flag: boolean;
declare function compute(): boolean;
const declaration = { expected: true } as const;
const base = { expected: true };
export const Held = error("Held", ${describing("held")}, declaration);
export const Marked = error("Marked", ${describing("marked")}, { expected: true as const });
export const Checked = error("Checked", ${describing("checked")}, { expected: true } satisfies { expected: boolean });
export const Quoted = error("Quoted", ${describing("quoted")}, { "expected": true });
export const Wrapped = error("Wrapped", ${describing("wrapped")}, ({ expected: true }));
export const Off = error("Off", ${describing("off")}, { expected: false });
export const Empty = error("Empty", ${describing("empty")}, {});
export const Bare = error("Bare", ${describing("bare")});
export const Spread = error("Spread", ${describing("spread")}, { ...base });
export const Computed = error("Computed", ${describing("computed")}, { expected: compute() });
export const Flagged = error("Flagged", ${describing("flagged")}, { expected: flag });
export const failing = operation<number, number>()({
  run: (n) =>
    n === 1 ? failure(Held()) : n === 2 ? failure(Marked()) : n === 3 ? failure(Checked()) : n === 4 ? failure(Quoted())
    : n === 5 ? failure(Wrapped()) : n === 6 ? failure(Off()) : n === 7 ? failure(Empty()) : n === 8 ? failure(Bare())
    : n === 9 ? failure(Spread()) : n === 10 ? failure(Computed()) : n === 11 ? failure(Flagged())
    : success({ output: unchanged(n) }),
});
runApplication(defineApplication({ inputs: [failing] }));
`,
  });

  const expected = (name: string) => node(name).expected;
  assert.deepEqual(["Held", "Marked", "Checked", "Quoted", "Wrapped"].map(expected), [true, true, true, true, true]);
  assert.deepEqual(["Off", "Empty", "Bare"].map(expected), [false, false, false]);
  assert.equal(expected("Spread"), true);
  // What cannot be read from the source is not guessed: it is not classified.
  assert.deepEqual(["Computed", "Flagged"].map(expected), [undefined, undefined]);
  assert.deepEqual(
    node("failing").raises?.map(({ type, expected }) => [type, expected]),
    [
      ["Bare", false],
      ["Checked", true],
      ["Computed", undefined],
      ["Empty", false],
      ["Flagged", undefined],
      ["Held", true],
      ["Marked", true],
      ["Off", false],
      ["Quoted", true],
      ["Spread", true],
      ["Wrapped", true],
    ],
  );
});

test("`expected` is what the options have when error() is called, and nothing when the source does not tell", async (t) => {
  const options: [name: string, options: string, expected: boolean | undefined][] = [
    ["Changed", "changed", undefined],
    ["Overridden", "{ ...off, expected: true }", true],
    ["Negated", "{ expected: !0 }", true],
    ["Member", "{ expected: flags.yes }", true],
    ["Truthy", "{ expected: 1 }", false],
    ["Nothing", "undefined", false],
    ["Before", "{ expected: true, ...unknown() }", undefined],
    ["After", "{ ...unknown(), expected: true }", true],
    ["Key", "{ [key()]: false, expected: true }", true],
    ["LaterKey", "{ expected: true, [key()]: false }", undefined],
    ["Getter", "{ get expected() { return Math.random() > 1; } }", undefined],
  ];
  const { node } = await graphOf(t, {
    "main.ts": `${header}
declare function unknown(): object;
declare function key(): string;
const off = { expected: false };
const flags = { yes: true };
const changed = { expected: true };
changed.expected = false;
${options.map(([name, value]) => `export const ${name} = error("${name}", ${describing(name)}, ${value});`).join("\n")}
const make = (expected: boolean) => error("Made", ${describing("made")}, { expected });
export const Made = make(true);
export const failing = operation<number, number>()({
  run: (n) => ${[...options.map(([name]) => name), "Made"].map((name, i) => `n === ${i} ? failure(${name}())`).join(" : ")} : success({ output: unchanged(n) }),
});
runApplication(defineApplication({ inputs: [failing] }));
`,
  });
  assert.deepEqual(
    Object.fromEntries(options.map(([name]) => [name, node(name).expected])),
    Object.fromEntries(options.map(([name, , expected]) => [name, expected])),
  );
  const raised = new Map(node("failing").raises?.map(({ type, expected }) => [type, expected]));
  assert.deepEqual(
    Object.fromEntries(options.map(([name]) => [name, raised.get(name)])),
    Object.fromEntries(options.map(([name, , expected]) => [name, expected])),
  );
  assert.equal(node("Made").expected, true);
});

test("the type of a definition is what its constant holds, however the source writes it", async (t) => {
  for (const type of ["TYPE", "`Dup`", '"Dup" as const', "types.Dup"]) {
    const { root, node } = await graphOf(t, {
      "a.ts": `${header}
export const Dup = error("Dup", ${describing("a")}, { expected: true });
export const check = (id: string) => (id === "" ? failure(Dup()) : success(id));
`,
      "b.ts": `${header}
export const TYPE = "Dup";
export const types = { Dup: "Dup", Lost: "Lost" } as const;
export const Dup = error(${type}, ${describing("b")});
export const lost = error(types.Lost, ${describing("lost")});
`,
      "main.ts": `${header}
import type { TypedError } from "@openknot-ts/behavior";
import { check } from "./a";
import { lost } from "./b";
interface LostError extends TypedError<"Lost"> {}
export const checking = operation<string, string>()({
  run: (input) => {
    const checked = check(input);
    return checked.isError ? checked : input === "lost" ? failure(lost() as unknown as LostError) : success({ output: unchanged(input) });
  },
});
runApplication(defineApplication({ inputs: [checking] }));
`,
    });
    // Two definitions are of the one type, so it does not say which it is, and the other type has only one.
    const [dup, gone, ...others] = node("checking").raises ?? [];
    assert.deepEqual(others, []);
    assert.deepEqual(dup, { type: "Dup" }, type);
    assert.deepEqual([gone?.type, gone?.id, gone?.source?.file], ["Lost", node("lost").id, join(root, "b.ts")], type);
  }
});

const role = `${header}
export const RoleTaken = error("RoleTaken", ${describing("taken")}, { expected: true });
export type RoleState = { readonly id: string };
export const Role = model<RoleState>()({
  mutations: {
    create: (input: RoleState) => (input.id === "" ? failure(RoleTaken()) : success(input)),
  },
});
`;

test("an error that a model mutation raises is the error that its type names, with its node and where it is defined", async (t) => {
  const { root, node, nodes } = await graphOf(t, {
    "models/role.ts": role,
    "main.ts": `${header}
import { Role } from "./models/role";
import type { RoleState } from "./models/role";
export const createRoleOp = operation<RoleState, RoleState>()({
  run: (input) => {
    const made = Role.create(input);
    return made.isError ? made : success({ output: created(made.value) });
  },
});
runApplication(defineApplication({ inputs: [createRoleOp] }));
`,
  });

  const [raised] = node("createRoleOp").raises ?? [];
  assert.equal(nodes("RoleTaken").length, 1);
  assert.deepEqual(
    [raised?.type, raised?.expected, raised?.id, raised?.source?.file, raised?.source?.line],
    ["RoleTaken", true, node("RoleTaken").id, join(root, "models/role.ts"), 4],
  );
  assert.equal(node("RoleTaken").expected, true);
});

test("an error that a helper in another file returns is found by its type as well", async (t) => {
  const { root, node, nodes } = await graphOf(t, {
    "helpers/check.ts": `${header}
export const Gone = error("Gone", ${describing("gone")});
export function check(id: string) {
  return id === "" ? failure(Gone()) : success(id);
}
`,
    "main.ts": `${header}
import { check } from "./helpers/check";
export const checking = operation<string, string>()({
  run: (input) => {
    const checked = check(input);
    return checked.isError ? checked : success({ output: unchanged(input) });
  },
});
runApplication(defineApplication({ inputs: [checking] }));
`,
  });

  const [raised] = node("checking").raises ?? [];
  assert.equal(nodes("Gone").length, 1);
  assert.deepEqual(
    [raised?.type, raised?.expected, raised?.id, raised?.source?.file, raised?.source?.line],
    ["Gone", false, node("Gone").id, join(root, "helpers/check.ts"), 4],
  );
});

test("an error type that two definitions have is told by its type alone, never by a guessed definition", async (t) => {
  const { node } = await graphOf(t, {
    "a.ts": `${header}
export const Dup = error("Dup", ${describing("a")}, { expected: true });
export function checkA(id: string) {
  return id === "" ? failure(Dup()) : success(id);
}
`,
    "b.ts": `${header}
export const Dup = error("Dup", ${describing("b")});
`,
    "main.ts": `${header}
import { checkA } from "./a";
import "./b";
export const checking = operation<string, string>()({
  run: (input) => {
    const checked = checkA(input);
    return checked.isError ? checked : success({ output: unchanged(input) });
  },
});
runApplication(defineApplication({ inputs: [checking] }));
`,
  });

  assert.deepEqual(node("checking").raises, [{ type: "Dup" }]);
});

test("options that a shorthand property or an import names are read from the constant that it stands for", async (t) => {
  const { node } = await graphOf(t, {
    "opts.ts": `export const imported = { expected: true } as const;
export const flagged = true;
`,
    "main.ts": `${header}
import { imported, flagged } from "./opts";
const expected = true;
const quiet = false;
export const Short = error("Short", ${describing("short")}, { expected });
export const Quiet = error("Quiet", ${describing("quiet")}, { expected: quiet });
export const Imported = error("Imported", ${describing("imported")}, imported);
export const Flagged = error("Flagged", ${describing("flagged")}, { expected: flagged });
export const failing = operation<number, number>()({
  run: (n) =>
    n === 1 ? failure(Short()) : n === 2 ? failure(Quiet()) : n === 3 ? failure(Imported()) : n === 4 ? failure(Flagged())
    : success({ output: unchanged(n) }),
});
runApplication(defineApplication({ inputs: [failing] }));
`,
  });

  assert.deepEqual(
    ["Short", "Quiet", "Imported", "Flagged"].map((name) => node(name).expected),
    [true, false, true, true],
  );
  assert.deepEqual(
    node("failing").raises?.map(({ type, expected }) => [type, expected]),
    [
      ["Flagged", true],
      ["Imported", true],
      ["Quiet", false],
      ["Short", true],
    ],
  );
});

test("an error whose type is an interface that extends the type of an error() is that error", async (t) => {
  const { root, node, nodes, graph } = await graphOf(t, {
    "main.ts": `${header}
const notFound = error("NotFound", ${describing("not found")}, { expected: true });
export interface NotFoundError extends ReturnType<typeof notFound> {}
export const finding = operation<string, string>()({
  run: (input) => (input === "" ? failure(notFound() as NotFoundError) : success({ output: unchanged(input) })),
});
runApplication(defineApplication({ inputs: [finding] }));
`,
  });

  const [raised] = node("finding").raises ?? [];
  assert.equal(node("finding").raises?.length, 1);
  assert.equal(nodes("notFound").length, 1);
  assert.deepEqual(
    [raised?.type, raised?.expected, raised?.id, raised?.source?.file, raised?.source?.line],
    ["NotFound", true, node("notFound").id, join(root, "main.ts"), 4],
  );
  // The Behavior view has one knot of the error, which the node is: none of its own is made for the type.
  const data = blueprintData(graph, { kind: "flow", name: "flow", file: "main.ts", line: 1 });
  assert.deepEqual(
    data.graphLayouts["behavior:error"]?.roots.map(({ id }) => id),
    [`n${node("notFound").id}`],
  );
  assert.deepEqual(
    Object.values(data.N)
      .filter(({ type }) => type === "Error")
      .map(({ name }) => name),
    ["notFound"],
  );
  assert.equal(data.N[`n${node("finding").id}`]?.sections?.[0]?.groups[0]?.rows[0]?.id, `n${node("notFound").id}`);
});

test("an error that only an interface names by its type is the only definition of that type, and none when there are two", async (t) => {
  const { root, node } = await graphOf(t, {
    "a.ts": `${header}
export const lost = error("Lost", ${describing("lost")}, { expected: true });
export const twin = error("Twin", ${describing("twin")});
`,
    "b.ts": `${header}
export const twin = error("Twin", ${describing("twin again")});
`,
    "main.ts": `${header}
import type { TypedError } from "@openknot-ts/behavior";
import { lost, twin } from "./a";
import "./b";
export interface LostError extends TypedError<"Lost"> {}
export interface TwinError extends TypedError<"Twin"> {}
export const finding = operation<number, number>()({
  run: (n) =>
    n === 1 ? failure(lost() as unknown as LostError) : n === 2 ? failure(twin() as unknown as TwinError) : success({ output: unchanged(n) }),
});
runApplication(defineApplication({ inputs: [finding] }));
`,
  });

  const [lostError, twinError] = node("finding").raises ?? [];
  assert.deepEqual(
    [lostError?.type, lostError?.expected, lostError?.id, lostError?.source?.file, lostError?.source?.line],
    ["Lost", true, node("lost").id, join(root, "a.ts"), 4],
  );
  assert.deepEqual(twinError, { type: "Twin" });
});

const twins = {
  "a.ts": `${header}
export const dupA = error("Dup", ${describing("a")}, { expected: true });
export interface DupAError extends ReturnType<typeof dupA> {}
`,
  "b.ts": `${header}
export const dupB = error("Dup", ${describing("b")});
export interface DupBError extends ReturnType<typeof dupB> {}
`,
};
const returning = (imports: string, declarations: string, returned: string[]) => `${header}
${imports}
${declarations}
export const finding = operation<number, number>()({
  run: (n) =>
    ${returned.map((value, i) => `n === ${i + 1} ? failure(${value})`).join(" : ")} : success({ output: unchanged(n) }),
});
runApplication(defineApplication({ inputs: [finding] }));
`;

test("an error type that one operation raises from two definitions is told by its type alone, whichever is met last", async (t) => {
  const variants = {
    "a definition and an interface": [`dupB()`, `dupA() as DupAError`],
    "an interface and a definition": [`dupA() as DupAError`, `dupB()`],
    "both through their interfaces": [`dupA() as DupAError`, `dupB() as DupBError`],
    "both through their interfaces, the other way": [`dupB() as DupBError`, `dupA() as DupAError`],
  };
  for (const [name, returned] of Object.entries(variants)) {
    const { node } = await graphOf(t, {
      ...twins,
      "main.ts": returning(
        `import { dupA } from "./a";\nimport { dupB } from "./b";\nimport type { DupAError } from "./a";\nimport type { DupBError } from "./b";`,
        "",
        returned,
      ),
    });
    assert.deepEqual(node("finding").raises, [{ type: "Dup" }], name);
  }
  const local = await graphOf(t, {
    ...twins,
    "main.ts": returning(
      `import { dupA } from "./a";\nimport { dupB } from "./b";`,
      `export interface LocalAError extends ReturnType<typeof dupA> {}`,
      [`dupB()`, `dupA() as LocalAError`],
    ),
  });
  assert.deepEqual(local.node("finding").raises, [{ type: "Dup" }], "an interface declared where it is raised");
});

test("one definition that an operation reaches directly and through its interface keeps its link", async (t) => {
  const { root, node } = await graphOf(t, {
    "main.ts": `${header}
const notFound = error("NotFound", ${describing("not found")}, { expected: true });
export interface NotFoundError extends ReturnType<typeof notFound> {}
export const finding = operation<number, number>()({
  run: (n) => (n === 1 ? failure(notFound()) : n === 2 ? failure(notFound() as NotFoundError) : success({ output: unchanged(n) })),
});
runApplication(defineApplication({ inputs: [finding] }));
`,
  });

  const [raised, ...others] = node("finding").raises ?? [];
  assert.equal(others.length, 0);
  assert.deepEqual(
    [raised?.type, raised?.expected, raised?.id, raised?.source?.file, raised?.source?.line],
    ["NotFound", true, node("notFound").id, join(root, "main.ts"), 4],
  );
});

test("an error type that is ambiguous in an operation is still the definition when the workspace has only one", async (t) => {
  const { root, node } = await graphOf(t, {
    "helpers.ts": `${header}
import type { TypedError } from "@openknot-ts/behavior";
export const gone = error("Gone", ${describing("gone")}, { expected: true });
export function lookup(n: number): ReturnType<typeof failure<TypedError<"Gone">>> {
  return failure(gone() as TypedError<"Gone">);
}
`,
    "main.ts": `${header}
import { gone, lookup } from "./helpers";
export const finding = operation<number, number>()({
  run: (n) => (n === 1 ? failure(gone()) : n === 2 ? lookup(n) : success({ output: unchanged(n) })),
});
runApplication(defineApplication({ inputs: [finding] }));
`,
  });

  const [raised, ...others] = node("finding").raises ?? [];
  assert.equal(others.length, 0);
  assert.deepEqual(
    [raised?.type, raised?.expected, raised?.id, raised?.source?.file],
    ["Gone", true, node("gone").id, join(root, "helpers.ts")],
  );
});

const helped = (imports: string, returned: string[]) => `${header}
${imports}
export const finding = operation<number, number>()({
  run: (n) =>
    ${returned.map((value, i) => `n === ${i + 1} ? ${value}`).join(" : ")} : success({ output: unchanged(n) }),
});
runApplication(defineApplication({ inputs: [finding] }));
`;

test("an error type that two definitions have, raised only through helpers, is told by its type alone", async (t) => {
  const files = {
    ...twins,
    "helpers.ts": `${header}
import { dupA, type DupAError } from "./a";
import { dupB, type DupBError } from "./b";
export function failA() {
  return failure(dupA());
}
export function failB() {
  return failure(dupB());
}
export function failInterfaceA() {
  return failure(dupA() as DupAError);
}
export function failInterfaceB() {
  return failure(dupB() as DupBError);
}
`,
  };
  const imports = `import { failA, failB, failInterfaceA, failInterfaceB } from "./helpers";`;
  for (const returned of [
    ["failA()", "failB()"],
    ["failB()", "failA()"],
    ["failInterfaceA()", "failInterfaceB()"],
    ["failInterfaceB()", "failInterfaceA()"],
  ]) {
    const { node } = await graphOf(t, { ...files, "main.ts": helped(imports, returned) });
    assert.deepEqual(node("finding").raises, [{ type: "Dup" }], returned.join(" "));
  }
});

test("an error type that two definitions have is told by its type alone when only one is raised through a helper", async (t) => {
  const files = {
    ...twins,
    "helpers.ts": `${header}
import { dupA, type DupAError } from "./a";
export function failA() {
  return failure(dupA());
}
export function failInterfaceA() {
  return failure(dupA() as DupAError);
}
`,
  };
  for (const helper of ["failA", "failInterfaceA"]) {
    const { node } = await graphOf(t, {
      ...files,
      "main.ts": helped(`import { ${helper} } from "./helpers";\nimport "./b";`, [`${helper}()`]),
    });
    assert.deepEqual(node("finding").raises, [{ type: "Dup" }], helper);
  }
});

test("only what the result of run can fail with is raised, whatever the body gives to failure()", async (t) => {
  const { graph, node } = await graphOf(t, {
    "a.ts": `${header}
export const other = error("Other", ${describing("other")}, { expected: true });
export const first = error("First", ${describing("first")});
export const second = error("Second", ${describing("second")});
export function mapError(_outcome: unknown, map: () => ReturnType<typeof second>) {
  return failure(map());
}
`,
    "main.ts": `${header}
import { first, other, second, mapError } from "./a";
export const recovered = operation<number, number>()({
  run: (n) => {
    const attempt = n > 0 ? failure(other()) : success({ output: unchanged(n) });
    return attempt.isError ? success({ output: unchanged(n) }) : attempt;
  },
});
export const mapped = operation<number, number>()({
  run: (n) => (n > 0 ? mapError(failure(first()), () => second()) : success({ output: unchanged(n) })),
});
runApplication(defineApplication({ inputs: [recovered, mapped] }));
`,
  });

  assert.deepEqual(node("recovered").raises, []);
  assert.deepEqual(
    node("mapped").raises?.map(({ type }) => type),
    ["Second"],
  );

  // The errors that the knot of an operation shows are those of its outcome, which its return type declares: what its run gives to
  // failure() and recovers from or maps is not shown, though the run has it.
  const data = blueprintData(graph, { kind: "flow", name: "flow", file: "main.ts", line: 1 });
  const errorsOf = (name: string) => {
    const operation = data.graphLayouts["behavior:operation"]!.roots.find(({ id }) => data.N[id]!.name === name);
    return operation!.children.filter(({ section }) => section === "raises").map(({ id }) => data.N[id]!.name);
  };
  assert.deepEqual(errorsOf("recovered"), []);
  assert.deepEqual(errorsOf("mapped"), ["second"]);
});

test("a result that fails with a wide error type takes what the body fails with, which it is assignable to", async (t) => {
  const { node } = await graphOf(t, {
    "main.ts": `${header}
import { isTypedError } from "@openknot-ts/behavior";
const notFound = error("NotFound", ${describing("not found")}, { expected: true });
const unrelated = error("Unrelated", ${describing("unrelated")});
export const rethrowing = operation<number, number>()({
  run: (n) => {
    try {
      if (n < 0) throw new Error("x");
    } catch (caught) {
      if (isTypedError(caught)) return failure(caught);
      throw caught;
    }
    return n === 0 ? failure(notFound()) : success({ output: unchanged(n) });
  },
});
export const recovering = operation<number, number>()({
  run: (n) => {
    const attempt = n > 0 ? failure(unrelated()) : success({ output: unchanged(n) });
    return attempt.isError ? success({ output: unchanged(n) }) : attempt;
  },
});
runApplication(defineApplication({ inputs: [rethrowing, recovering] }));
`,
  });

  assert.deepEqual(
    node("rethrowing").raises?.map(({ type, expected }) => [type, expected]),
    [["NotFound", true]],
  );
  // A result that cannot fail does not raise what the body recovers from.
  assert.deepEqual(node("recovering").raises, []);
});
