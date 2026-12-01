import { ROOM_MARGIN, roomOf } from "../src/ui/blueprint/room.js";
import assert from "node:assert/strict";
import { test } from "node:test";

const box = (x: number, y: number, z: number, w = 2.6, h = 1.1) => ({ p: { x, y, z }, w, h });

test("the room is what its cards take, with a margin, wherever they are", () => {
  assert.equal(roomOf([]), null);

  // Cards in the bays beyond the old fixed width, and a layer far behind the flow.
  const boxes = [box(-16.85, 2.65, -9), box(16.85, -8, 1.5), box(0, 20, -52, 2.85, 1.7)];
  const room = roomOf(boxes)!;

  for (const { p, w, h } of boxes) {
    assert.ok(room.x0 <= p.x - w && p.x + w <= room.x1);
    assert.ok(room.y0 <= p.y - h && p.y + h <= room.y1);
    assert.ok(room.z0 <= p.z && p.z <= room.z1);
  }
  assert.equal(room.x0, -16.85 - 2.6 - ROOM_MARGIN.side);
  assert.equal(room.y1, 20 + 1.7 + ROOM_MARGIN.vertical);
  assert.equal(room.z0, -52 - ROOM_MARGIN.back);
  assert.equal(room.z1, 1.5 + ROOM_MARGIN.front);
});
