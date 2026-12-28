import { Renderer, ShaderSystem } from "pixi.js";
import { install as installUnsafeEval } from "@pixi/unsafe-eval";
import { unpack, parameters } from "./cubism";
import { fit } from "./image-fit";

installUnsafeEval({ ShaderSystem });

async function loadCore() {
  if ("Live2DCubismCore" in window) return;
  const script = document.createElement("script");
  script.src = "/live2dcubismcore.min.js";
  await new Promise<void>((resolve, reject) => {
    const done = () => {
      script.remove();
      if ("Live2DCubismCore" in window) resolve();
      else reject(Error("Install Cubism Core for Web in public/live2dcubismcore.min.js and rebuild."));
    };
    script.onload = script.onerror = done;
    document.head.append(script);
  });
}

export async function createLive2D(stage: HTMLCanvasElement, data: ArrayBuffer) {
  const { moc, textures } = unpack(data);
  await loadCore();
  const { Live2DModel, Cubism4ModelSettings, Cubism4InternalModel } = await import("pixi-live2d-display/cubism4");
  const urls: string[] = [];
  function local(bytes: Uint8Array, type: string) {
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
    urls.push(url);
    return url;
  }
  // Construct only the references needed for rendering. Ignore external motions and audio.
  const model = await (async () => {
    try {
      const settings = new Cubism4ModelSettings({
        url: "local.model3.json", Version: 3,
        FileReferences: {
          Moc: local(moc, "application/octet-stream"),
          Textures: textures.map(bytes => local(bytes, "image/png")),
        },
      });
      settings.resolveURL = path => path;
      return await Live2DModel.from(settings, { autoInteract: false, autoUpdate: false });
    } finally {
      urls.forEach(url => URL.revokeObjectURL(url));
    }
  })();
  const view = document.createElement("canvas");
  view.className = "live2d";
  view.setAttribute("aria-hidden", "true");
  let renderer: Renderer | undefined;
  function dispose() {
    view.remove();
    model.destroy({ texture: true, baseTexture: true });
    renderer?.destroy();
  }
  try {
    renderer = new Renderer({ view, backgroundAlpha: 0, resolution: Math.min(devicePixelRatio, 1.5) });
    const width = model.width, height = model.height;
    let values = parameters(0, 0, 0, 0);
    if (!(model.internalModel instanceof Cubism4InternalModel)) throw Error("Expected a Cubism 4 model.");
    const core = model.internalModel.coreModel;
    model.internalModel.on("beforeModelUpdate", () => {
      for (const [key, value] of Object.entries(values)) core.setParameterValueById(key, value);
    });
    function bounds() {
      const rect = stage.getBoundingClientRect();
      const area = stage.parentElement!.getBoundingClientRect();
      const size = fit(width, height, rect.width, rect.height);
      const x0 = rect.x + (rect.width - size.width) / 2;
      const y0 = rect.bottom - size.height;
      const left = Math.max(x0, area.left);
      const top = Math.max(y0, area.top);
      const right = Math.min(x0 + size.width, area.right);
      const bottom = Math.min(y0 + size.height, area.bottom);
      if (right <= left || bottom <= top) return { x: 0, y: 0, width: 0, height: 0 };
      return { x: left, y: top, width: right - left, height: bottom - top };
    }
    function headFraction() {
      const w = stage.clientWidth, h = stage.clientHeight;
      if (!w || !h) return 0.5;
      const size = fit(width, height, w, h);
      return (h - size.height * 0.8) / h;
    }
    function draw(dt: number, blink: number, yaw: number, pitch: number, open: number) {
      const w = stage.clientWidth, h = stage.clientHeight;
      if (!w || !h || !renderer) return;
      if (renderer.screen.width !== w || renderer.screen.height !== h) renderer.resize(w, h);
      const size = fit(width, height, w, h);
      model.scale.set(size.width / width);
      model.position.set((w - size.width) / 2, h - size.height);
      values = parameters(blink, yaw, pitch, open);
      model.update(dt * 1000);
      renderer.render(model);
    }
    draw(1 / 30, 0, 0, 0, 0);
    stage.after(view);
    return { draw, bounds, headFraction, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
