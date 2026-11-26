import type {} from "@openknot-ts/behavior/wire";
import { writerCapability } from "@openknot-ts/drizzle-writer";
import { VersionConflict, versioning } from "@openknot-ts/versioning";
import type { VersionKey, VersionKeyValue } from "@openknot-ts/versioning";
import { unit } from "@openknot-ts/wire";

function keyValue(value: unknown): VersionKeyValue {
  return typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    typeof value === "boolean" ||
    value instanceof Date
    ? value
    : String(value);
}

/** Provides optimistic locking for Drizzle writers. */
export const drizzleVersioning = unit({
  provides: versioning,
  factory: () =>
    writerCapability({
      write(state, operation) {
        const value: unknown = Reflect.get(state, "version");
        if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)) {
          throw new TypeError("A stored version must be a positive integer");
        }
        const version = value as number | undefined;
        if (operation === "delete" && version === undefined) {
          throw new TypeError("A versioned delete requires the stored state, including its version");
        }
        return {
          stored: version !== undefined,
          insert: { version: 1 },
          update: { version: (version ?? 0) + 1 },
          ...(version === undefined ? {} : { where: { version } }),
          conflict: ({ table, key }) => {
            const entries = Object.entries(key);
            const id: VersionKey =
              entries.length === 1
                ? keyValue(entries[0]![1])
                : Object.fromEntries(entries.map(([name, part]) => [name, keyValue(part)]));
            return VersionConflict(table, id, version ?? 0);
          },
        };
      },
    }),
});
