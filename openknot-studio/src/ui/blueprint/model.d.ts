/**
 * The table of the sections of a knot, which says where the knots that a section leads to lie around an open knot, whether the
 * link to them is a flow, and whether they are only referred to: the part of the model of the page that the data is checked by.
 */
export const sectionSides: Record<
  string,
  {
    side: "top" | "left" | "right" | "bottom" | "bottomLeft" | "bottomRight";
    flow?: "in" | "out";
    reference: boolean;
    style?: "errors";
  }
>;

/** The sections in the order of the table, which is the order that those of one side are stacked in. */
export const sectionOrder: string[];
