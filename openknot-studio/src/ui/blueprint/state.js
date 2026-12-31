import { categories } from "../categories.ts";
import { defaultAspect } from "../layout-grid.ts";

// The state of the one Blueprint that is mounted; the modules share it.
export const S = {
  host: null,
  N: {},
  infrastructure: {},
  plugByPort: {},
  bindingByUnit: {},
  publications: {},
  rootLayout: { edges: [], labels: [], columns: [], members: {} },
  // Where the knots and the labels of the overview lie in a view of the aspect that this one has.
  overview: { nodes: [], labels: [] },
  graphLayouts: {},
  // What the picker of each category lists, which is nothing before the graph is read.
  pickers: Object.fromEntries(categories.map((category) => [category, []])),
  lensRoots: {},
  // The share that the view is wider than high, as the knots are laid out for it, and the page of each block of knots that is
  // in pages that is shown, by what names the block.
  layoutAspect: defaultAspect,
  pages: new Map(),
  // The camera as the user moves it, relative to what fits: as near as `zoom` of the fitted distance (1 = Fit), and moved by
  // `offset` in the world from where the fit looks.
  view: { zoom: 1, offset: { x: 0, y: 0, z: 0 } },
  /**
   * The frame in pages that the camera is on alone, which a click on it chose: its block, the view and the open knot that it was
   * focused in, and the camera (`view`) that it had relative to what fits, which Back returns to. Nothing when none is.
   */
  focusedFrame: null,
  groupsSignature: "",
  // Where the knots lie below the knots that are open, as the scene has them: the knots below an open knot lie as the aspect of
  // the view says, which `groupsSignature` does not hold.
  openSignature: "",
  uowByPath: {},
  violations: [],
  target: { kind: "", name: "", summary: "" },
  graphMode: "architecture",
  // Whether the operations are shown by the models that they work on: the choice of the user, which holds when they are shown again.
  groupByModel: false,
  // The Application state survives a picker visit to another view; step views instead describe the navigation path.
  savedArchitecture: null,
  W: 0,
  /** How far down the stage the HUD reaches, with the gap that the knots keep from it: the top of where they are framed. */
  viewTop: 0,
  H: 0,
  DPR: 1,
  focal: 1,
  current: { id: null, key: null },
  /** The keys of the knots that the scene has in front, as it was last laid out (see scene/layout.js). */
  facing: new Set(),
  history: [],
  /**
   * The press that holds the view (see controls.js): whether it is on no knot and no pager (`free`), whether it turns the camera
   * (`orbit`), whether it has moved, and where its pointers were last (`grip`). Nothing when none is down.
   */
  drag: null,
  sprites: new Map(),
  detailsRect: null,
  sourceVisible: false,
  // The identity of the knot whose code a link showed, while the user has not asked for the code themselves.
  sourceFor: null,
  sourceRenderKey: null,
  // The panel of the plan is open, in whatever view is shown.
  planOpen: false,
  // What the plan says of the knots of the graph that is drawn, by their ids: the status of each, and the reason. Nothing without one.
  plan: null,
  // How a plan is looked at, `focused` or `normal`: the choice of the user, which is kept for every plan that comes after, and for a
  // target that is drawn again.
  planView: "focused",
  // The flow that is narrated, over the plan: its title, its steps and the knots of them, the step that it is `at` (-1 until it starts), and where the user
  // was when it began (`back`, with the `history` there, and the `opener`, which had the focus). See narration.js.
  narration: null,
  // The view that was shown before the Focused view was, which it gives back when it ends.
  focusReturn: null,
};
