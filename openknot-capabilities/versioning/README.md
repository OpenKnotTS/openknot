# Versioning

Declare `versioned()` in a model’s `capabilities` to add a numeric `version` to stored state; it is optional in a draft. `versioning` is the stable capability identity.

`@openknot-ts/versioning` owns the optimistic concurrency vocabulary: `VersionConflict(target, id, expectedVersion)`, where `id` is a `VersionKey`: the row's primary key value (a string, number, bigint, boolean or `Date`), or for a composite key the values by the JavaScript property names of its columns. A write that matches no row at the expected version throws `VersionConflict`. When a plug, such as a writer, throws it, Flow keeps its identity and rolls the Unit of Work back, and, since `VersionConflict` is declared `expected`, logs it at `warn` without the error object and reports it as expected, as every record of an execution does; called directly from handler code, which is not a plug call, it is an unexpected throw that becomes `InternalFlowError`.

The conditional write itself belongs to data access, as in Spring's `@Version`: an implementation such as [`@openknot-ts/drizzle-versioning`](../../openknot-plugs/drizzle/drizzle-versioning/README.md) writes `version + 1` where the stored version matches, and throws `VersionConflict` when no row changed. Row ↔ domain mapping stays in application code.
