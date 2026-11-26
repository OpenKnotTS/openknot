import { command, expose, guard, hook, query } from "../../src/index.ts";
import { provideFlow } from "../../src/wire.ts";
import type { Outcome } from "@openknot-ts/behavior";
import { failure, success } from "@openknot-ts/behavior";
import type { Definition } from "@openknot-ts/wire";
import { unit } from "@openknot-ts/wire";

/**
 * Everything that can require a port: handlers, a hook called directly, a guard and an input (both reached through an
 * exposure), and a plain unit that a command requires. Each consumer uses the port through `use` and is invoked the way
 * the application invokes it.
 */
export type Consumer = "command" | "query" | "hook" | "guard" | "expose" | "unit";

/** The Unit of Work mode a consumer runs in, as the matrix reports it. */
export const modeOf = (consumer: Consumer): string =>
  consumer === "command" || consumer === "unit" ? "read-write" : consumer === "query" ? "read-only" : "none";

type Use = (resolved: never) => Promise<Outcome<void, Error>>;
type Scope = { readonly resolve: (reference: Definition) => unknown };
type Handle = (input: unknown, options: object) => Promise<Outcome<unknown, Error>>;
type Application = Scope;

/** The factories take the port as one requirement whose type the matrix does not track. */
const loose = (factory: unknown) => factory as (options: object) => Definition;

export function consumerOf(port: object, consumer: Consumer, use: Use, events: string[]) {
  const requirements = { save: port };
  const run = (_input: unknown, ctx: { readonly save: never }) => use(ctx.save);

  if (consumer === "guard" || consumer === "expose") {
    const entry =
      consumer === "guard"
        ? loose(expose)({
            guards: {
              access: loose(guard<void>())({ requirements, run }),
            },
            run: () => (events.push("expose:ran"), success()),
          })
        : loose(expose)({
            requirements,
            run: (input: unknown, ctx: { readonly save: never }) => (events.push("expose:ran"), run(input, ctx)),
          });
    return {
      definitions: [] as Definition[],
      modules: [provideFlow([entry as never])],
      invoke: async (app: Application, _scope: Scope, signal: AbortSignal): Promise<Outcome<unknown, Error>> => {
        try {
          const request =
            consumer === "guard" ? { input: undefined, access: undefined, signal } : { input: undefined, signal };
          return success(await (app.resolve(entry) as (request: object) => Promise<unknown>)(request));
        } catch (error) {
          return failure(error as Error);
        }
      },
    };
  }

  const relay = unit({
    lifetime: "scoped",
    requirements: requirements as never,
    factory: ((values: { readonly save: never }) => ({ call: values.save })) as never,
  }) as Definition;
  const handler =
    consumer === "command"
      ? loose(command)({ requirements, run })
      : consumer === "query"
        ? loose(query)({ requirements, run })
        : consumer === "hook"
          ? loose(hook())({ requirements, run })
          : loose(command)({
              requirements: { relay },
              run: (_input: unknown, ctx: { readonly relay: { readonly call: never } }) => use(ctx.relay.call),
            });
  return {
    definitions: consumer === "unit" ? [relay, handler] : [handler],
    modules: [],
    invoke: (_app: Application, scope: Scope, signal: AbortSignal) =>
      (scope.resolve(handler) as Handle)(undefined, consumer === "hook" ? { signal, actor: undefined } : { signal }),
  };
}
