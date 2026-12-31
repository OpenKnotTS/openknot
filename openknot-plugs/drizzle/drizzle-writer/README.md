# Drizzle writer

`@openknot-ts/drizzle-writer` supplies generic model writers for Drizzle sessions on SQLite, through `node:sqlite`, and PostgreSQL. A model writer is bound to its table without naming the model's capabilities.

The writes must join the Flow transaction, so the `transaction` contract and Flow's `defaultUnitOfWork` share **one** `drizzleUnitOfWork`: it is created once, supplies the contract, and the Unit of Work plug binds that same contract. A second `drizzleUnitOfWork` has an async context of its own, and its writes would run outside the Flow transaction. `WriterTransaction` is therefore a Unit of Work implementation, not a bare `current()`.

```ts
import { drizzleUnitOfWork } from "@openknot-ts/drizzle-uow";
import { defaultUnitOfWork } from "@openknot-ts/flow";
import { drizzleWriter, transaction } from "@openknot-ts/drizzle-writer";
import { plug, unit } from "@openknot-ts/wire";

// The one Unit of Work: provided for drizzle-writer, bound as Flow's Unit of Work, and shared by readers and writers.
const transactions = unit({
  provides: transaction,
  requirements: { database },
  factory: ({ database }) => drizzleUnitOfWork({ database }),
});
const unitOfWork = plug({ port: defaultUnitOfWork, requirements: { transaction }, bind: ({ transaction }) => transaction });
const roleStorage = plug({
  port: roleWriter,
  requirements: { drizzleWriter },
  bind: ({ drizzleWriter, capabilities }) => drizzleWriter(roles, capabilities),
});
```

The [quick-start](../../../example/quick-start/src/plugs/io/index.ts) example wires an existing transaction unit into the contract with `unit({ provides: transaction, requirements: { transaction: ownTransaction }, factory: ({ transaction }) => transaction })`; that is the same instance, so it is equivalent.

`drizzleWriter(table, capabilities)` takes the `capabilities` that `bind` receives, a tuple typed from the model (`CapabilityBindings<M>`). Omitting them, passing `[]` or another model's bindings does not compile, and neither does a table whose columns do not hold the capabilities' fields with the same types: a nullable `version` column.

**What an upsert stores.** Every value of the state must have a column. A model with a field that the table lacks does not compile, and a state that still carries such a value is a `TypeError` before anything is written, for the whole batch. Only the `entity` name of a managed state needs no column: it is the model's constant and stays in the receipt. For a value the state does not hold:

| The state | On an update |
| --- | --- |
| holds the field as `undefined` | A nullable column becomes `NULL`, and the receipt keeps `undefined`. A `NOT NULL` column keeps its value. |
| does not have the field | The column keeps its value: it may be one that the model does not know, such as `created_at`. |

To remove an optional field, a mutation therefore returns it as `undefined` (`{ ...role, note: undefined }`) instead of leaving it out. An inserted row takes the column's default in both cases.

A capability implementation created by `writerCapability({ write })` receives the state and the operation (`"upsert"` or `"delete"`) and returns a `CapabilityWrite`:

| Field | Meaning |
| --- | --- |
| `stored` | `true` updates the row by its key and never inserts. `false` inserts: a state without its key is a plain `INSERT`, and a state with its whole key is `INSERT … ON CONFLICT (key) DO NOTHING`, where zero rows is the `conflict` error. Omitted is the default upsert below. Implementations that decide differently for one state are a `TypeError`. On a table whose key has generated columns, `stored` is read against the generated-key rule below. |
| `insert` | Column values for the inserted row. |
| `update` | Column values for the update, or for the `DO UPDATE SET` of an upsert. |
| `where` | Column equality conditions added to the primary key condition. They apply to an update by key (`stored: true`, or the generated-key rule below when the state carries its whole key), to a delete, and, for an upsert without `stored`, to the conflict update as its `WHERE` (only these conditions: the conflict target already matches the key), so a row whose columns differ is left unchanged. They do not apply to a plain insert, which has no existing row to match, nor to `stored: false` with the whole key (`ON CONFLICT DO NOTHING`). |
| `conflict` | Constructs the error when no row changes. Without it the error depends on the statement: an insert, a conflict update or a delete that returns no row throws `Error("No row affected in <table>")`; an update by key (`stored: true`, or the generated-key rule below) that matches no row throws `TypeError("No row matched the key of the <table> state")`. |

**Upsert on a table whose key has no generated column.** The statement is chosen in this order, from the capabilities' `stored` decision and from how much of the primary key the state carries:

1. **`stored: true`**: the whole key is required, otherwise `TypeError` ("A stored <table> state requires its primary key <name>"). The statement is `UPDATE … SET … WHERE key [AND capability conditions] RETURNING`, or a `SELECT` of that row when there is nothing to update. It never inserts; no row matched is the `conflict` error, or a `TypeError` without one.
2. **The state carries no key part** (the database fills the key from a default, such as `gen_random_uuid()` or autoincrement), whether `stored` is `false` or undecided: a plain `INSERT … RETURNING` without an ON CONFLICT clause, because a state without its key cannot conflict on it. This holds with or without values to update, and the default key comes back into the receipt.
3. **The state carries only part of a composite key**: `TypeError`, the state carries only part of its primary key, as on a table with generated key columns.
4. **The state carries its whole key**:
   - `stored: false`: `INSERT … ON CONFLICT (key) DO NOTHING RETURNING`; zero rows is the `conflict` error;
   - undecided, the default: `INSERT … ON CONFLICT (key) DO UPDATE SET … [WHERE capability conditions] RETURNING`. With nothing else to update the set is `SET key = key`, which exists only here, where the key is present. A row that the `where` leaves unchanged returns nothing, which is the `conflict` error.

**Upsert on a table whose key has generated columns** (`GENERATED ALWAYS` identity or a generated expression). The database assigns those columns and an `INSERT` silently drops them, so the key chooses the statement, and a `stored` decision that contradicts it is an error. Once per table the key columns are split into the generated ones (G) and the others (R). The generated key cannot be inserted, so an existing row is matched by `UPDATE` instead of by a conflict:

| The state carries | Result |
| --- | --- |
| All of G and all of R | `UPDATE … SET … WHERE key [AND capability conditions] RETURNING`. No row matched is the capability's `conflict` error, or a `TypeError` ("No row matched the key") without one. With nothing to update, the row is re-read with a separate `SELECT` (same key and capability conditions) instead of one `UPDATE … RETURNING` statement; the same applies to `stored: true` on an ordinary key. If a capability decided `stored: false`, nothing is inserted, because the generated key would be dropped: the writer throws its `conflict`, or a `TypeError` ("generated key … cannot be inserted") without one. |
| None of G and all of R | `INSERT … RETURNING`; the generated key comes back into the receipt. A capability that decided `stored: true` contradicts it: `TypeError` ("must carry its generated key"). |
| Anything else (part of G, or missing part of R) | `TypeError`: the state carries only part of its primary key. |

`upsertAll` applies the same rules to each state, in input order. A delete always needs the whole key.

Contributions are applied in model declaration order. Each state produces one statement and `RETURNING` supplies the receipt. Only an update by key (the generated-key rule and `stored: true`) re-reads the row with a `SELECT` when there is nothing to update; the default `ON CONFLICT` upsert of a state that carries its key stays a single statement, with `DO UPDATE SET key = key`, and a state without its key is a plain `INSERT`; batch operations keep the input order and run in the Flow transaction, so a failing state rolls the batch back.

Deletes require the state; there is no delete-by-id API.

## Known limitations

- SQLite, through `node:sqlite`, and PostgreSQL only. The dialect is not checked at startup; a mismatch surfaces at the first write.
- A raw `db.update` or a bulk update through `writer<F>()` bypasses the model's capabilities.
- A primary key that is a stored generated expression (for example `slug TEXT GENERATED ALWAYS AS (lower(code)) STORED PRIMARY KEY`) is not supported. A new state cannot know the key the database will compute, so a duplicate insert surfaces as the driver's raw unique violation, not as the capability's `conflict`. A receipt does carry the key (`RETURNING`), and an upsert with it is a normal `UPDATE … WHERE slug = …`. An update can silently change the row's identity: changing `code` moves `slug` from `'ab'` to `'cd'`, and the next write of the old key matches no row.
- A composite key with a part that the database fills (a uuid default, `serial`, `GENERATED BY DEFAULT AS IDENTITY`, `$defaultFn`) needs care: a state that carries only some of its key parts is a `TypeError`, while a state that carries none is a plain `INSERT`. That insert succeeds when every key part has a database default (for example `PRIMARY KEY (id uuid DEFAULT gen_random_uuid(), created timestamptz DEFAULT now())`); otherwise the database rejects it with the driver's raw NOT NULL violation (for example a `tenant` part without a default next to an `id` part with one).
- An insert without a key takes the key from a sequence or default, so a collision there (for example a `serial` that fell behind the stored ids) surfaces as the driver's raw unique violation, not as the capability's `conflict`.
- On a table whose key has generated columns an insert cannot name a conflict, so a duplicate surfaces as the driver's raw unique violation, not as the capability's `conflict`. A state that carries its whole key never inserts, so a duplicate insert with an existing key is the capability's `conflict` or a `TypeError`, as above.
- Database triggers that enforce capabilities independently of the writer may come later.
