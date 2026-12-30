import type { LockCommands } from "./index.ts";
import { redisLockOf } from "./index.ts";
import type { UnattendedFailures } from "@openknot-ts/error-reporting";
import { unattendedFailures } from "@openknot-ts/error-reporting/wire";
import { lock } from "@openknot-ts/lock/wire";
import type { Requirements, RequirementsOptions, ResolvedReferences } from "@openknot-ts/wire";
import { unit } from "@openknot-ts/wire";

export function redisLock<const R extends Requirements = {}>(
  options: RequirementsOptions<R> & {
    readonly commands: (dependencies: ResolvedReferences<R>) => LockCommands;
    readonly prefix?: string | ((dependencies: ResolvedReferences<R>) => string);
  },
) {
  return unit({
    provides: lock,
    requirements: { ...options.requirements, __failures: unattendedFailures } as R & {
      readonly __failures: typeof unattendedFailures;
    },
    factory: (dependencies) =>
      redisLockOf(options.commands(dependencies), {
        failures: dependencies.__failures as UnattendedFailures,
        prefix: typeof options.prefix === "function" ? options.prefix(dependencies) : options.prefix,
      }),
  });
}
