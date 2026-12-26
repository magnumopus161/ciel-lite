// Lets the assistant see through the camera: one still goes with each message you send.

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const WIDTH = 640;

export function initCamera(onError: (message: string) => void) {
  const toggle = $<HTMLInputElement>("camera");
  const preview = $<HTMLVideoElement>("camera-preview");
  let session = 0; // bumped on every switch, so a slow start is dropped

  function stop() {
    session++;
    (preview.srcObject as MediaStream | null)?.getTracks().forEach((track) => track.stop());
    preview.srcObject = null;
    preview.hidden = true;
  }

  async function apply() {
    stop();
    if (!toggle.checked) return;
    const mine = session;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: WIDTH } });
      if (mine !== session) return stream.getTracks().forEach((track) => track.stop());
      preview.srcObject = stream;
      preview.hidden = false;
      await preview.play();
    } catch (error) {
      if (mine !== session) return;
      stop();
      toggle.checked = false;
      onError(`Không dùng được camera: ${error}`);
    }
  }

  // Off on every start, and the preview shows whenever it is on.
  toggle.checked = false;
  toggle.addEventListener("change", apply);

  /** A JPEG data URL of what the camera sees now, or null when it is off. */
  function frame(): string | null {
    if (!toggle.checked || !preview.videoWidth) return null;
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(WIDTH, preview.videoWidth);
    canvas.height = Math.round((preview.videoHeight * canvas.width) / preview.videoWidth);
    canvas.getContext("2d")!.drawImage(preview, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.75);
  }

  return { frame };
}
