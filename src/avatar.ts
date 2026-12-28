import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { VRM, VRMHumanBoneName, VRMLoaderPlugin, VRMUtils } from "@pixiv/three-vrm";
import { createBlob } from "./blob";
import type { Emotion } from "./emotion";
import { GESTURE_SECONDS, gesturePose, SIT_POSE, type GestureName, type Pose } from "./gestures";
import { isPicture, zoomOrigin } from "./image-fit";
import { isRig } from "./face-rig";
import { approach, createBlinker, gazeFrom, idlePose } from "./motion";
import { createPicture } from "./picture";
import { flapShape, VOWELS, type Shape } from "./visemes";

const FRAME_MS = 1000 / 30;
const FOV = 30;
const CURSOR_FRESH_S = 6; // after this long without moving, the mouse stops being interesting
const EMOTION_S = 6;

export function createAvatar(canvas: HTMLCanvasElement) {
  let live: Awaited<ReturnType<typeof import("./live2d").createLive2D>> | null = null;
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 20);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444466, 2));
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  sun.position.set(1, 2, 2);
  scene.add(sun);

  const blob = createBlob();
  scene.add(blob.group);
  const eyeTarget = new THREE.Object3D();
  scene.add(eyeTarget);

  // Camera position and aim, standing and sitting; the view slides between them.
  type View = { position: THREE.Vector3; aim: THREE.Vector3 };
  const view = (y: number, z: number, aimY: number): View => ({
    position: new THREE.Vector3(0, y, z),
    aim: new THREE.Vector3(0, aimY, 0),
  });
  let standing = view(1.3, 1.6, 1.25);
  let seated = standing;
  let hipsY = 0;

  let vrm: VRM | null = null;
  let picture: Awaited<ReturnType<typeof createPicture>> | null = null;
  let talking = false;
  let mouthSource: (() => number | Shape) | null = null;
  let last = 0;
  let now = 0; // seconds
  const blinker = createBlinker();
  const feel: Record<Emotion, number> = { happy: 0, sad: 0, angry: 0, surprised: 0, relaxed: 0 };
  let emotion: Emotion | null = null;
  let emotionUntil = 0;
  let gesture: { name: GestureName; start: number } | null = null;
  let sitting = false;
  let sit = 0;
  const cursor = { x: 0, y: 0, moved: -Infinity };
  const eyes = { yaw: 0, pitch: 0 };
  const head = { yaw: 0, pitch: 0 };
  const mouth: Shape = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };
  let scalePercent = 100;
  let originKey = "";

  function resize() {
    const { clientWidth: w, clientHeight: h } = canvas;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(canvas);

  const scratch = new THREE.Vector3();
  const aim = new THREE.Vector3();

  /** A world point in viewport CSS pixels. */
  function toScreen(point: THREE.Vector3) {
    const box = canvas.getBoundingClientRect();
    point.project(camera);
    return { x: box.x + ((point.x + 1) / 2) * box.width, y: box.y + ((1 - point.y) / 2) * box.height };
  }

  function headPosition(target: THREE.Vector3) {
    // A picture has no bones; its face position comes from the rig or the upper part of the image.
    if (picture) return picture.mesh.localToWorld(target.set(0, picture.faceY, 0));
    const bone = vrm?.humanoid.getRawBoneNode("head");
    return bone ? bone.getWorldPosition(target) : target.copy(blob.group.position);
  }

  function headFraction() {
    if (live) return live.headFraction();
    headPosition(scratch);
    scratch.project(camera);
    return Number.isFinite(scratch.y) ? (1 - scratch.y) / 2 : 0.5;
  }

  function syncOrigin() {
    const settled = Math.abs(sit - (sitting ? 1 : 0)) <= 0.01;
    const key = `${scalePercent}:${canvas.clientWidth}x${canvas.clientHeight}:${live ? "l" : vrm ? "v" : picture ? "p" : "b"}:${sitting ? 1 : 0}`;
    if (!settled || key !== originKey) {
      if (settled) originKey = key;
      canvas.parentElement?.style.setProperty("--model-origin", zoomOrigin(scalePercent, headFraction()));
    }
  }

  function lookAt(x: number, y: number) {
    if (Math.abs(x - cursor.x) + Math.abs(y - cursor.y) < 2) return;
    Object.assign(cursor, { x, y, moved: now });
  }
  // The app also reports the cursor from outside the window; see companion.ts.
  addEventListener("pointermove", (event) => lookAt(event.clientX, event.clientY));

  function updateGaze(dt: number) {
    let want;
    if (now - cursor.moved < CURSOR_FRESH_S) {
      const area = live?.bounds();
      const at = area ? { x: area.x + area.width / 2, y: area.y + area.height * 0.22 } : toScreen(headPosition(scratch));
      want = gazeFrom(cursor.x - at.x, cursor.y - at.y);
    } else {
      // Mostly toward the user, with a glance away now and then.
      const glance = Math.max(0, Math.sin(now * 0.45)) ** 6;
      want = { yaw: glance * Math.sin(now * 0.17) * 0.5, pitch: glance * Math.sin(now * 0.29) * 0.15 };
    }
    // Eyes lead, the head follows.
    eyes.yaw = approach(eyes.yaw, want.yaw, 16, dt);
    eyes.pitch = approach(eyes.pitch, want.pitch, 16, dt);
    head.yaw = approach(head.yaw, want.yaw, 4, dt);
    head.pitch = approach(head.pitch, want.pitch, 4, dt);
  }

  function updateMouth(dt: number) {
    const heard = mouthSource ? mouthSource() : talking ? 0.7 : 0;
    // A bare number is a voice we cannot analyse.
    const want = typeof heard === "number" ? flapShape(heard > 0 ? 0.8 : 0, now) : heard;
    for (const vowel of VOWELS) mouth[vowel] = approach(mouth[vowel], want[vowel], 30, dt);
  }

  function updateEmotion(dt: number) {
    // Hold the face while the reply is still being said.
    if (talking || mouthSource) emotionUntil = Math.max(emotionUntil, now + EMOTION_S / 2);
    if (now > emotionUntil) emotion = null;
    for (const name of Object.keys(feel) as Emotion[]) {
      feel[name] = approach(feel[name], name === emotion ? 1 : 0, 6, dt);
      if (feel[name] < 0.01) feel[name] = 0;
    }
  }

  function currentGesture(): Pose {
    if (!gesture) return {};
    const u = (now - gesture.start) / GESTURE_SECONDS[gesture.name];
    if (u < 1) return gesturePose(gesture.name, u);
    gesture = null;
    return {};
  }

  /** Every posed bone, in VRM 1.0 space: rest, idle, gaze, mood, sitting, then the gesture. */
  function pose(gesturing: Pose): Pose {
    const idle = idlePose(now);
    const open = mouth.aa + mouth.ih + mouth.ou + mouth.ee + mouth.oh;
    const nod = open * Math.sin(now * 7) * 0.035; // head keeps time with speech
    const bounce = feel.happy * Math.sin(now * 5) * 0.03;
    const slump = feel.sad * 0.18 + feel.angry * 0.08 - feel.surprised * 0.12;
    const total: Pose = {
      spine: [idle.lean + feel.sad * 0.06, idle.sway * 0.4, idle.sway * 0.5 + bounce],
      chest: [idle.breathe, idle.sway * 0.3, idle.sway * 0.3],
      neck: [head.pitch * 0.25, head.yaw * 0.25, -idle.sway * 0.4],
      head: [
        head.pitch * 0.4 + idle.headNod + nod + slump,
        head.yaw * 0.4 + idle.headTurn,
        idle.headTilt + feel.relaxed * 0.12 + bounce,
      ],
      // Arms come down from the T-pose.
      leftUpperArm: [0, 0, -1.2 - idle.arms - idle.breathe + feel.happy * 0.1],
      rightUpperArm: [0, 0, 1.2 + idle.arms + idle.breathe - feel.happy * 0.1],
      leftLowerArm: [0, 0, -0.05],
      rightLowerArm: [0, 0, 0.05],
      leftShoulder: [0, 0, feel.surprised * 0.12],
      rightShoulder: [0, 0, -feel.surprised * 0.12],
      leftUpperLeg: [0, 0, 0],
      rightUpperLeg: [0, 0, 0],
      leftLowerLeg: [0, 0, 0],
      rightLowerLeg: [0, 0, 0],
    };
    for (const [name, angles] of Object.entries(SIT_POSE)) {
      angles.forEach((angle, axis) => (total[name][axis] += angle * sit));
    }
    // Swinging legs while sitting.
    total.leftLowerLeg[0] += sit * Math.sin(now * 2.1) * 0.18;
    total.rightLowerLeg[0] += sit * Math.sin(now * 2.1 + 2.4) * 0.18;
    for (const [name, angles] of Object.entries(gesturing)) {
      angles.forEach((angle, axis) => (total[name][axis] += angle));
    }
    return total;
  }

  function updateVrm(model: VRM, gesturing: Pose, blink: number, dt: number) {
    // VRM 0 models are turned around, which mirrors the x and z axes.
    const sign = model.meta.metaVersion === "0" ? -1 : 1;
    for (const [name, [x, y, z]] of Object.entries(pose(gesturing))) {
      model.humanoid.getNormalizedBoneNode(name as VRMHumanBoneName)?.rotation.set(x * sign, y, z * sign);
    }
    headPosition(eyeTarget.position);
    eyeTarget.position.x += Math.sin(eyes.yaw) * Math.cos(eyes.pitch);
    eyeTarget.position.y -= Math.sin(eyes.pitch);
    eyeTarget.position.z += Math.cos(eyes.yaw) * Math.cos(eyes.pitch);

    const face = model.expressionManager;
    if (face) {
      // VRM 0 has no "surprised" preset; many such models ship a custom one.
      const surprised = face.getExpression("surprised") ? "surprised" : "Surprised";
      let strongest = 0;
      for (const name of Object.keys(feel) as Emotion[]) {
        face.setValue(name === "surprised" ? surprised : name, feel[name] * 0.8);
        strongest = Math.max(strongest, feel[name]);
      }
      // Smiling and resting faces often close the eyes already.
      face.setValue("blink", Math.max(feel.happy, feel.relaxed) > 0.4 ? 0 : blink);
      for (const vowel of VOWELS) face.setValue(vowel, mouth[vowel] * (0.8 - strongest * 0.25));
    }
    model.update(dt);
  }

  renderer.setAnimationLoop((time) => {
    // A millisecond of slack, or display jitter drops a 60 Hz screen to 20 fps.
    if (document.hidden || time - last < FRAME_MS - 1) return;
    const dt = Math.min((time - last) / 1000, 0.1);
    last = time;
    now = time / 1000;

    sit = approach(sit, sitting ? 1 : 0, 5, dt);
    camera.position.lerpVectors(standing.position, seated.position, sit);
    camera.lookAt(aim.lerpVectors(standing.aim, seated.aim, sit));
    camera.updateMatrixWorld();
    updateEmotion(dt);
    updateMouth(dt);
    updateGaze(dt);
    const blink = blinker(now);
    if (live) {
      live.draw(dt, blink, eyes.yaw, eyes.pitch, Math.min(1, mouth.aa + mouth.ih + mouth.ou + mouth.ee + mouth.oh));
      syncOrigin();
      return;
    }
    const gesturing = currentGesture();
    const frame = {
      t: now,
      blink,
      mouth,
      feel,
      yaw: head.yaw,
      pitch: head.pitch,
      eyeYaw: eyes.yaw,
      eyePitch: eyes.pitch,
      gesture: gesturing,
      sit,
    };
    if (vrm) updateVrm(vrm, gesturing, blink, dt);
    else if (picture) {
      const distance = camera.position.z;
      const height = 2 * distance * Math.tan(THREE.MathUtils.degToRad(FOV / 2));
      picture.layout(height * camera.aspect, height, standing.aim.y - height / 2);
      picture.update(frame);
    } else blob.update(frame);
    syncOrigin();
    renderer.render(scene, camera);
  });

  function removeCharacter() {
    originKey = "";
    live?.dispose();
    live = null;
    canvas.style.opacity = "";
    if (vrm) {
      scene.remove(vrm.scene);
      VRMUtils.deepDispose(vrm.scene);
      vrm = null;
    }
    if (picture) {
      scene.remove(picture.group);
      picture.dispose();
      picture = null;
    }
    blob.group.visible = false;
  }

  async function load(data: ArrayBuffer): Promise<"live2d" | "ciel2d" | "picture" | "vrm"> {
    if (data.byteLength >= 4 && new DataView(data).getUint32(0) === 0x504b0304) {
      const { createLive2D } = await import("./live2d");
      const next = await createLive2D(canvas, data);
      removeCharacter();
      live = next;
      canvas.style.opacity = "0";
      return "live2d";
    }
    const rig = isRig(data);
    if (isPicture(data) || rig) {
      const next = await createPicture(data);
      removeCharacter();
      picture = next;
      scene.add(next.group);
      standing = seated = view(1.3, 1.6, 1.25);
      return rig ? "ciel2d" : "picture";
    }
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    const gltf = await loader.parseAsync(data, "");
    const next: VRM | undefined = gltf.userData.vrm;
    if (!next) throw new Error("The file is not a VRM.");
    VRMUtils.rotateVRM0(next);
    removeCharacter();
    vrm = next;
    scene.add(next.scene);
    if (next.lookAt) next.lookAt.target = eyeTarget;

    next.scene.updateMatrixWorld(true);
    const height = (name: VRMHumanBoneName) =>
      next.humanoid.getNormalizedBoneNode(name)?.getWorldPosition(new THREE.Vector3()).y;
    const top = height("head");
    if (top === undefined) return "vrm";
    standing = view(top, 1.3, top - 0.09);
    hipsY = height("hips") ?? top - 0.55;
    const shin = (height("leftLowerLeg") ?? hipsY - 0.4) - (height("leftFoot") ?? 0);
    // Sitting needs head to dangling feet in view.
    const high = top + 0.28;
    const low = hipsY - shin - 0.1;
    const middle = (high + low) / 2;
    seated = view(middle + 0.25, (high - low) / 2 / Math.tan(THREE.MathUtils.degToRad(FOV / 2)), middle);
    return "vrm";
  }

  /** Screen area the character covers, in viewport CSS pixels. */
  function bounds() {
    if (live) return live.bounds();
    const box = new THREE.Box3();
    if (vrm) {
      for (const name of Object.values(VRMHumanBoneName)) {
        const bone = vrm.humanoid.getRawBoneNode(name);
        if (bone) box.expandByPoint(bone.getWorldPosition(new THREE.Vector3()));
      }
      box.expandByScalar(0.12);
      box.max.y += 0.15; // hair above the head bone
    } else {
      box.setFromObject(picture ? picture.group : blob.group);
    }
    const area = canvas.parentElement!.getBoundingClientRect();
    const screen = new THREE.Box2();
    for (let i = 0; i < 8; i++) {
      const corner = toScreen(
        scratch.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z),
      );
      screen.expandByPoint(new THREE.Vector2(corner.x, corner.y));
    }
    screen.intersect(new THREE.Box2(new THREE.Vector2(area.left, area.top), new THREE.Vector2(area.right, area.bottom)));
    if (screen.isEmpty()) return { x: 0, y: 0, width: 0, height: 0 };
    const { x: width, y: height } = screen.getSize(new THREE.Vector2());
    if (!Number.isFinite(screen.min.x) || !Number.isFinite(screen.min.y)) {
      return { x: 0, y: 0, width: 0, height: 0 };
    }
    return { x: screen.min.x, y: screen.min.y, width, height };
  }

  /** The point that rests on another window's top edge: the canvas bottom, or the seat when sitting. */
  function anchor(): [number, number] {
    const area = canvas.getBoundingClientRect();
    const middle = area.x + area.width / 2;
    const bottom = Math.min(area.bottom, canvas.parentElement!.getBoundingClientRect().bottom);
    if (live || !sitting) return [middle, bottom];
    // Just under the buttocks, or under the blob.
    // A picture cannot fold its legs, so it rests on its bottom edge.
    scratch.set(0, vrm ? hipsY - 0.08 : picture ? picture.group.position.y : blob.group.position.y - 0.2, 0);
    return [middle, Math.min(bottom, Math.round(toScreen(scratch).y))];
  }

  return {
    load,
    bounds,
    anchor,
    lookAt,
    setScale(percent: number) {
      scalePercent = percent;
      originKey = "";
      if (percent <= 100) canvas.parentElement?.style.setProperty("--model-origin", "bottom");
    },
    setTalking(value: boolean) {
      talking = value;
    },
    /** Voice playback drives the mouth; null hands it back to setTalking. */
    setMouth(source: (() => number | Shape) | null) {
      mouthSource = source;
    },
    setEmotion(value: Emotion) {
      emotion = value;
      emotionUntil = now + EMOTION_S;
    },
    play(name: GestureName) {
      gesture = { name, start: now };
    },
    setSitting(value: boolean) {
      sitting = value;
    },
  };
}
