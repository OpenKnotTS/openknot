import { texts } from "../../../texts/index.ts";
import { rowPitch } from "../../knot-size.ts";
import { roleExposure } from "../edges.js";
import { blocksOf, overviewBlocks } from "../kind-blocks.js";
import { behaviorView, implementationFocus, pairedExposure, sideBindings } from "../lenses.js";
import { knotType, isUow, pathKeys, pathUnits } from "../model.js";
import { S } from "../state.js";
import { lifted } from "./rule.js";

export function applicationView(focus) {
  const overview = overviewBlocks();
  const expanded = pathKeys(focus?.key);
  const implementation = implementationFocus(focus);
  const bindings = sideBindings(focus);
  const pair = pairedExposure(focus);
  if (pair) {
    expanded.add(pair.key);
  }
  const hideScope =
    !!focus &&
    (behaviorView(focus) ||
      implementation ||
      [knotType.topic, knotType.broadcast, knotType.app].includes(S.N[focus.id].type));
  const roots = S.rootLayout.nodes.map(({ id, p }) => [id, p]);
  const scopes =
    focus && !hideScope && !isUow(focus.root)
      ? pathUnits(focus).filter((unit) => roots.some(([id]) => id === unit))
      : [];
  const subject = implementation
    ? [focus.root, ...bindings.flatMap(({ unitKey, portKey }) => [unitKey, portKey])]
    : scopes;
  const shown = !focus
    ? roots.map(([id]) => id).filter((id) => !S.infrastructure[id])
    : implementation
      ? [...subject, ...(pair?.children ?? [])]
      : [focus.key, ...focus.children, ...subject];
  // The knots below the open knot are the blocks, whose lines to it are one line from each frame (see layout.js). The knots of an
  // implementation are laid out by what binds them, and are in no block.
  const underOpen = !!focus && !implementation;
  const blocks = underOpen ? blocksOf(focus.children, focus.key) : implementation ? [] : overview;
  const framedColumns = new Set(overview.map(({ column }) => column));
  const labels = S.rootLayout.labels.flatMap(({ text, count, column, p }) => {
    const bay = column === undefined;
    return bay || (!focus && Number(count) > 1 && !framedColumns.has(column) && S.rootLayout.labels.length > 1)
      ? [{ id: "architecture:" + text, text, count, slot: { ...lifted(p), level: bay ? 1 : 0 } }]
      : [];
  });
  const overrides = new Map();
  if (implementation && pair) {
    overrides.set(pair.key, { key: pair.key, x: 2.4, y: 0, lift: 0 });
    overrides.set(focus.root, { key: pair.key, x: -7.1, y: -1.55, lift: 0 });
    for (const { unitKey } of bindings) {
      overrides.set(unitKey, { key: pair.key, x: -7.1, y: -5.4, lift: 0 });
    }
  } else if (implementation) {
    bindings.forEach(({ unitKey, portKey }, i) => {
      const x = (i - (bindings.length - 1) / 2) * 6.65;
      overrides.set(unitKey, { key: focus.root, x, y: -3.35, lift: 0 });
      overrides.set(portKey, { key: focus.root, x, y: -6.8, lift: 0 });
    });
  } else if (scopes.length) {
    const top = roleExposure(focus) ? 0.45 : focus.children.length > 3 ? 3.55 : 2.05;
    scopes.forEach((scope, index) =>
      overrides.set(scope, {
        key: focus.key,
        x: 7.15,
        y: top - index * rowPitch,
        lift: -3.1,
      }),
    );
  }
  const implementationEdges = new Set(bindings.map(({ unitKey, portKey }) => unitKey + ">" + portKey));
  // A Unit of Work that is open has its inputs below it, and its lines to them are those of what is below any knot.
  const extraEdges = [
    ...scopes.map((b) => ({ a: focus.key, b, kind: "scope" })),
    ...S.rootLayout.edges.flatMap(([input, unit]) =>
      unit === focus?.key ? [{ a: unit, b: input, kind: "tree" }] : [],
    ),
  ];
  const keepEdge = (edge, key, facing) => {
    if (edge.lens) {
      return false;
    }
    if (edge.kind === "implementation") {
      return implementationEdges.has(key);
    }
    if (edge.kind === "scope") {
      return edge.b !== focus?.key;
    }
    if (edge.kind === "plug-reference") {
      return !implementation && (!focus || facing.has(edge.b));
    }
    return true;
  };
  const frames = [];
  if (implementation) {
    const inner = bindings.map(({ unitKey, portKey }) => ({
      key: unitKey + "|binding",
      style: "binding",
      label: texts.engine.portBinding,
      keys: pair ? [unitKey] : [unitKey, portKey],
    }));
    frames.push(...inner, {
      key: focus.root + "|plug",
      style: "plug",
      label: implementation.title + texts.engine.implementationFrame,
      keys: [focus.root, ...inner.flatMap(({ keys }) => keys)],
      inner: inner.map(({ key }) => key),
    });
  }
  return {
    focus: focus?.key,
    roots,
    shown,
    blocks,
    overview,
    expanded,
    labels,
    overrides,
    subject,
    frames,
    extraEdges,
    keepEdge,
    eligible: (o) => !hideScope || !isUow(o.root) || o.root === focus.root,
  };
}
