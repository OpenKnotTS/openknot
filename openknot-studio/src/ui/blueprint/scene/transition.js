import { clamp, mix, mixV } from "../math.js";
import { visible } from "./look.js";

export const duration = 780;

export function progress(elapsed, reduced) {
  const t = reduced ? 1 : clamp(elapsed / duration, 0, 1);
  return t * t * (3 - 2 * t);
}

export function begin(now, target) {
  const faded = (look) => ({ ...look, opacity: 0, interactive: false });
  return { from: now ?? faded(target), to: target ?? faded(now) };
}

export function at({ from, to }, t) {
  if (t === 1 || from === to) {
    return to;
  }
  const form = mix(from.form, to.form, t);
  const blur = mix(from.blur, to.blur, t);
  const opacity = mix(from.opacity, to.opacity, t);
  return {
    ...to,
    p: mixV(from.p, to.p, t),
    form,
    blur,
    opacity,
    interactive: to.interactive && form >= 0.5 && opacity >= visible && blur === 0,
  };
}

/** A key that leaves keeps its record until its Look is transparent. */
export function retarget(records, targets, create) {
  for (const [key, { look, ...placement }] of targets) {
    const record = records.get(key) ?? create(key);
    Object.assign(record, placement, begin(record.now, look));
    record.now ??= at(record, 0);
    records.set(key, record);
  }
  for (const [key, record] of records) {
    if (!targets.has(key)) {
      record.slot = null;
      Object.assign(record, begin(record.now, null));
    }
  }
}

export function retire(records) {
  for (const [key, record] of records) {
    if (!record.slot && record.now.opacity === 0) {
      record.el.remove();
      records.delete(key);
    }
  }
}

/** How present a link or a frame is at `t` of the transition: from what it was to what it is to be, on the clock of the Looks. */
export const presenceAt = ({ from, to }, t) => mix(from, to, t);

/** Membership stays fixed throughout a transition. An interrupted turn starts with all the members still crossing. */
function composition(from, to) {
  if (from === to) {
    return to;
  }
  return {
    ...to,
    keys: [...new Set([...from.keys, ...to.keys])],
    inner: [...new Set([...(from.inner ?? []), ...(to.inner ?? [])])],
  };
}

export function retargetFrames(records, specs) {
  for (const [key, spec] of specs) {
    if (!records.has(key)) {
      records.set(key, { key, spec: { current: spec }, presence: { now: 0 } });
    }
  }
  for (const [key, { spec, presence }] of records) {
    const next = specs.get(key);
    spec.from = spec.current;
    spec.to = next ?? spec.to;
    spec.current = composition(spec.from, spec.to);
    presence.from = presence.now;
    presence.to = Number(!!next);
  }
}

/** When the frames are at their places those that left are gone and the others are made of what the layout makes of them. */
export function settleFrames(records) {
  for (const [key, { spec, presence }] of records) {
    if (presence.to) {
      spec.from = spec.current = spec.to;
    } else {
      records.delete(key);
    }
  }
}
