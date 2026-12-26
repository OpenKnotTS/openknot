# Testing without infrastructure

A model is called directly: `Reading.take(reading, last)`. An operation runs through `standalone`, with its readers supplied by `override`. An action runs through its exposure with in-memory plugs, so guards, the Unit of Work and publication are the real ones; a port left without one fails to compile.

```ts
test("a reading is taken and tells its house", async () => {
  const takeReading = standalone(takeReadingOp, [override(lastReading, async () => earlier)]);
  const result = await takeReading({ dial: night, reading });

  assert.ok(!result.isError);
  assert.equal(result.value.output.changeType, "created");
  assert.equal(result.value.events[0]!.houseId, "h1");
});

test("a lower reading saves and publishes nothing", async () => {
  const saved: unknown[] = [];
  const published: ReadingEvent[] = [];

  const app = await runApplication(
    defineApplication({
      inputs: [takeReadingExposure],
      modules: [
        plug({ port: findDial, bind: () => async () => night }),
        plug({ port: lastReading, bind: () => async () => ({ ...earlier, units: 130 }) }),
        plug({ port: readingWriter, bind: () => inMemory<ReadingState>(saved) }),
        plug({ port: readingPublisher, bind: () => (event) => void published.push(event) }),
      ],
    }),
    { env: {}, stopOn: [] },
  );

  try {
    const request = { input: reading, actor: { userId: "u1" } };
    await assert.rejects(app.resolve(takeReadingExposure)(request), LowerReading.is);
    assert.deepEqual([saved, published], [[], []]);
  } finally {
    await app.stop();
  }
});
```

Test the allowed and the refused caller of every guard you add or change. These plugs have no transaction, so what is *together* is tested with the application's own storage: override one writer to throw and check that the other's row is absent.
