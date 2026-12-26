import { unzipSync, strFromU8 } from "fflate";

export function unpack(data: ArrayBuffer) {
  let budget = 128 * 1024 * 1024;
  const files = unzipSync(new Uint8Array(data), { filter(entry) {
    if (!/\.(model3\.json|moc3|png)$/i.test(entry.name) || entry.name.startsWith("__MACOSX/")) return false;
    budget -= entry.originalSize;
    if (budget < 0) throw Error("Model exceeds 128 MiB.");
    return true;
  } });
  const manifests = Object.keys(files).filter(name => name.endsWith(".model3.json"));
  if (manifests.length !== 1) throw Error("Choose a ZIP with one .model3.json.");
  const name = manifests[0];
  const root = name.slice(0, name.lastIndexOf("/") + 1);
  const refs = JSON.parse(strFromU8(files[name])).FileReferences;
  function asset(path: string, suffix: string) {
    if (typeof path !== "string" || !path.toLowerCase().endsWith(suffix) || /[:\\]|(^|\/)\.\.\//.test(path))
      throw Error("Invalid local model reference.");
    const bytes = files[root + path.replace(/^\.\//, "")];
    if (!bytes?.length) throw Error("Missing " + path);
    return bytes;
  }
  if (!Array.isArray(refs?.Textures) || !refs.Textures.length) throw Error("Missing model textures.");
  return {
    moc: asset(refs.Moc, ".moc3"),
    textures: (refs.Textures as string[]).map(path => asset(path, ".png")),
  };
}

export function parameters(blink: number, yaw: number, pitch: number, open: number) {
  const clamp = (v: number) => Math.min(1, Math.max(-1, v));
  return {
    ParamEyeLOpen: 1 - blink, ParamEyeROpen: 1 - blink,
    ParamEyeBallX: clamp(yaw * 2), ParamEyeBallY: clamp(-pitch * 3),
    ParamAngleX: clamp(yaw) * 30, ParamAngleY: clamp(-pitch) * 30,
    ParamMouthOpenY: Math.max(0, clamp(open)),
  };
}
