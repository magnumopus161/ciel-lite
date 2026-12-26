// A flat picture as the character: it breathes, hops while talking and leans toward the cursor.
import * as THREE from "three";
import type { Frame } from "./blob";
import { fit } from "./image-fit";
import { faceRig, isRig } from "./face-rig";

const MAX_SIDE = 2048;

export async function createPicture(data: ArrayBuffer) {
  const rig = isRig(data) ? await faceRig(data) : null;
  const blob = rig ? null : new Blob([data]);
  let bitmap = rig?.canvas ?? await createImageBitmap(blob!, { imageOrientation: "flipY" });
  const longest = Math.max(bitmap.width, bitmap.height);
  if (blob && bitmap instanceof ImageBitmap && longest > MAX_SIDE) {
    const scale = MAX_SIDE / longest;
    const size = {
      resizeWidth: Math.max(1, Math.round(bitmap.width * scale)),
      resizeHeight: Math.max(1, Math.round(bitmap.height * scale)),
    };
    bitmap.close();
    bitmap = await createImageBitmap(blob, { imageOrientation: "flipY", resizeQuality: "high", ...size });
  }

  const texture = new THREE.Texture(bitmap);
  texture.flipY = !!rig;
  if (rig) {
    texture.generateMipmaps = false;
    texture.minFilter = THREE.LinearFilter;
  }
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  // The origin is at the bottom edge, so scaling and tilting keep the feet in place.
  const geometry = new THREE.PlaneGeometry(1, 1).translate(0, 0.5, 0);
  const material = new THREE.MeshBasicMaterial({ map: texture, transparent: true });
  const mesh = new THREE.Mesh(geometry, material);
  const group = new THREE.Group();
  group.add(mesh);

  /** Sizes the picture for the part of the scene the camera sees. */
  function layout(viewWidth: number, viewHeight: number, bottom: number) {
    const { width, height } = fit(bitmap.width, bitmap.height, viewWidth * 0.92, viewHeight * 0.92);
    mesh.scale.set(width, height, 1);
    group.position.y = bottom + viewHeight * 0.03; // room to hop without leaving the view
  }

  function update({ t, mouth, feel, yaw, pitch, gesture, blink, eyeYaw, eyePitch }: Frame) {
    const at = (bone: string, axis: number) => gesture[bone]?.[axis] ?? 0;
    const open = mouth.aa + mouth.ih + mouth.ou + mouth.ee + mouth.oh;
    if (rig && rig.draw(blink, eyeYaw ?? yaw, eyePitch ?? pitch, mouth, feel)) {
      texture.needsUpdate = true;
    }
    const breathe = Math.sin(t * 1.6) * 0.006;
    const talk = open * Math.abs(Math.sin(t * 9)) * 0.018;
    const hop = feel.happy * Math.abs(Math.sin(t * 5)) * 0.03;
    const stretch = breathe + talk + feel.surprised * 0.03 - feel.sad * 0.03;
    group.scale.set(1 - stretch * 0.5, 1 + stretch, 1);
    mesh.position.y = hop + Math.max(0, at("leftShoulder", 2)) * 0.1;
    group.rotation.set(
      pitch * 0.06 + feel.sad * 0.05 + at("head", 0) * 0.3,
      yaw * 0.18 + at("head", 1) * 0.3,
      -Math.sin(t * 0.5) * 0.008 + at("head", 2) * 0.3 + feel.angry * Math.sin(t * 24) * 0.006,
    );
  }

  function dispose() {
    geometry.dispose();
    material.dispose();
    texture.dispose();
    if (bitmap instanceof ImageBitmap) bitmap.close();
    rig?.dispose();
  }

  return { group, mesh, faceY: rig?.faceY ?? 0.8, layout, update, dispose };
}
