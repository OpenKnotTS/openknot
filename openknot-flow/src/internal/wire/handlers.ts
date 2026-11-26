import type { ExecutionIdentity, ExecutionOptions } from "../../execution.ts";
import type { GuardDefinition } from "../../guard.ts";
import { isGuard } from "../../guard.ts";
import { HandlerRun, isHandler } from "../../handlers.ts";
import type { HandlerDefinition } from "../../handlers.ts";
import type { HookDefinition } from "../../hook.ts";
import { isHook } from "../../hook.ts";
import type { UnitOfWorkContext, UnitOfWorkMode } from "../../unit-of-work.ts";
import { addCheckpoints, portKeys } from "../checkpoint.ts";
import type { ExecutionEnvironment } from "../execution-runtime.ts";
import { createGuardExecutor, createHookExecutor } from "../guard-execution.ts";
import type { RuntimeUnitOfWork } from "../uow-runtime.ts";
import type { AdapterRuntime, FamilyAdapter } from "./shared.ts";
import { lifetime } from "./shared.ts";
import type { Outcome } from "@openknot-ts/behavior";
import type { Definition } from "@openknot-ts/wire";
import { unit } from "@openknot-ts/wire";

type HandlerWork = (
  signal: AbortSignal,
  execution: ExecutionIdentity,
  uow: UnitOfWorkContext,
) => Promise<Outcome<unknown, Error>>;
interface Gateway {
  run(
    definition: HandlerDefinition,
    options: ExecutionOptions,
    driver: RuntimeUnitOfWork,
    mode: UnitOfWorkMode,
    work: HandlerWork,
  ): Promise<Outcome<unknown, Error>>;
}

/** Commands and queries: internal dependencies executed within a scope. */
export function adaptHandlers(runtime: AdapterRuntime): FamilyAdapter {
  // One gateway for commands and queries; each call carries its own Unit of Work mode.
  const gateway = unit({
    requirements: { environment: runtime.environment },
    factory: ({ environment }): Gateway => ({
      run: async (definition, options, driver, mode, work) => {
        // environment.run() already turns every failure into an Outcome.
        const result = await environment.run(
          options,
          (signal, execution) =>
            environment.uow.run(driver, mode, execution, signal, (uow) => work(signal, execution, uow)),
          { kind: definition.kind, reference: definition },
        );
        if (result.isError) {
          environment.uow.fail(result.error);
        }
        return result;
      },
    }),
  });
  return (definition) => {
    if (isHandler(definition)) {
      // Fixed per definition, so constructing a handler in a scope only binds its resolved values.
      const keys = Object.keys(definition.requirements);
      const ports = portKeys(definition.requirements);
      const mode = definition.kind === "command" ? "read-write" : "read-only";
      // Handlers, hooks and guards read their execution from the environment, so they are built from their
      // requirements alone, once unless one of those is scoped.
      return {
        reference: definition,
        pure: true,
        provider: unit({
          lifetime,
          requirements: {
            ...definition.requirements,
            __gateway: gateway,
            __uow: definition.unitOfWork,
            __environment: runtime.environment,
          } as Readonly<Record<string, Definition>>,
          factory: (values) => {
            const environment = values.__environment as ExecutionEnvironment;
            const resolved: Record<string, unknown> = {};
            for (const key of keys) {
              resolved[key] = values[key];
            }
            addCheckpoints(resolved, ports, environment);
            const gateway = values.__gateway as Gateway;
            const unitOfWork = values.__uow as RuntimeUnitOfWork;
            return (input: unknown, options: ExecutionOptions = {}) =>
              gateway.run(definition, options, unitOfWork, mode, async (signal, execution, uow) =>
                definition[HandlerRun](
                  input as never,
                  Object.freeze({ ...resolved, signal, actor: execution.actor, uow }) as never,
                ),
              );
          },
        }),
      };
    }
    return undefined;
  };
}

/**
 * Hooks and guards are internal dependencies executed within a scope, which read their execution from the environment:
 * they are built from their requirements alone, once unless one of those is scoped.
 */
function checks<Check extends HookDefinition | GuardDefinition>(
  isCheck: (value: unknown) => value is Check,
  executor: (check: Check, dependencies: Record<string, unknown>, environment: ExecutionEnvironment) => unknown,
): (runtime: AdapterRuntime) => FamilyAdapter {
  return (runtime) => (definition) => {
    if (!isCheck(definition)) {
      return undefined;
    }
    const ports = portKeys(definition.requirements);
    return {
      reference: definition,
      pure: true,
      provider: unit({
        lifetime,
        requirements: { ...definition.requirements, __environment: runtime.environment } as Readonly<
          Record<string, Definition>
        >,
        factory: ({ __environment, ...dependencies }) => {
          const environment = __environment as ExecutionEnvironment;
          addCheckpoints(dependencies, ports, environment);
          return executor(definition, dependencies, environment);
        },
      }),
    };
  };
}

export const adaptHooks = checks(isHook, createHookExecutor);
export const adaptGuards = checks(isGuard, createGuardExecutor);
