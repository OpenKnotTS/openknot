import { decodeReplicationMessage, encodeReplicationMessage } from "../src/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

const validChange = { entity: "role", id: "r1", order: 1, type: "set" } as const;
const changeMessage = {
  type: "changes",
  origin: "external",
  keyspace: "test:role:v1",
  changes: [validChange],
} as const;
const malformedMessages = [
  ...[
    null,
    [],
    "role",
    1,
    false,
    {},
    { ...validChange, entity: undefined },
    { ...validChange, entity: 1 },
    { ...validChange, id: undefined },
    { ...validChange, id: null },
    { ...validChange, id: {} },
    { ...validChange, id: [] },
    { ...validChange, id: true },
    { ...validChange, order: undefined },
    { ...validChange, order: null },
    { ...validChange, order: {} },
    { ...validChange, order: [] },
    { ...validChange, order: true },
    { ...validChange, type: undefined },
    { ...validChange, type: "update" },
  ].map((change) => JSON.stringify({ ...changeMessage, changes: [validChange, change] })),
  ...["changes", "clear", "ready"].flatMap((type) =>
    [
      { ...changeMessage, type, origin: undefined },
      { ...changeMessage, type, origin: {} },
      { ...changeMessage, type, keyspace: undefined },
      { ...changeMessage, type, keyspace: 1 },
    ].map((message) => JSON.stringify(message)),
  ),
  JSON.stringify({ ...changeMessage, type: "unknown" }),
  JSON.stringify({ ...changeMessage, changes: {} }),
  JSON.stringify({ ...changeMessage, changes: null }),
  JSON.stringify({ ...changeMessage, changes: undefined }),
  '{"type":"changes","origin":"external","keyspace":"test:role:v1","changes":[null]}',
  '{"type":"changes","origin":"external","keyspace":"test:role:v1","changes":[{"entity":"role","id":1e400,"order":1,"type":"set"}]}',
  '{"type":"changes","origin":"external","keyspace":"test:role:v1","changes":[{"entity":"role","id":"r1","order":1e400,"type":"set"}]}',
  '{"type":"changes","origin":"external","keyspace":"test:role:v1","changes":[{"entity":"role","id":{"$bigint":"invalid"},"order":1,"type":"set"}]}',
  "null",
  "[]",
  "1",
  JSON.stringify({ type: "stale", origin: "a", keyspace: "role" }),
  JSON.stringify({ type: "stale", origin: "a", keyspace: "role", ids: ["r1", null] }),
  "not json",
];
const validMessages = [
  changeMessage,
  {
    ...changeMessage,
    changes: [
      { entity: "role", id: 2, order: 2, type: "delete" },
      { entity: "role", id: 3n, order: 3n, type: "set" },
      { entity: "role", id: "r4", order: "revision", type: "delete" },
    ],
  },
  { ...changeMessage, changes: [] },
  { type: "clear", origin: "external", keyspace: "test:role:v1" },
  { type: "ready", origin: "external", keyspace: "test:role:v1" },
  { type: "stale", origin: "external", keyspace: "role", ids: ["r1", 2, 3n] },
] as const;

test("decoding drops malformed change entries and envelopes", () => {
  for (const payload of malformedMessages) {
    assert.equal(decodeReplicationMessage(payload), undefined, payload);
  }
  for (const message of validMessages) {
    assert.deepEqual(decodeReplicationMessage(encodeReplicationMessage(message)), message);
  }
});
