import { build, groupViews } from "./build.js";
import { openLayoutOf } from "./groups.js";
import { currentAspect } from "./kind-blocks.js";
import { hierarchy } from "./model.js";
import { ancestorsOf, architectureKey, enterStep, liveStep, occurrenceIn, switchGraph } from "./navigation.js";
import { applyScene } from "./scene/index.js";
import { S } from "./state.js";

// The size of the view says how the knots lie in it, so a view that changes size may need the knots laid out again: the scene is
// built again then, and keeps the knot that is open when that knot is still there. The camera keeps its zoom, when it is
// `keepCamera`, relative to what fits.
export function regroup(keepCamera = false) {
  S.layoutAspect = currentAspect();
  const groups = groupViews();
  if (groups.signature === S.groupsSignature) {
    // The roots are where they were, but the knots below the open knot may lie in another way for the aspect: they are laid
    // out again, as opening the knot at this size lays them out, and the camera stays.
    if (openLayoutOf() === S.openSignature) {
      return false;
    }
    applyScene({ preserveCamera: keepCamera });
    return true;
  }
  return rebuild({ keepCamera, groups });
}

/** Restore the path through a resized view or a new projection of the same target. */
export function rebuild({ keepCamera = true, previous = S.N, groups, to, draw }) {
  build(groups);
  // Each knot of the way through the view is found again, by the knot that it is of, where the view has it now.
  const mode = S.graphMode;
  const again = (entry, view = entry.view) => {
    if (!entry.id) {
      return liveStep({ ...entry, view }) ? entry : null;
    }
    // A proposed knot may have moved to another ID when the proposal was edited.
    const identity = previous[entry.id]?.identity;
    const id = previous === S.N || S.N[entry.id]?.identity === identity ? entry.id : S.host.knotsOf(identity)[0];
    if (!id) {
      return null;
    }
    if (hierarchy.get(entry.key)?.id === id) {
      return entry;
    }
    const key = view === "architecture" ? architectureKey(id) : occurrenceIn(view, id)?.key;
    return key ? { ...entry, id, key } : null;
  };
  const retained = (steps) => steps.flatMap((entry) => again(entry) ?? []);
  // A projection may also replace a knot in the Application that the Focused view will return to.
  if (previous !== S.N) {
    const saved = mode === "architecture" && to ? S : S.savedArchitecture;
    if (saved) {
      saved.history = retained(saved.history);
      saved.current = again(saved.current, "architecture") ?? { id: null, key: null };
    }
  }
  if (to) {
    return switchGraph(to, null, { leaving: false, draw });
  }
  const path = retained(S.history);
  // A knot that the view has lost leaves the knot before it open.
  const current = again({ ...S.current, view: mode }) ?? path.pop() ?? { id: null, key: null, view: mode };
  // The knots that hold a knot of the way are on the way back from it.
  const known = new Set();
  const history = [];
  const steps = [...path, current];
  for (const [i, entry] of steps.entries()) {
    const open = hierarchy.get(entry.key);
    for (const above of open?.alternate && (!i || entry.view === steps[i - 1].view) ? ancestorsOf(open) : []) {
      if (!known.has(above.key)) {
        known.add(above.key);
        history.push(above);
      }
    }
    known.add(entry.key);
    history.push(entry);
  }
  const selected = history.pop();
  enterStep(
    selected,
    () => {
      S.history = history;
    },
    { preserveCamera: keepCamera },
  );
  return true;
}
