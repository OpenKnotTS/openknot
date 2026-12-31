import { brokerStore } from "@openknot-ts/knot-broker";
import type { Definition } from "@openknot-ts/wire";
import { composeModule, defineApplication, runApplication } from "@openknot-ts/wire";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

/** An application of a store and what it requires, on a database that has no table yet. */
export function start(definitions: readonly Definition[]) {
  return runApplication(
    defineApplication({ modules: [composeModule({ providers: definitions.map((source) => ({ source })) })] }),
    { stopOn: [], env: { LOG_LEVEL: "error" } },
  );
}

/** The store's contract on a real database. */
export async function storeContract(definitions: readonly Definition[]): Promise<void> {
  const app = await start(definitions);
  try {
    const store = app.resolve(brokerStore);
    const one = { id: "one", url: "http://one", token: "1" };
    const two = { id: "two", url: "http://two", token: "2" };
    assert.equal(await store.renew("one"), false);
    await Promise.all([store.join(one), store.join(two)]);
    await store.join(one);
    await sleep(60);
    assert.equal(await store.renew("two"), true);
    const members = new Map((await store.members()).map((member) => [member.id, member]));
    assert.equal(members.size, 2);
    assert.equal(members.get("one")!.url, "http://one");
    assert.ok(members.get("one")!.silentMs >= 50 && members.get("two")!.silentMs < members.get("one")!.silentMs);

    for (let index = 0; index < 25; index++) {
      await store.put("one", String(index));
    }
    await store.put("two", "kept");
    await store.put("gone", "orphan");
    const first = await store.take("one", 10);
    assert.deepEqual(
      first,
      Array.from({ length: 10 }, (_, index) => String(index)),
    );
    // Two readings at once never return the same message.
    const rest = await Promise.all([store.take("one", 10), store.take("one", 10)]);
    for (let more = await store.take("one", 10); more.length > 0; more = await store.take("one", 10)) {
      rest.push(more);
    }
    assert.deepEqual(
      rest
        .flat()
        .map(Number)
        .sort((a, b) => a - b),
      Array.from({ length: 15 }, (_, index) => index + 10),
    );

    await store.leave(["one"]);
    assert.deepEqual(
      (await store.members()).map(({ id }) => id),
      ["two"],
    );
    assert.deepEqual(await store.take("gone", 10), []);
    assert.deepEqual(await store.take("two", 10), ["kept"]);
    await store.leave(["two"]);
  } finally {
    await app.stop();
  }
}
