// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { frameLook, frameNow, frameRect } from "../src/ui/blueprint/scene/frame-rect.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { emphasisOf, look } from "../src/ui/blueprint/scene/look.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import { layersOf } from "../src/ui/blueprint/scene/rule.js";
// @ts-expect-error The Blueprint scene uses JavaScript modules.
import * as transition from "../src/ui/blueprint/scene/transition.js";
import assert from "node:assert/strict";
import { test } from "node:test";

const { at, presenceAt, progress, retarget, retargetFrames, retire, settleFrames } = transition;

type Slot = { x: number; y: number; lift: number; level: number };
type Spec = { key: string; keys: string[]; pages: number; page: number; inner?: string[] };
type State = { p: { x: number; y: number; z: number }; opacity: number; blur: number; form: number; status: string };
type RecordState = { key: string; id: string; el: { remove: () => void }; now: State };
type Block = {
  key: string;
  spec: { from: Spec; to: Spec };
  presence: { from?: number; to?: number; now: number };
};

const front = { x: 0, y: 0, z: 0, d: 16.5 };
const origin = { x: 0, y: 0, lift: 0, level: 0 };
const behind = { ...origin, level: 1 };
const spec = (key: string, page: number, pages: number, keys: string[], inner?: string[]): Spec => ({
  key,
  page,
  pages,
  keys,
  ...(inner ? { inner } : {}),
});

function scene() {
  const records = new Map<string, RecordState>();
  const blocks = new Map<string, Block>();
  const removed: string[] = [];
  const statuses = new Map([["shared", "modify"]]);
  const review = { visibility: "all", planning: true, enabled: { modify: true, ok: true } };
  const set = (appearances: [string, string, Slot][], frames: Spec[] = []) => {
    const layers = layersOf([1, 1, 0, 0]);
    const targets = new Map(
      appearances.map(([key, id, slot]) => {
        const status = statuses.get(id) ?? null;
        return [key, { id, slot, look: look(slot, layers, front, emphasisOf(status, review), status) }];
      }),
    );
    retarget(records, targets, (key: string) => ({ key, el: { remove: () => removed.push(key) } }));
    retargetFrames(blocks, new Map(frames.map((frame) => [frame.key, frame])));
  };
  /** The scene at `t` of the transition, as it is drawn: the knots and the presence of the frames are on the same clock. */
  const sample = (t: number) => {
    for (const record of records.values()) {
      record.now = at(record, t);
    }
    for (const { presence } of blocks.values()) {
      presence.now = presenceAt(presence, t);
    }
    retire(records);
  };
  /** The transition has ended and what was drawn at its end is settled. */
  const rest = () => {
    sample(1);
    settleFrames(blocks);
  };
  const frame = (key: string) => {
    const block = blocks.get(key);
    if (!block) {
      return undefined;
    }
    const { members, now } = frameNow(block, records) as { members: RecordState[]; now: State };
    return {
      keys: members.map((member) => member.key),
      opacity: now.opacity,
      bounds: frameRect(
        members.map(({ now: { p } }) => ({ x: p.x, y: p.y, w: 1, h: 1, scale: 1 })),
        { pad: 1, header: 1 },
      ),
      from: block.spec.from,
      to: block.spec.to,
    };
  };
  return { records, blocks, removed, set, sample, rest, frame };
}

test("two appearances of one id keep their independent records and read the same review status", () => {
  const { records, removed, set, sample, rest } = scene();
  const frontRecord = ["root/shared", "shared", origin] satisfies [string, string, Slot];
  const backRecord = ["other/shared", "shared", { ...origin, x: 4, level: 1 }] satisfies [string, string, Slot];
  set([frontRecord, backRecord]);
  rest();
  const a = records.get(frontRecord[0])!,
    b = records.get(backRecord[0])!;
  assert.equal(records.size, 2);
  assert.equal(a.id, b.id);
  assert.notEqual(a.el, b.el);
  assert.equal(a.now.status, "modify");
  assert.equal(b.now.status, a.now.status);
  assert.notDeepEqual(a.now.p, b.now.p);
  assert.deepEqual([a.now.form, b.now.form], [1, 0]);
  set([frontRecord]);
  sample(0.5);
  assert.equal(records.get(backRecord[0]), b);
  assert.deepEqual(removed, []);
  sample(0.999);
  assert.equal(records.get(backRecord[0]), b, "a faint appearance still owns its DOM");
  sample(1);
  assert.equal(records.get(frontRecord[0]), a);
  assert.deepEqual(removed, [backRecord[0]]);
});

test("a page turn keeps the frame in its place and as present as it is while the knots of both pages cross", () => {
  const { set, sample, rest, frame, blocks } = scene();
  const before = spec("port", 0, 2, ["port/a"]);
  const after = spec("port", 1, 2, ["port/b"]);
  set([["port/a", "a", origin]], [before]);
  rest();
  const original = frame("port")!;
  assert.equal(original.opacity, 1);
  set([["port/b", "b", origin]], [after]);
  assert.deepEqual(blocks.get("port")!.presence, { now: 1, from: 1, to: 1 });
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    sample(t);
    const shown = frame("port")!;
    assert.deepEqual(shown.bounds, original.bounds);
    assert.equal(shown.opacity, Math.max(t, 1 - t));
    assert.deepEqual(shown.keys, t < 1 ? ["port/a", "port/b"] : ["port/b"]);
    assert.equal(shown.to.page, 1, "the pager reads the page that the layout has");
  }
  settleFrames(blocks);
  assert.deepEqual(frame("port")!.from, after);
  assert.deepEqual(frame("port")!.keys, ["port/b"]);
});

test("an interrupted turn starts from the displayed knot Looks and the presence that the frame has", () => {
  const { records, set, sample, frame } = scene();
  const first = spec("port", 0, 3, ["port/a"]);
  const second = spec("port", 1, 3, ["port/b"]);
  const third = spec("port", 2, 3, ["port/c"]);
  set([["port/a", "a", origin]], [first]);
  sample(1);
  set([["port/b", "b", origin]], [second]);
  sample(0.4);
  const shown = frame("port")!;
  const before = new Map([...records].map(([key, record]) => [key, record.now]));
  set([["port/c", "c", origin]], [third]);
  sample(0);
  for (const [key, state] of before) {
    const { p, opacity, blur, form } = records.get(key)!.now;
    assert.deepEqual(
      { p, opacity, blur, form },
      { p: state.p, opacity: state.opacity, blur: state.blur, form: state.form },
    );
  }
  const interrupted = frame("port")!;
  assert.equal(interrupted.opacity, shown.opacity, "the frame is as present as it was shown");
  assert.deepEqual(interrupted.bounds, shown.bounds);
  assert.deepEqual(interrupted.keys, [...shown.keys, "port/c"]);
  sample(1);
  assert.deepEqual(frame("port")!.keys, ["port/c"]);
});

test("a frame that the layout drops fades out of its presence in its place, with the knots that it had, and is then gone", () => {
  const { records, blocks, set, sample, rest, frame } = scene();
  const old = spec("port", 0, 1, ["port/a"]);
  set([["port/a", "a", origin]], [old]);
  rest();
  const before = frame("port")!;
  set([["port/a", "a", origin]]);
  let last = 1;
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    sample(t);
    const shown = frame("port")!;
    assert.equal(records.get("port/a")!.now.opacity, 1, "the knot stays: only the frame goes");
    assert.deepEqual(shown.bounds, before.bounds);
    assert.deepEqual(shown.keys, ["port/a"]);
    assert.deepEqual(shown.to, old, "it goes as it was");
    assert.equal(shown.opacity, 1 - t);
    assert.ok(shown.opacity <= last);
    last = shown.opacity;
  }
  assert.equal(last, 0);
  settleFrames(blocks);
  assert.equal(blocks.size, 0);
});

test("a frame whose knots go behind it fades with them and with its presence, with no cut", () => {
  const { set, sample, rest, frame, blocks } = scene();
  const old = spec("port", 0, 1, ["port/a"]);
  set([["port/a", "a", origin]], [old]);
  rest();
  const before = frame("port")!;
  set([["port/a", "a", behind]]);
  sample(0);
  assert.deepEqual(frame("port")!.bounds, before.bounds);
  assert.equal(frame("port")!.opacity, before.opacity);
  const opacities = Array.from({ length: 21 }, (_, i) => {
    sample(i / 20);
    return frame("port")!.opacity;
  });
  assert.ok(opacities[7]! > 0 && opacities[7]! < before.opacity);
  assert.ok(opacities.every((opacity, i) => i === 0 || opacity <= opacities[i - 1]!));
  assert.equal(opacities.at(-1), 0);
  settleFrames(blocks);
  assert.equal(frame("port"), undefined);
});

test("a frame that the layout brings comes in from nothing on the clock, over the knots that are there", () => {
  const { set, sample, rest, frame, blocks } = scene();
  set([["port/a", "a", origin]]);
  rest();
  assert.equal(frame("port"), undefined);
  set([["port/a", "a", origin]], [spec("port", 0, 1, ["port/a"])]);
  for (let i = 0; i <= 20; i++) {
    const t = i / 20;
    sample(t);
    assert.equal(frame("port")!.opacity, t);
  }
  settleFrames(blocks);
  assert.deepEqual(frame("port")!.from, frame("port")!.to);
});

test("a frame that comes back while it leaves goes on from the presence that it has shown", () => {
  const { set, sample, rest, frame } = scene();
  const kept = spec("port", 0, 1, ["port/a"]);
  set([["port/a", "a", origin]], [kept]);
  rest();
  set([["port/a", "a", origin]]);
  sample(0.3);
  const shown = frame("port")!.opacity;
  assert.ok(shown > 0 && shown < 1);
  set([["port/a", "a", origin]], [kept]);
  sample(0);
  assert.equal(frame("port")!.opacity, shown);
  sample(1);
  assert.equal(frame("port")!.opacity, 1);
});

test("with reduced motion the frame that comes is all there at once and the frame that leaves is gone", () => {
  const { set, sample, frame, blocks } = scene();
  set([["port/a", "a", origin]], [spec("port", 0, 1, ["port/a"])]);
  sample(progress(0, true));
  assert.equal(frame("port")!.opacity, 1);
  settleFrames(blocks);
  set([["port/a", "a", origin]]);
  sample(progress(0, true));
  assert.equal(frame("port")!.opacity, 0);
  settleFrames(blocks);
  assert.equal(frame("port"), undefined);
});

test("a frame inside a frame that leaves it is still in the outer frame while it fades", () => {
  const { blocks, set, sample, rest } = scene();
  const inner = spec("inner", 0, 1, ["y"]);
  set(
    [
      ["x", "x", origin],
      ["y", "y", { ...origin, x: 3 }],
    ],
    [inner, spec("outer", 0, 1, ["x", "y"], ["inner"])],
  );
  rest();
  set(
    [
      ["x", "x", origin],
      ["y", "y", { ...origin, x: 3 }],
    ],
    [spec("outer", 0, 1, ["x", "y"], [])],
  );
  sample(0.5);
  assert.deepEqual(blocks.get("outer")!.spec.from.inner, ["inner"]);
  assert.equal(blocks.get("inner")!.presence.to, 0);
  assert.equal(blocks.get("inner")!.presence.now, 0.5);
  settleFrames(blocks);
  assert.deepEqual([...blocks.keys()], ["outer"]);
  assert.deepEqual(blocks.get("outer")!.spec.from.inner, []);
});

test("a transparent member has no effect on a frame's blur", () => {
  const back = { opacity: 0.6, form: 1, blur: 2 };
  assert.deepEqual(frameLook([{ opacity: 0, form: 1, blur: 0 }, back]), { opacity: 0.6, blur: 2, form: 1 });
});
