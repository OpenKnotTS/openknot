/**
 * A call that draws on a canvas of the page: the canvas that it draws on (the links of the layers that are blurred are drawn on
 * a canvas of their own, which is put on the canvas of the graph), the theme that the page had, the colours that it drew in (the
 * stops of a gradient), how wide the line is and whether it is dashed, and the text that it wrote.
 */
export type Draw = {
  call: "stroke" | "fillText";
  canvas: string;
  theme: string | undefined;
  segments: number;
  colours: string[];
  width: number;
  dashed: boolean;
  text?: string;
};

/**
 * What `recordDraws` keeps in `window.draws`: each different draw, once, and the draws of the last drawing, which starts when the
 * canvas of the graph is cleared.
 */
export type Recorded = { ever: Draw[]; last: Draw[] };

/**
 * Records, from when it runs, the strokes and the texts that the canvases of the page draw: what a canvas shows is not told by its
 * pixels, which a change of what is drawn moves. It runs in the page, as an init script or as a call, and so it uses nothing that
 * is outside of it.
 */
export function recordDraws() {
  const recorded: Recorded = ((window as unknown as { draws: Recorded }).draws = { ever: [], last: [] });
  const seen = new Set<string>();
  const proto = CanvasRenderingContext2D.prototype;
  const segments = new WeakMap<CanvasRenderingContext2D, number>();
  const begin = proto.beginPath;
  proto.beginPath = function () {
    segments.set(this, 0);
    begin.call(this);
  };
  const line = proto.lineTo;
  proto.lineTo = function (x, y) {
    segments.set(this, (segments.get(this) ?? 0) + 1);
    line.call(this, x, y);
  };
  const stops = new WeakMap<CanvasGradient, string[]>();
  const addStop = CanvasGradient.prototype.addColorStop;
  CanvasGradient.prototype.addColorStop = function (this: CanvasGradient, offset, colour) {
    stops.set(this, [...(stops.get(this) ?? []), colour]);
    return addStop.call(this, offset, colour);
  };
  const record = (context: CanvasRenderingContext2D, call: Draw["call"], style: unknown, text?: string) => {
    const gradient = style instanceof CanvasGradient;
    const draw: Draw = {
      call,
      canvas: context.canvas.id,
      theme: document.documentElement.dataset.theme,
      segments: call === "stroke" ? (segments.get(context) ?? 0) : 0,
      colours: gradient ? [...(stops.get(style) ?? [])] : [String(style)],
      width: context.lineWidth,
      dashed: context.getLineDash().length > 0,
      ...(text === undefined ? {} : { text }),
    };
    recorded.last.push(draw);
    const key = JSON.stringify(draw);
    if (!seen.has(key)) {
      seen.add(key);
      recorded.ever.push(draw);
    }
  };
  const clearRect = proto.clearRect;
  proto.clearRect = function (this: CanvasRenderingContext2D, ...rect: Parameters<typeof clearRect>) {
    if (this.canvas.id === "canvas") {
      recorded.last.length = 0;
    }
    return clearRect.apply(this, rect);
  };
  const stroke = proto.stroke as (this: CanvasRenderingContext2D, ...args: unknown[]) => void;
  proto.stroke = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
    record(this, "stroke", this.strokeStyle);
    return stroke.apply(this, args);
  } as typeof proto.stroke;
  const fillText = proto.fillText as (this: CanvasRenderingContext2D, ...args: unknown[]) => void;
  proto.fillText = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
    record(this, "fillText", this.fillStyle, String(args[0]));
    return fillText.apply(this, args);
  } as typeof proto.fillText;
}
