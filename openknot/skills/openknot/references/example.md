# One business, decoupled, written down and placed

> (1) A house has a meter with a day dial and a night dial, each with a price per unit. (2) Houses with panels also have a dial for what they give back; those units are paid back at a price of their own. (3) The reader takes the numbers; a number is never lower than the one before on the same dial. (4) The house is told when a number was taken for it. (5) A house owes the units since the last number, at the price. (6) Only the office sets the prices.

## Decoupling

Set the present cases below before drawing either cut. Choose one nearby change for each boundary. The set of dials may gain a heat pump dial, a reading may be taken on one dial alone, and the office may ask to be told when one dial passes an amount.

One cut puts named dial fields on the Meter and records the numbers as one meter Reading. The other gives each Dial its price and each Reading its dial and time. Both keep the notice and permissions separate.

| Present case | Meter fields | Individual dials |
| --- | --- | --- |
| (1, 2, 5) Ask what two houses owe after day and night readings. Credit give-back units only for the house with panels. | Use a term for each field and a conditional term for give-back. | Sum the units since the previous reading at each dial's price. The give-back price is below zero. |
| (3) A reader submits a lower number for a dial. Refuse it. | Compare the field with its previous value in the meter Reading. | Compare with the previous Reading of that dial. |
| (3, 4) A reader submits a valid number. Accept it and tell the house. | Update the corresponding meter number and issue its notice. | Take one Reading and make a Notification about it. |
| (6) The office sets a price. Refuse the same action by someone outside the office. | Check the caller's Role before setting the meter field. | Apply the same permission before setting the Dial price. |

| Nearby change | Meter fields | Individual dials |
| --- | --- | --- |
| One more dial for a heat pump | Add fields to Meter and Reading, extend reading validation and add a term to the sum. | Add a Dial. Taking a Reading and calculating what is owed work as before. |
| Take a second number on one dial alone | Reopen Reading to accept a partial set or copy the other numbers and distinguish copies from new readings. | Take another Reading of that Dial. The other Dials and their Readings stay as they are. |
| Tell the office when one dial passes an amount | Add a notification rule that checks the relevant meter field. Taking a reading still works as before. | Add a notification rule for that Dial. Taking a Reading still works as before. |

Choose individual dials. Day, night and give-back share the per-unit calculation in (2, 5) and the comparison with the previous number on the same dial in (3). Taking a Reading needs access to the previous Reading. Validating the submitted number alone would accept a lower number in the second present case. Notification refers to the Reading because (4) requires the house to be told when its number is taken.

The price used for units already recorded remains pending under (5). This determines whether the calculation uses a price fixed at the reading or the price looked up when asked.

## The sheet

| | Statement | Kind |
| --- | --- | --- |
| 3a | The reader takes a number. *Implied:* nobody else. | action, permission |
| 3b | A number is never lower than the one before on its dial. | rule, all of a kind, at taking |
| 4 | The house is told. | consequence |
| 5 | The house owes. | calculation |
| 6 | The office sets a price. *Implied:* nobody else. | action, permission |

Each thing, one life: Dial `- | make (office) | | there`, `there | set price (office) | | there`; Reading `- | take (reader) | 3b | taken`; Notification `- | make (after a Reading) | | made`; Role `- | give (office) | | there`.

Pending, on their lines: 1 `? who makes a Dial -> the office; otherwise: its guard`. 5 `? does a price that changes count for units already used -> no, the one at the number; otherwise: the calculation looks at the price of the day`. 3a and 6 `? are the rights of a Role fixed -> yes; otherwise: an action that sets them`.

A number and its Notification: **later**. Until then the number is taken and the house does not know it. A missing notification does not make the number wrong. One area.

## Placement

| Line | Place |
| --- | --- |
| Dial, Reading, Notification, Role | four `model`s |
| 3b | the `mutation` `take`, with the last number through a `reader`; two at the same moment also a constraint in storage |
| 3a, 6 | an `expose` each, guards that read the Role of `ctx.actor` |
| 3a | `takeReadingOp`, `takeReadingCommand`, event `ReadingTaken` |
| 4 | `readingListener`, `notifyCommand`: saves the Notification and hands it to `houseChannel` |
| 5 | a `query` with a reader of the last two numbers of each Dial of the house |

One output is of one model, and one command saves what is together:

```ts
/** Takes a reading of a dial; it is never lower than the one before. */
const takeReadingOp = operation<Taking, ReadingState, ReadingEvent>()({
  requirements: { lastReading },
  run: async ({ dial, reading }, ctx) => {
    const taken = Reading.take(reading, await ctx.lastReading(dial.id));

    if (taken.isError) {
      return taken;
    }

    return success({
      output: created(taken.value),
      events: [{ type: "ReadingTaken", reading: taken.value, houseId: dial.houseId }],
    });
  },
});

const takeReadingCommand = command<ReadingState>()({
  requirements: { findDial, takeReadingOp, readingWriter, readingPublisher },
  run: async (reading, ctx) => {
    const dial = await ctx.findDial(reading.dialId);

    if (dial === undefined) {
      return failure(DialNotFound(reading.dialId));
    }

    const result = await ctx.takeReadingOp({ dial, reading });

    if (result.isError) {
      return result;
    }

    await persist(result.value.output, ctx.readingWriter);

    for (const event of result.value.events) {
      await ctx.readingPublisher.publish(event);
    }

    return success();
  },
});
```

What is told later is a thing that a command of its own makes, saves and hands to the channel:

```ts
/** A house is told once per reading: told again, it is the same notification. */
const notifyOp = operation<Telling, NotificationState>()({
  run: (telling) => {
    const made = Notification.make(telling);

    return made.isError ? made : success({ output: created(made.value) });
  },
});

const notifyCommand = command<ReadingEvent>()({
  requirements: { now, notifyOp, notificationWriter, houseChannel },
  run: async (event, ctx) => {
    const result = await ctx.notifyOp({ event, at: await ctx.now() });

    if (result.isError) {
      return result;
    }

    const saved = await persist(result.value.output, ctx.notificationWriter);
    await ctx.houseChannel.publish(saved);

    return success();
  },
});

const readingListener = listener<ReadingEvent>()({
  requirements: { notifyCommand },
  run: (event, ctx) => ctx.notifyCommand(event),
});
```

## Two edits

> "Heat pumps get a dial at a third price."

The first nearby change is now a current requirement. It adds an instance of Dial. The sheet, the operations and the sum work as before.

> "The reader may correct a wrong number."

The old statements and the new one together: the correction is a step of Reading, `taken -> corrected`. Sentence (3) now binds it against the number before *and* the one after it, and that coupling is forced by (3); `? may a correction go past the number after it -> no, it is refused; otherwise: a correction also changes the next one`.

```text
Cut          Replay (3) with a corrected number between two readings. Reading gains a step. The comparison in (3) needs both neighbours.
Sheet        Reading: taken | correct (reader) | 3b against both neighbours | corrected  ?
Add          behavior mutation   Reading.correct        <- the step
Add          behavior operation  correctReadingOp       <- the action, 3b
Add          flow     command    correctReadingCommand  <- the action
Add          flow     expose     correctReadingExposure <- started by a person
Guards       correctReadingExposure: none -> isReader; the others unchanged
Together     the corrected number
Later        nothing
Findings     none
Pending      the question above; is the house told of a correction -> no, the note names nobody told
```
