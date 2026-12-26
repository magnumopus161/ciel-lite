// The placeholder character shown until a model or picture is loaded.
import * as THREE from "three";
import type { Emotion } from "./emotion";
import type { Pose } from "./gestures";
import type { Shape } from "./visemes";

export type Frame = {
  t: number;
  blink: number;
  mouth: Shape;
  feel: Record<Emotion, number>;
  yaw: number;
  pitch: number;
  eyeYaw?: number;
  eyePitch?: number;
  gesture: Pose;
  sit: number;
};

const BASE_Y = 1.25;
const SKIN = new THREE.Color(0x6eaaff);
const FLUSH = new THREE.Color(0xff7a7a);

export function createBlob() {
  const group = new THREE.Group();
  group.position.y = BASE_Y;
  const skin = new THREE.MeshToonMaterial({ color: SKIN.clone() });
  const ink = new THREE.MeshBasicMaterial({ color: 0x1e1e28 });
  const ball = (radius: number, material: THREE.Material, x = 0, y = 0, z = 0) => {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 24, 16), material);
    mesh.position.set(x, y, z);
    return mesh;
  };
  const eyes = [-0.07, 0.07].map((x) => ball(0.028, ink, x, 0.04, 0.215));
  const mouth = ball(0.03, ink, 0, -0.06, 0.215);
  // A thin arc for a closed smile; flipped, a frown.
  const smile = new THREE.Mesh(new THREE.TorusGeometry(0.035, 0.007, 8, 24, Math.PI), ink);
  smile.position.set(0, -0.055, 0.222);
  const face = new THREE.Group();
  face.add(...eyes, mouth, smile);
  const body = new THREE.Group();
  body.add(ball(0.22, skin), face);
  const hand = ball(0.045, skin, -0.27, 0, 0.05);
  const feet = [-0.08, 0.08].map((x) => ball(0.05, skin, x, -0.22, 0.12));
  group.add(body, hand, ...feet);

  function update({ t, blink, mouth: shape, feel, yaw, pitch, gesture, sit }: Frame) {
    const at = (bone: string, axis: number) => gesture[bone]?.[axis] ?? 0;
    const hop = feel.happy * Math.abs(Math.sin(t * 5)) * 0.025 + at("leftShoulder", 2) * 0.15;
    group.position.y = BASE_Y + Math.sin(t * 1.6) * 0.01 + hop - feel.sad * 0.02;
    body.rotation.set(at("spine", 0) + at("head", 0), at("head", 1), at("head", 2) - Math.sin(t * 0.5) * 0.03);
    body.scale.set(1 + sit * 0.05, 1 - sit * 0.08 - feel.sad * 0.05, 1);
    face.rotation.set(pitch * 0.7 + feel.sad * 0.12, yaw * 0.7, 0);
    skin.color.lerpColors(SKIN, FLUSH, feel.angry * 0.7);

    const squint = Math.max(feel.happy * 0.65, feel.relaxed * 0.75);
    const wide = feel.surprised * 0.35;
    eyes.forEach((eye, i) => {
      const side = i ? 1 : -1;
      eye.scale.set(1 + wide + squint * 0.4, Math.max(0.1, (1 - squint) * (1 - blink * 0.9) + wide), 1);
      // Inner corners down when angry, up when sad.
      eye.rotation.z = side * (feel.angry - feel.sad) * 0.5;
      if (feel.angry || feel.sad) eye.scale.x += (feel.angry + feel.sad) * 0.5;
      if (feel.angry || feel.sad) eye.scale.y *= 1 - (feel.angry + feel.sad) * 0.3;
    });

    const open = shape.aa + shape.ih + shape.ou + shape.ee + shape.oh;
    const curve = feel.happy + feel.relaxed * 0.6 - feel.sad - feel.angry * 0.6;
    smile.visible = open < 0.08 && Math.abs(curve) > 0.2;
    smile.rotation.z = curve > 0 ? Math.PI : 0;
    mouth.visible = !smile.visible;
    mouth.scale.set(
      1 + (shape.ih + shape.ee) * 0.8 - (shape.ou + shape.oh) * 0.4,
      0.25 + shape.aa + shape.oh * 0.8 + shape.ou * 0.4 + shape.ee * 0.5 + shape.ih * 0.3 + feel.surprised * 0.8,
      1,
    );

    const waving = Math.max(0, Math.min(1, -at("rightLowerArm", 2) / 2 - 0.3));
    hand.visible = waving > 0.05;
    hand.position.set(-0.24 - waving * 0.05, waving * 0.12, 0.08);
    hand.position.x += hand.visible ? Math.sin(t * 16) * 0.025 : 0;
    feet.forEach((foot, i) => {
      foot.visible = sit > 0.05;
      foot.scale.setScalar(sit);
      foot.position.z = 0.12 + Math.sin(t * 3 + i * Math.PI) * 0.04;
    });
  }

  return { group, update };
}
