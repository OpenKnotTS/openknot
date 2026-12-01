import { texts } from "../../texts/index.ts";
import { defaultCategory } from "../categories.ts";
import { S } from "./state.js";

// What a card says that it is is what the adapter writes, from the same tokens.
export const cardType = {
  ...texts.blueprint.kinds,
  application: texts.studio.targetKind.app,
};

export function pathUow(id) {
  if (!id || isUow(id)) {
    return null;
  }
  return (
    S.uowByPath[id] ||
    [...S.history]
      .reverse()
      .map((h) => (isUow(h.id) ? h.id : S.uowByPath[h.id]))
      .find(Boolean) ||
    null
  );
}

export function directUnits(id) {
  return templateChildren(id).filter((c) => c !== pathUow(id));
}

export function layerName(id) {
  if (!id) {
    return texts.engine.layer.of(S.target.kind);
  }
  if (isUow(id)) {
    return texts.blueprint.columns.unitOfWork;
  }
  if (isInput(S.N[id])) {
    return texts.engine.layer.flow;
  }
  if (isHandler(S.N[id])) {
    return S.N[id].children.some((c) => S.N[c].type === cardType.operation)
      ? texts.engine.layer.behavior
      : texts.engine.layer.flowDetails;
  }
  return texts.engine.layer.unitDetails;
}

// What a view is called: the Application is the architecture itself, any other is the layer of the data.
export const graphTitle = (mode) =>
  mode === "architecture" ? texts.blueprint.categories.application.title : S.graphLayouts[mode]?.title;

// The category that a view is of, and the kind of it when only that kind is shown.
export const categoryOfMode = (mode) => (mode === "architecture" ? defaultCategory : S.graphLayouts[mode].category);
export const kindOfMode = (mode) => (mode === "architecture" ? null : (S.graphLayouts[mode].kind ?? null));

export const isHandler = (d) => d.type === cardType.command || d.type === cardType.query;

const isInput = (d) =>
  [cardType.expose, cardType.listener, cardType.scheduler, cardType.topic, cardType.broadcast].includes(d.type);

export const isUow = (id) => S.N[id]?.type === cardType["unit-of-work"];

export const typedError = (id) => S.N[id]?.type === cardType.error;

export const templateChildren = (id) => S.N[id].children;

export const graphKey = (mode, id) => "@" + mode + "/" + id;

export const hierarchy = new Map();

// The kind of node that a card of this type is.
export const kindOfType = (type) => Object.keys(texts.blueprint.kinds).find((kind) => cardType[kind] === type);
