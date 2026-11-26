import { capability, error } from "@openknot-ts/behavior";

export interface VersionFields {
  readonly version: number;
}

/** Stable identity for the model's optimistic concurrency capability. */
export const versioning = capability<VersionFields>()({ name: "versioning", fields: ["version"] });
export const versioned = (): typeof versioning => versioning;

/** A primary key column's value. */
export type VersionKeyValue = string | number | bigint | boolean | Date;

/** A row's identity: its primary key value, or a composite key's values by the property name of their columns. */
export type VersionKey = VersionKeyValue | { readonly [property: string]: VersionKeyValue };

function isRecord(id: VersionKey): id is { readonly [property: string]: VersionKeyValue } {
  if (typeof id !== "object" || id === null) {
    return false;
  }

  const prototype: unknown = Object.getPrototypeOf(id);
  return prototype === Object.prototype || prototype === null;
}

function describe(id: VersionKey): string {
  return isRecord(id)
    ? Object.entries(id)
        .map(([property, value]) => `${property}=${String(value)}`)
        .join(", ")
    : String(id);
}

/** A lost update is the anticipated outcome of optimistic concurrency, not a defect, wherever a writer throws it. */
export const VersionConflict = error(
  "VersionConflict",
  (target: string, id: VersionKey, expectedVersion: number) => ({
    message: `Version conflict on ${target} ${describe(id)}: expected version ${expectedVersion}`,
    target,
    id,
    expectedVersion,
  }),
  { expected: true },
);

export interface VersionConflict extends ReturnType<typeof VersionConflict> {}
