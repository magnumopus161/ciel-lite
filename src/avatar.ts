import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { VRM, VRMHumanBoneName, VRMLoaderPlugin, VRMUtils } from "@pixiv/three-vrm";

const FRAME_MS = 1000 / 30;

export function createAvatar(canvas: HTMLCanvasElement) {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 20);
  camera.position.set(0, 1.3, 1.6);
  camera.lookAt(0, 1.25, 0);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444466, 2));
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  sun.position.set(1, 2, 2);
  scene.add(sun);

  // Placeholder character until a VRM is loaded.
  const blob = new THREE.Group();
  const body = new THREE.Mesh(new THREE.SphereGeometry(0.22, 32, 24), new THREE.MeshToonMaterial({ color: 0x6eaaff }));
  const eyeMaterial = new THREE.MeshBasicMaterial({ color: 0x1e1e28 });
  const eyes = [-0.07, 0.07].map((x) => {
    const eye = new THREE.Mesh(new THREE.SphereGeometry(0.028, 16, 12), eyeMaterial);
    eye.position.set(x, 0.04, 0.21);
    return eye;
  });
  const mouth = new THREE.Mesh(new THREE.SphereGeometry(0.03, 16, 12), eyeMaterial);
  mouth.position.set(0, -0.06, 0.21);
  blob.add(body, ...eyes, mouth);
  blob.position.set(0, 1.25, 0);
  scene.add(blob);

  let vrm: VRM | null = null;
  let talking = false;
  let mouthSource: (() => number) | null = null;
  let last = 0;

  function resize() {
    const { clientWidth: w, clientHeight: h } = canvas;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  new ResizeObserver(resize).observe(canvas);

  renderer.setAnimationLoop((now) => {
    if (document.hidden || now - last < FRAME_MS) return;
    const delta = Math.min((now - last) / 1000, 0.1);
    last = now;
    const t = now / 1000;
    const blink = t % 4 < 0.12 ? 1 : 0;
    const open = mouthSource ? mouthSource() : talking ? Math.abs(Math.sin(t * 12)) : 0;
    if (vrm) {
      vrm.expressionManager?.setValue("blink", blink);
      vrm.expressionManager?.setValue("aa", open * 0.7);
      const chest = vrm.humanoid.getNormalizedBoneNode("chest");
      if (chest) chest.rotation.x = Math.sin(t * 1.6) * 0.02;
      vrm.update(delta);
    } else {
      blob.position.y = 1.25 + Math.sin(t * 1.6) * 0.01;
      eyes.forEach((eye) => (eye.scale.y = blink ? 0.1 : 1));
      mouth.scale.set(1, 0.25 + open, 1);
    }
    renderer.render(scene, camera);
  });

  async function load(data: ArrayBuffer) {
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    const gltf = await loader.parseAsync(data, "");
    const next: VRM | undefined = gltf.userData.vrm;
    if (!next) throw new Error("File không phải VRM.");
    VRMUtils.rotateVRM0(next);
    // Lower the arms from the T-pose.
    const left = next.humanoid.getNormalizedBoneNode("leftUpperArm");
    const right = next.humanoid.getNormalizedBoneNode("rightUpperArm");
    const sign = next.meta.metaVersion === "0" ? -1 : 1;
    if (left) left.rotation.z = -1.2 * sign;
    if (right) right.rotation.z = 1.2 * sign;
    if (vrm) {
      scene.remove(vrm.scene);
      VRMUtils.deepDispose(vrm.scene);
    }
    vrm = next;
    blob.visible = false;
    scene.add(next.scene);
    const head = next.humanoid.getNormalizedBoneNode("head");
    if (head) {
      next.scene.updateMatrixWorld(true);
      const y = head.getWorldPosition(new THREE.Vector3()).y;
      camera.position.set(0, y, 1.3);
      camera.lookAt(0, y - 0.12, 0);
    }
  }

  /** Screen area the character covers, in viewport CSS pixels. */
  function bounds() {
    const box = new THREE.Box3();
    if (vrm) {
      for (const name of Object.values(VRMHumanBoneName)) {
        const bone = vrm.humanoid.getRawBoneNode(name);
        if (bone) box.expandByPoint(bone.getWorldPosition(new THREE.Vector3()));
      }
      box.expandByScalar(0.12);
      box.max.y += 0.15; // hair above the head bone
    } else {
      box.setFromObject(blob);
    }
    const view = canvas.getBoundingClientRect();
    const screen = new THREE.Box2();
    for (let i = 0; i < 8; i++) {
      const corner = new THREE.Vector3(
        i & 1 ? box.max.x : box.min.x,
        i & 2 ? box.max.y : box.min.y,
        i & 4 ? box.max.z : box.min.z,
      ).project(camera);
      screen.expandByPoint(
        new THREE.Vector2(view.x + ((corner.x + 1) / 2) * view.width, view.y + ((1 - corner.y) / 2) * view.height),
      );
    }
    screen.intersect(new THREE.Box2(new THREE.Vector2(view.left, view.top), new THREE.Vector2(view.right, view.bottom)));
    const { x: width, y: height } = screen.getSize(new THREE.Vector2());
    return { x: screen.min.x, y: screen.min.y, width, height };
  }

  return {
    load,
    bounds,
    setTalking(value: boolean) {
      talking = value;
    },
    /** Voice playback drives the mouth (0..1); null hands it back to setTalking. */
    setMouth(source: (() => number) | null) {
      mouthSource = source;
    },
  };
}
