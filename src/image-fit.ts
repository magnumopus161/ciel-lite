/** Whether an avatar file is a picture (PNG, JPEG or WebP) and not a model. */
export function isPicture(data: ArrayBuffer): boolean {
  const head = new Uint8Array(data, 0, Math.min(12, data.byteLength));
  const starts = (at: number, ...values: number[]) => values.every((value, i) => head[at + i] === value);
  return (
    starts(0, 0x89, 0x50, 0x4e, 0x47) ||
    starts(0, 0xff, 0xd8, 0xff) ||
    (starts(0, 0x52, 0x49, 0x46, 0x46) && starts(8, 0x57, 0x45, 0x42, 0x50))
  );
}

/** The largest size with the picture's proportions that fits inside the space. */
export function fit(imageWidth: number, imageHeight: number, maxWidth: number, maxHeight: number) {
  const scale = Math.min(maxWidth / imageWidth, maxHeight / imageHeight);
  return { width: imageWidth * scale, height: imageHeight * scale };
}

/** CSS transform-origin vertical anchor for zooming the character canvas. */
export function zoomOrigin(scalePercent: number, headFraction: number): string {
  if (scalePercent <= 100) return "bottom";
  const pct = Math.round(Math.min(0.85, Math.max(0.15, headFraction)) * 100);
  return `${pct}%`;
}
