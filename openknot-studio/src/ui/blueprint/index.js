import { full, mountControls } from "./controls.js";
import { labelLayer, nodeLayer } from "./dom.js";
import { build } from "./layout.js";
import { V } from "./math.js";
import { mountMenu } from "./menu.js";
import { architectureKey, select } from "./navigation.js";
import { renderNavigator } from "./navigator.js";
import { changeButton, clearReview, mountReview, showReview } from "./review.js";
import { applyScene, readColors, requestDraw } from "./scene.js";
import { mountSource, refitSourcePreview } from "./source.js";
// The Blueprint prototype's scene, navigation, cards, source preview and review overlay; the graph it draws is the one of
// the selected target (see blueprint-data.ts).
import { S } from "./state.js";

export function mountBlueprint(host) {
  S.host = host;
  mountSource();
  mountMenu();
  mountReview();
  mountControls();
  function load(data, keep) {
    ({
      N: S.N,
      infrastructure: S.infrastructure,
      plugByPort: S.plugByPort,
      bindingByUnit: S.bindingByUnit,
      publications: S.publications,
      rootLayout: S.rootLayout,
      graphLayouts: S.graphLayouts,
      references: S.references,
      uowByPath: S.uowByPath,
      navGroups: S.navGroups,
      target: S.target,
    } = data);
    S.current = { id: null, key: null, anchor: V() };
    S.history = [];
    S.graphMode = "architecture";
    S.savedArchitecture = null;
    document.body.classList.remove("alternate-graph");
    document.getElementById("graph-view").value = "architecture";
    nodeLayer.replaceChildren();
    labelLayer.replaceChildren();
    S.drawNodes = [];
    S.drawEdges = [];
    S.anim = null;
    clearReview();
    build();
    renderNavigator();
    applyScene(true);
    const key = keep && architectureKey(keep);
    if (key) {
      select(key);
    }
  }
  function diffFile(path) {
    if (!S.reviewMode || !S.reviewPlan) {
      return;
    }
    S.reviewPicked = path;
    S.reviewPreviewOverride = { key: S.current.key, visible: true };
    refitSourcePreview();
  }
  return {
    load,
    diff: diffFile,
    select: (id) => {
      const key = architectureKey(id);
      if (key) {
        select(key);
      }
    },
    selected: () => S.current.id,
    review: showReview,
    offerFullscreen: (offered) => {
      full.hidden = !offered;
    },
    offerChanges: (offered) => {
      changeButton.hidden = !offered;
    },
    reviewing: () => S.reviewMode,
    redraw: () => {
      readColors();
      requestDraw();
    },
  };
}
