import type { Card } from "../src/card.ts";
import { composeMessage, messageLength } from "../src/message.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const card: Card = {
  kind: "command",
  name: "createRoleCommand",
  file: "app/commands.ts",
  line: 9,
  uri: "file:///repository/app/commands.ts#L9",
  description: "Creates a role.",
};

const note = "  Να ζητάει έγκριση\nαπό τον διαχειριστή;  ";

test("the message is the card as a link to its file and line, and the note exactly as written", () => {
  const message = composeMessage(card, note, true);

  assert.deepEqual(message, [
    { type: "resource_link", uri: "file:///repository/app/commands.ts#L9", name: "createRoleCommand" },
    { type: "text", text: note },
  ]);
  assert.equal(messageLength(message), note.length);
});

test("a note without a card is the text alone", () => {
  assert.deepEqual(composeMessage(undefined, note, true), [{ type: "text", text: note }]);
});

test("a host that takes no links is told the card by its name and its place, in text", () => {
  const message = composeMessage(card, note, false);

  assert.deepEqual(message, [
    { type: "text", text: "Card: createRoleCommand (file:///repository/app/commands.ts#L9)" },
    { type: "text", text: note },
  ]);
  assert.ok(message.every((block) => block.type === "text"));
  assert.deepEqual(composeMessage(undefined, note, false), [{ type: "text", text: note }]);
});
