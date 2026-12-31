# Drizzle versioning

`@openknot-ts/drizzle-versioning` supplies `drizzleVersioning`, a Wire implementation of the `versioning` capability. Declare `versioned()` on a model and bind its writer to `drizzleWriter`; no writer names the capability:

```ts
const Role = model<{ id: string; name: string }>()({ capabilities: [versioned()] });
const roles = writer(Role);
const roleStorage = plug({
  port: roles,
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) => drizzleWriter(roleTable, capabilities),
});
// Include roleStorage, drizzleVersioning and the one Unit of Work that drizzle-writer documents: it supplies the
// `transaction` contract and binds `defaultUnitOfWork`.
```

A draft without a version inserts with version 1. A stored state updates to the next version only when the primary key and previous version match; delete uses the same condition. A duplicate insert or stale update/delete throws the expected `VersionConflict`, which Flow preserves and rolls back. A delete whose state has no `version` is a `TypeError` thrown before any statement, so an unversioned state never removes a row; a version that is not a positive integer is a `TypeError` too. Both are defects of the caller. The table must hold a `version` column that is a non-null integer, which `drizzleWriter` checks when it compiles. Composite key values are named by their JavaScript property names. See [the SQLite example](examples/sqlite.ts) for a complete application.

There is no `deleteById`: the writer requires stored state, including its version.

## Known limitations

- SQLite, through `node:sqlite`, and PostgreSQL only; the dialect is not checked at startup, a mismatch surfaces at the first write.
- A raw `db.update` or a `writer<F>()` bulk update bypasses the capabilities.
- A stored generated expression as primary key is not supported, and where the key has generated columns a duplicate insert that does not carry the key is the driver's raw unique violation rather than `VersionConflict` (see [drizzle-writer](../drizzle-writer/README.md#known-limitations)).
- An insert without a key takes the key from a sequence or default, so a collision there (for example a `serial` that fell behind the stored ids) surfaces as the driver's raw unique violation, not as `VersionConflict`.
- Database triggers may come later.
