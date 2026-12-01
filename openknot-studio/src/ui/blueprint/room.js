// The room is the box of lines that the cards are in. It has no size of its own: it is what the cards that are drawn take,
// with a margin, so that no card is outside of it, however the view is laid out.

// What the room has beyond the cards, in the units of the scene: at each side, above and below, in front of the cards
// that are nearest to the viewer, and behind the cards that are farthest.
export const ROOM_MARGIN = { side: 1.5, vertical: 1.2, front: 6, back: 24 };

/**
 * The room of boxes, each with the centre `p` of a card (or of a label), and half of its width `w` and of its height `h`;
 * nothing when there are none.
 */
export function roomOf(boxes) {
  if (!boxes.length) {
    return null;
  }
  return {
    x0: Math.min(...boxes.map(({ p, w }) => p.x - w)) - ROOM_MARGIN.side,
    x1: Math.max(...boxes.map(({ p, w }) => p.x + w)) + ROOM_MARGIN.side,
    y0: Math.min(...boxes.map(({ p, h }) => p.y - h)) - ROOM_MARGIN.vertical,
    y1: Math.max(...boxes.map(({ p, h }) => p.y + h)) + ROOM_MARGIN.vertical,
    z0: Math.min(...boxes.map(({ p }) => p.z)) - ROOM_MARGIN.back,
    z1: Math.max(...boxes.map(({ p }) => p.z)) + ROOM_MARGIN.front,
  };
}
