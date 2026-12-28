// Generic data-driven layered 2D portrait rig engine (CIEL2D01 format).
import type { Emotion } from "./emotion";
import type { Shape } from "./visemes";

const MAGIC = "CIEL2D01";
const HEADER_BYTES = 12;
const MAX_DIM = 4096;
const MAX_ASSET_BYTES = 64 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/png", "image/webp", "image/jpeg"]);

export type AssetRef = { offset: number; length: number; type: string };

export type EyeSpec = {
  x: number;
  y: number;
  rx: number;
  ry: number;
  tilt: number;
  rangeX: number;
  rangeY: number;
  irisOffsetX: number;
  irisOffsetY: number;
  iris: string;
  lidColor: string;
  lashColor: string;
  lashWidth: number;
};

export type MouthSpec = {
  x: number;
  y: number;
  tilt: number;
  width: number;
  height: number;
  closed?: string;
  closedX?: number;
  closedY?: number;
  lineColor: string;
  insideColor: string;
  tongueColor: string;
};

export type OverlaySpec = { asset: string; x: number; y: number };

export type RigManifest = {
  version: 1;
  name?: string;
  width: number;
  height: number;
  faceRect: [number, number, number, number];
  base: string;
  frontHair?: OverlaySpec;
  eyes: [EyeSpec, EyeSpec];
  mouth: MouthSpec;
  assets: Record<string, AssetRef>;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const clamp01 = (v: number) => clamp(v, 0, 1);
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key);

export function isRig(data: ArrayBuffer): boolean {
  if (data.byteLength < HEADER_BYTES) return false;
  return new TextDecoder().decode(new Uint8Array(data, 0, 8)) === MAGIC;
}

export function packRig(
  manifest: Omit<RigManifest, "assets">,
  assets: Record<string, { bytes: Uint8Array; type: string }>,
): ArrayBuffer {
  const refs: Record<string, AssetRef> = {};
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (const [key, asset] of Object.entries(assets)) {
    if (!ALLOWED_TYPES.has(asset.type)) {
      throw new Error(`Unsupported rig asset type: ${asset.type}`);
    }
    if (asset.bytes.byteLength === 0) {
      throw new Error(`Rig asset "${key}" is empty.`);
    }
    refs[key] = { offset, length: asset.bytes.byteLength, type: asset.type };
    chunks.push(asset.bytes);
    offset += asset.bytes.byteLength;
  }
  const fullManifest: RigManifest = { ...manifest, assets: refs };
  const manifestBytes = new TextEncoder().encode(JSON.stringify(fullManifest));
  const out = new Uint8Array(HEADER_BYTES + manifestBytes.byteLength + offset);
  out.set(new TextEncoder().encode(MAGIC), 0);
  new DataView(out.buffer).setUint32(8, manifestBytes.byteLength, false);
  out.set(manifestBytes, HEADER_BYTES);
  let cursor = HEADER_BYTES + manifestBytes.byteLength;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out.buffer;
}

function validateEye(raw: unknown, label: string): EyeSpec {
  if (!raw || typeof raw !== "object") throw new Error(`Invalid ${label} specification.`);
  const e = raw as Record<string, unknown>;
  const nums = ["x", "y", "rx", "ry", "tilt", "rangeX", "rangeY", "irisOffsetX", "irisOffsetY", "lashWidth"] as const;
  for (const k of nums) {
    if (!isFiniteNum(e[k])) throw new Error(`Invalid ${label}.${k} value.`);
  }
  if ((e.rx as number) <= 0 || (e.ry as number) <= 0) throw new Error(`Invalid ${label} eye radius.`);
  if ((e.rangeX as number) < 0 || (e.rangeY as number) < 0) throw new Error(`Invalid ${label} gaze range.`);
  if ((e.lashWidth as number) <= 0) throw new Error(`Invalid ${label}.lashWidth value.`);
  for (const k of ["iris", "lidColor", "lashColor"] as const) {
    if (!isNonEmptyStr(e[k])) throw new Error(`Missing ${label}.${k}.`);
  }
  return e as unknown as EyeSpec;
}

function validateMouth(raw: unknown): MouthSpec {
  if (!raw || typeof raw !== "object") throw new Error("Invalid mouth specification.");
  const m = raw as Record<string, unknown>;
  for (const k of ["x", "y", "tilt", "width", "height"] as const) {
    if (!isFiniteNum(m[k])) throw new Error(`Invalid mouth.${k} value.`);
  }
  if ((m.width as number) <= 0 || (m.height as number) <= 0) throw new Error("Invalid mouth dimensions.");
  for (const k of ["lineColor", "insideColor", "tongueColor"] as const) {
    if (!isNonEmptyStr(m[k])) throw new Error(`Missing mouth.${k}.`);
  }
  if (m.closed !== undefined && !isNonEmptyStr(m.closed)) throw new Error("Invalid mouth.closed asset key.");
  if (m.closedX !== undefined && !isFiniteNum(m.closedX)) throw new Error("Invalid mouth.closedX value.");
  if (m.closedY !== undefined && !isFiniteNum(m.closedY)) throw new Error("Invalid mouth.closedY value.");
  return m as unknown as MouthSpec;
}

export function parseRig(data: ArrayBuffer): {
  manifest: RigManifest;
  slices: Record<string, { bytes: Uint8Array; type: string }>;
} {
  if (!isRig(data)) throw new Error("Not a valid CIEL2D01 rig file.");
  const view = new DataView(data);
  const manifestLength = view.getUint32(8, false);
  const payloadStart = HEADER_BYTES + manifestLength;
  if (manifestLength === 0 || payloadStart > data.byteLength) {
    throw new Error("Corrupt rig header: invalid manifest length.");
  }

  let raw: unknown;
  try {
    const json = new TextDecoder().decode(new Uint8Array(data, HEADER_BYTES, manifestLength));
    raw = JSON.parse(json);
  } catch {
    throw new Error("Corrupt rig manifest: invalid JSON.");
  }
  if (!raw || typeof raw !== "object") throw new Error("Corrupt rig manifest: expected an object.");
  const m = raw as Record<string, unknown>;

  if (m.version !== 1) throw new Error(`Unsupported rig manifest version: ${String(m.version)}.`);
  if (m.name !== undefined && typeof m.name !== "string") throw new Error("Invalid rig name.");
  if (!isFiniteNum(m.width) || !Number.isInteger(m.width) || m.width < 1 || m.width > MAX_DIM) {
    throw new Error("Invalid rig width (expected integer 1..4096).");
  }
  if (!isFiniteNum(m.height) || !Number.isInteger(m.height) || m.height < 1 || m.height > MAX_DIM) {
    throw new Error("Invalid rig height (expected integer 1..4096).");
  }

  if (!Array.isArray(m.faceRect) || m.faceRect.length !== 4 || !m.faceRect.every(isFiniteNum)) {
    throw new Error("Invalid rig faceRect.");
  }
  const [fx, fy, fw, fh] = m.faceRect as [number, number, number, number];
  if (fw <= 0 || fh <= 0 || fx < 0 || fy < 0 || fx + fw > m.width || fy + fh > m.height) {
    throw new Error("Rig faceRect lies outside the canvas bounds.");
  }

  if (!isNonEmptyStr(m.base)) throw new Error("Missing rig base asset key.");
  if (!Array.isArray(m.eyes) || m.eyes.length !== 2) throw new Error("Rig must define exactly two eyes.");
  const eyes: [EyeSpec, EyeSpec] = [validateEye(m.eyes[0], "eyes[0]"), validateEye(m.eyes[1], "eyes[1]")];
  const mouth = validateMouth(m.mouth);

  let frontHair: OverlaySpec | undefined;
  if (m.frontHair !== undefined) {
    if (!m.frontHair || typeof m.frontHair !== "object") throw new Error("Invalid frontHair specification.");
    const h = m.frontHair as Record<string, unknown>;
    if (!isNonEmptyStr(h.asset) || !isFiniteNum(h.x) || !isFiniteNum(h.y)) {
      throw new Error("Invalid frontHair overlay fields.");
    }
    frontHair = { asset: h.asset, x: h.x, y: h.y };
  }

  if (!m.assets || typeof m.assets !== "object" || Array.isArray(m.assets)) {
    throw new Error("Missing rig assets table.");
  }
  const assets = m.assets as Record<string, unknown>;
  const needed = new Set<string>([m.base, eyes[0].iris, eyes[1].iris]);
  if (frontHair) needed.add(frontHair.asset);
  if (mouth.closed) needed.add(mouth.closed);

  const payloadLength = data.byteLength - payloadStart;
  const slices: Record<string, { bytes: Uint8Array; type: string }> = {};
  let totalBytes = 0;

  for (const key of needed) {
    if (!hasOwn(assets, key)) throw new Error(`Missing rig asset "${key}".`);
    const ref = assets[key];
    if (!ref || typeof ref !== "object") throw new Error(`Invalid rig asset reference "${key}".`);
    const { offset, length, type } = ref as Record<string, unknown>;
    if (!isFiniteNum(offset) || !Number.isInteger(offset) || offset < 0) {
      throw new Error(`Invalid offset for rig asset "${key}".`);
    }
    if (!isFiniteNum(length) || !Number.isInteger(length) || length <= 0 || offset + length > payloadLength) {
      throw new Error(`Out-of-bounds slice for rig asset "${key}".`);
    }
    if (!isNonEmptyStr(type) || !ALLOWED_TYPES.has(type)) {
      throw new Error(`Unsupported MIME type for rig asset "${key}".`);
    }
    totalBytes += length;
    if (totalBytes > MAX_ASSET_BYTES) throw new Error("Rig assets exceed the 64 MiB limit.");
    const slice = new Uint8Array(data, payloadStart + offset, length).slice();
    slices[key] = { bytes: slice, type };
  }

  const manifest: RigManifest = {
    version: 1,
    ...(m.name !== undefined ? { name: m.name } : {}),
    width: m.width,
    height: m.height,
    faceRect: [fx, fy, fw, fh],
    base: m.base,
    ...(frontHair ? { frontHair } : {}),
    eyes,
    mouth,
    assets: m.assets as Record<string, AssetRef>,
  };
  return { manifest, slices };
}

export function eyeMetrics(
  blink: number,
  yaw: number,
  pitch: number,
  eye: EyeSpec,
  feel?: Partial<Record<Emotion, number>>,
) {
  const happyArc = clamp01(Math.max(feel?.happy ?? 0, (feel?.relaxed ?? 0) * 0.7));
  const effectiveBlink = clamp01(Math.max(blink, happyArc * 0.85));
  const open = clamp01(1 - effectiveBlink);
  const wide = clamp01(feel?.surprised ?? 0) * 0.16;
  const dx = clamp(yaw / 0.7, -1, 1) * eye.rangeX;
  const dy = clamp(pitch / 0.4, -1, 1) * eye.rangeY;
  return { open, wide, happyArc, dx, dy };
}

export function mouthMetrics(mouth: number | Partial<Shape>, feel?: Partial<Record<Emotion, number>>) {
  const m = typeof mouth === "number" ? { aa: clamp01(mouth), ih: 0, ou: 0, ee: 0, oh: 0 } : mouth;
  const aa = clamp01(m.aa ?? 0);
  const ih = clamp01(m.ih ?? 0);
  const ou = clamp01(m.ou ?? 0);
  const ee = clamp01(m.ee ?? 0);
  const oh = clamp01(m.oh ?? 0);
  const sum = aa + ih + ou + ee + oh;
  const open = clamp01(sum);

  let wideFactor = 1;
  let tallFactor = 1;
  let roundFactor = 0.25;
  if (sum > 0.001) {
    wideFactor = (aa * 1.0 + ih * 1.24 + ee * 1.2 + ou * 0.62 + oh * 0.74) / sum;
    tallFactor = (aa * 1.05 + ih * 0.58 + ee * 0.76 + ou * 0.72 + oh * 1.0) / sum;
    roundFactor = (aa * 0.25 + ih * 0.2 + ee * 0.28 + ou * 1.0 + oh * 0.85) / sum;
  }

  const smile = clamp(
    (feel?.happy ?? 0) + (feel?.relaxed ?? 0) * 0.5 - (feel?.sad ?? 0) * 0.8 - (feel?.angry ?? 0) * 0.7,
    -1,
    1,
  );
  return { open, wideFactor, tallFactor, roundFactor, smile };
}

export function closedMouthControlY(smile: number, height: number): number {
  return smile * height * 0.45;
}

export async function faceRig(data: ArrayBuffer) {
  const { manifest, slices } = parseRig(data);
  const bitmaps = new Map<string, ImageBitmap>();
  try {
    for (const [key, slice] of Object.entries(slices)) {
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(slice.bytes)], { type: slice.type }));
      bitmaps.set(key, bitmap);
    }
  } catch (err) {
    for (const bitmap of bitmaps.values()) bitmap.close();
    throw err;
  }

  const base = bitmaps.get(manifest.base)!;
  const irisBitmaps: [ImageBitmap, ImageBitmap] = [
    bitmaps.get(manifest.eyes[0].iris)!,
    bitmaps.get(manifest.eyes[1].iris)!,
  ];
  const frontHair = manifest.frontHair
    ? { bitmap: bitmaps.get(manifest.frontHair.asset)!, x: manifest.frontHair.x, y: manifest.frontHair.y }
    : null;
  const mouthClosed = manifest.mouth.closed ? bitmaps.get(manifest.mouth.closed)! : null;

  const canvas = document.createElement("canvas");
  canvas.width = manifest.width;
  canvas.height = manifest.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    for (const bitmap of bitmaps.values()) bitmap.close();
    throw new Error("Could not create 2D canvas context for rig.");
  }
  ctx.drawImage(base, 0, 0, manifest.width, manifest.height);
  if (frontHair) ctx.drawImage(frontHair.bitmap, frontHair.x, frontHair.y);

  const avgEyeY = (manifest.eyes[0].y + manifest.eyes[1].y) / 2;
  const faceY = clamp(1 - avgEyeY / manifest.height, 0.1, 0.95);
  const [fx, fy, fw, fh] = manifest.faceRect;
  let lastSig = "";

  function cubicAt(t: number, p0: number, p1: number, p2: number, p3: number) {
    const mt = 1 - t;
    return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
  }

  function drawEye(eye: EyeSpec, iris: ImageBitmap, blink: number, yaw: number, pitch: number, feel?: Partial<Record<Emotion, number>>) {
    const { open, wide, happyArc, dx, dy } = eyeMetrics(blink, yaw, pitch, eye, feel);
    const { rx, ry, lashWidth } = eye;
    const cornerY = ry * 0.12;
    const openTopY = -ry * (1.06 + wide);
    const closedY = ry * 0.52;
    const botY = ry * (0.96 - happyArc * 0.24);
    const topY = openTopY * open + closedY * (1 - open);

    ctx!.save();
    ctx!.translate(eye.x, eye.y);
    ctx!.rotate(eye.tilt);

    if (open > 0.04) {
      ctx!.save();
      ctx!.beginPath();
      ctx!.moveTo(-rx, cornerY);
      ctx!.bezierCurveTo(-rx * 0.58, topY, rx * 0.58, topY, rx, cornerY);
      ctx!.bezierCurveTo(rx * 0.58, botY, -rx * 0.58, botY, -rx, cornerY);
      ctx!.closePath();
      ctx!.clip();

      ctx!.fillStyle = "#fcf8f5";
      ctx!.fillRect(-rx * 1.15, topY - ry * 0.2, rx * 2.3, botY - topY + ry * 0.4);

      ctx!.save();
      ctx!.translate(eye.irisOffsetX + dx, eye.irisOffsetY + dy);
      ctx!.scale(1, 0.86 + 0.14 * open);
      ctx!.drawImage(iris, -iris.width / 2, -iris.height / 2);
      ctx!.restore();

      const shade = ctx!.createLinearGradient(0, topY, 0, topY + ry * 0.92);
      shade.addColorStop(0, "rgba(86, 38, 42, 0.23)");
      shade.addColorStop(1, "rgba(86, 38, 42, 0)");
      ctx!.fillStyle = shade;
      ctx!.fillRect(-rx * 1.15, topY, rx * 2.3, ry * 0.92);
      ctx!.restore();
    }

    if (open <= 0.04 && happyArc > 0.35) {
      ctx!.strokeStyle = eye.lashColor;
      ctx!.lineWidth = Math.max(1.8, lashWidth * 0.6);
      ctx!.lineCap = "round";
      ctx!.beginPath();
      ctx!.moveTo(-rx * 0.9, cornerY + ry * 0.14);
      ctx!.bezierCurveTo(-rx * 0.45, -ry * 0.42, rx * 0.45, -ry * 0.42, rx * 0.9, cornerY + ry * 0.14);
      ctx!.stroke();
    } else {
      const lashTop = lashWidth * (0.48 + 0.42 * open);
      const lashBot = lashWidth * (0.14 + 0.1 * open);
      ctx!.fillStyle = eye.lashColor;
      ctx!.beginPath();
      ctx!.moveTo(-rx * 1.07, cornerY + ry * 0.14);
      ctx!.bezierCurveTo(-rx * 0.56, topY - lashTop, rx * 0.56, topY - lashTop, rx * 1.04, cornerY + ry * 0.1);
      ctx!.bezierCurveTo(rx * 0.54, topY + lashBot, -rx * 0.54, topY + lashBot, -rx * 1.07, cornerY + ry * 0.14);
      ctx!.closePath();
      ctx!.fill();

      if (open > 0.15) {
        ctx!.strokeStyle = "rgba(104, 62, 56, 0.3)";
        ctx!.lineWidth = Math.max(1, lashWidth * 0.18);
        ctx!.lineCap = "round";
        ctx!.beginPath();
        for (let i = 0; i <= 12; i++) {
          const t = 0.18 + (0.64 * i) / 12;
          const px = cubicAt(t, rx, rx * 0.58, -rx * 0.58, -rx);
          const py = cubicAt(t, cornerY, botY, botY, cornerY);
          if (i === 0) ctx!.moveTo(px, py);
          else ctx!.lineTo(px, py);
        }
        ctx!.stroke();
      }
    }

    ctx!.restore();
  }

  function drawMouth(mouth: number | Partial<Shape>, feel?: Partial<Record<Emotion, number>>) {
    const { open, wideFactor, tallFactor, roundFactor, smile } = mouthMetrics(mouth, feel);
    const spec = manifest.mouth;

    if (open < 0.04) {
      if (Math.abs(smile) < 0.15 && mouthClosed) {
        const cx = spec.closedX ?? spec.x - mouthClosed.width / 2;
        const cy = spec.closedY ?? spec.y - mouthClosed.height / 2;
        ctx!.drawImage(mouthClosed, cx, cy);
      } else {
        const half = spec.width * 0.31;
        ctx!.save();
        ctx!.translate(spec.x, spec.y);
        ctx!.rotate(spec.tilt);
        ctx!.strokeStyle = spec.lineColor;
        ctx!.lineWidth = Math.max(1.2, spec.height * 0.13);
        ctx!.lineCap = "round";
        ctx!.beginPath();
        ctx!.moveTo(-half, 0);
        ctx!.quadraticCurveTo(0, closedMouthControlY(smile, spec.height), half, 0);
        ctx!.stroke();
        ctx!.restore();
      }
      return;
    }

    const hw = (spec.width * (0.42 + 0.58 * open) * wideFactor) / 2;
    const h = spec.height * (0.22 + 0.78 * open) * tallFactor;
    const upperY = -h * (0.22 + 0.12 * roundFactor) - smile * h * 0.12;
    const lowerY = h * (0.78 + 0.12 * roundFactor);
    const cornerCtrl = hw * (0.75 + 0.25 * roundFactor);

    ctx!.save();
    ctx!.translate(spec.x, spec.y);
    ctx!.rotate(spec.tilt);

    ctx!.beginPath();
    ctx!.moveTo(-hw, 0);
    ctx!.quadraticCurveTo(0, upperY, hw, 0);
    ctx!.quadraticCurveTo(cornerCtrl, lowerY, 0, lowerY);
    ctx!.quadraticCurveTo(-cornerCtrl, lowerY, -hw, 0);
    ctx!.closePath();

    ctx!.save();
    ctx!.clip();
    ctx!.fillStyle = spec.insideColor;
    ctx!.fillRect(-hw * 1.2, upperY - h * 0.3, hw * 2.4, lowerY - upperY + h * 0.6);

    if (open > 0.25 && roundFactor < 0.7) {
      ctx!.fillStyle = "rgba(255, 250, 248, 0.85)";
      ctx!.fillRect(-hw * 0.85, upperY, hw * 1.7, (lowerY - upperY) * 0.22);
    }

    ctx!.fillStyle = spec.tongueColor;
    ctx!.beginPath();
    ctx!.ellipse(0, lowerY * 0.72, hw * 0.68, h * 0.34, 0, 0, Math.PI * 2);
    ctx!.fill();
    ctx!.restore();

    ctx!.strokeStyle = spec.lineColor;
    ctx!.lineWidth = Math.max(1.2, spec.height * 0.12);
    ctx!.lineCap = "round";
    ctx!.beginPath();
    ctx!.moveTo(-hw, 0);
    ctx!.quadraticCurveTo(0, upperY, hw, 0);
    ctx!.stroke();

    ctx!.restore();
  }

  function draw(
    blink: number,
    yaw: number,
    pitch: number,
    mouth: number | Partial<Shape>,
    feel?: Partial<Record<Emotion, number>>,
  ): boolean {
    const mm = mouthMetrics(mouth, feel);
    const sig = [
      Math.round(clamp01(blink) * 200),
      Math.round(clamp(yaw, -1, 1) * 200),
      Math.round(clamp(pitch, -1, 1) * 200),
      Math.round(mm.open * 200),
      Math.round(mm.wideFactor * 100),
      Math.round(mm.tallFactor * 100),
      Math.round(mm.roundFactor * 100),
      Math.round(mm.smile * 100),
      Math.round(clamp01(feel?.happy ?? 0) * 100),
      Math.round(clamp01(feel?.relaxed ?? 0) * 100),
      Math.round(clamp01(feel?.surprised ?? 0) * 100),
    ].join(":");
    if (sig === lastSig) return false;
    lastSig = sig;

    const sx = base.width / manifest.width;
    const sy = base.height / manifest.height;
    ctx!.save();
    ctx!.beginPath();
    ctx!.rect(fx, fy, fw, fh);
    ctx!.clip();
    ctx!.clearRect(fx, fy, fw, fh);
    ctx!.drawImage(base, fx * sx, fy * sy, fw * sx, fh * sy, fx, fy, fw, fh);

    drawEye(manifest.eyes[0], irisBitmaps[0], blink, yaw, pitch, feel);
    drawEye(manifest.eyes[1], irisBitmaps[1], blink, yaw, pitch, feel);

    if (frontHair) ctx!.drawImage(frontHair.bitmap, frontHair.x, frontHair.y);
    drawMouth(mouth, feel);
    ctx!.restore();
    return true;
  }

  draw(0, 0, 0, 0);

  return {
    canvas,
    faceY,
    name: manifest.name ?? "Ciel 2D rig",
    draw,
    dispose() {
      for (const bitmap of bitmaps.values()) bitmap.close();
    },
  };
}
