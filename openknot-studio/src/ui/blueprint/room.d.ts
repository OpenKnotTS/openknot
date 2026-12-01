/** What the room has beyond the cards: at each side, above and below, in front of them, and behind them. */
export const ROOM_MARGIN: { side: number; vertical: number; front: number; back: number };

/** A card or a label of the scene: its centre, and half of its width and of its height. */
export type RoomBox = { p: { x: number; y: number; z: number }; w: number; h: number };

/** The box that holds the cards, with a margin; nothing when there are none. */
export function roomOf(
  boxes: RoomBox[],
): { x0: number; x1: number; y0: number; y1: number; z0: number; z1: number } | null;
