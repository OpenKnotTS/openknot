import type { UnitOfWorkImplementation } from "@openknot-ts/flow";
import { outboxStore } from "@openknot-ts/outbox";
import type { Application, Definition } from "@openknot-ts/wire";
import { composeModule, defineApplication, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

export const leaseMs = 300;

/** An application of a store and what it requires. */
export function start(definitions: readonly Definition[]) {
  return runApplication(
    defineApplication({ modules: [composeModule({ providers: definitions.map((source) => ({ source })) })] }),
    { stopOn: [], env: { LOG_LEVEL: "error" } },
  );
}

/** The store's contract, on a database without records, with a lease of `leaseMs`. */
export async function storeContract(
  definitions: readonly Definition[],
  unitOfWork: (app: Application) => UnitOfWorkImplementation,
): Promise<void> {
  const app = await start(definitions);
  try {
    const store = app.resolve(outboxStore);
    const save = (ids: readonly string[], refused = false, lane?: number) =>
      unitOfWork(app).transaction(
        async () => {
          await store.save([]);
          await store.save(
            ids.map((id) => ({ id, name: "roles", message: { id }, ...(lane === undefined ? {} : { lane }) })),
          );
          if (refused) {
            throw new Error("refused");
          }
        },
        { mode: "read-write", signal: new AbortController().signal, actor: undefined },
      );
    const claim = async (owner: string, limit = 10, lane?: number) =>
      (await store.claim("roles", owner, limit, lane)).map((record) => record.id);

    // Records are of the transaction that saves them.
    await assert.rejects(store.save([{ id: "x", name: "roles", message: 1 }]), /Unit of Work's transaction/);
    await assert.rejects(save(["x"], true), /refused/);
    assert.equal(await store.heldFor("roles", "one"), undefined);
    await save(["a", "b"]);
    await save(["c"]);
    assert.equal(await store.heldFor("roles", "one"), 0);

    // One owner holds the name, in the order of insertion, until its lease ends.
    assert.deepEqual(await store.claim("roles", "one", 2), [
      { id: "a", name: "roles", message: { id: "a" }, attempts: 0 },
      { id: "b", name: "roles", message: { id: "b" }, attempts: 0 },
    ]);
    assert.deepEqual(await claim("two"), []);
    const held = await store.heldFor("roles", "two");
    assert.ok(held !== undefined && held > 0 && held <= leaseMs + 1, String(held));
    assert.equal(await store.renew(["a", "b"], "one"), true);
    assert.equal(await store.renew(["a"], "two"), false);
    await sleep(leaseMs + 20);
    assert.equal(await store.heldFor("roles", "two"), 0);
    assert.deepEqual(await claim("two"), ["a", "b", "c"]);
    assert.equal(await store.renew(["a", "b"], "one"), false);

    // Only the owner gives its records back or counts an attempt.
    await store.attempted("a", "one", "late");
    await store.setAside("a", "one", "late");
    await store.release(["a", "b"], "one");
    assert.deepEqual(await claim("one"), []);
    await store.attempted("a", "two", "Error: unavailable");
    await store.release(["b", "c"], "two");
    const stuck = [{ id: "a", name: "roles", attempts: 1, error: "Error: unavailable", setAside: false }];
    assert.deepEqual(await store.stuck(1), stuck);
    assert.deepEqual(await store.stuck(1, "roles"), stuck);
    assert.deepEqual(await store.stuck(1, "other"), []);
    assert.deepEqual(await store.stuck(2), []);

    await store.discard("a");
    assert.deepEqual(await claim("one"), ["b", "c"]);
    await store.complete(["b", "c"]);
    assert.equal(await store.heldFor("roles", "one"), undefined);

    // Each lane has an owner of its own.
    await save(["d", "e"], false, 0);
    await save(["f", "g"], false, 7);
    assert.deepEqual([...(await store.lanes("roles"))].toSorted(), [0, 7]);
    assert.deepEqual(await claim("one", 1, 0), ["d"]);
    assert.deepEqual(await claim("two", 1, 0), []);
    assert.equal(await store.heldFor("roles", "two", 7), 0);
    assert.deepEqual(await claim("two", 1, 7), ["f"]);
    assert.ok(((await store.heldFor("roles", "one", 7)) ?? 0) > 0);

    // The wait after a failure holds the lane for every owner, until it ends or the record is retried.
    await store.attempted("f", "two", "Error: one", leaseMs);
    assert.deepEqual(await claim("one", 1, 7), []);
    assert.deepEqual(await claim("two", 1, 7), []);
    const waiting = await store.heldFor("roles", "two", 7);
    assert.ok(waiting !== undefined && waiting > 0 && waiting <= leaseMs + 1, String(waiting));
    await sleep(leaseMs + 20);
    assert.equal((await store.claim("roles", "two", 1, 7))[0]?.attempts, 1);
    await store.attempted("f", "two", "Error: one", 60_000);
    assert.equal(await store.retry("f"), "roles");
    assert.equal((await store.claim("roles", "two", 1, 7))[0]?.attempts, 0);

    // A record set aside holds back nothing, until it is retried in its old place.
    await store.attempted("f", "two", "Error: one");
    assert.deepEqual(await claim("two", 1, 7), ["f"]);
    await store.setAside("f", "two", "Error: two");
    assert.deepEqual(await store.stuck(1), [
      { id: "f", name: "roles", attempts: 2, error: "Error: two", setAside: true },
    ]);
    assert.deepEqual(await claim("two", 10, 7), ["g"]);
    await store.complete(["g"]);
    assert.equal(await store.heldFor("roles", "two", 7), undefined);
    assert.deepEqual(await store.lanes("roles"), [0]);
    assert.equal(await store.retry("f"), "roles");
    assert.equal(await store.retry("missing"), undefined);
    assert.deepEqual(await store.stuck(1), []);
    assert.deepEqual(await claim("two", 10, 7), ["f"]);
    await store.complete(["d", "e", "f"]);
    assert.deepEqual(await store.lanes("roles"), []);
  } finally {
    await app.stop();
  }
}
