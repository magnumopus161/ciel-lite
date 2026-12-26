// Where on the character a click landed; pure so `node --test` can run it.

export type Rect = { x: number; y: number; width: number; height: number };

/** The share of the character's height taken as its head. */
const HEAD = 0.4;

export function touchZone(bounds: Rect, x: number, y: number): "head" | "body" | null {
  const inside =
    x >= bounds.x && x <= bounds.x + bounds.width && y >= bounds.y && y <= bounds.y + bounds.height;
  if (!inside) return null;
  return y < bounds.y + bounds.height * HEAD ? "head" : "body";
}
