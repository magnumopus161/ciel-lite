// The window is moved by pulling the character; a press without movement stays a click.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { touchZone, type Rect } from "./zone";

const SLACK_PX = 4;

export function initDrag(stage: HTMLElement, avatar: { bounds(): Rect }) {
  let from: PointerEvent | null = null;
  stage.addEventListener("pointerdown", (event) => {
    const onCharacter = touchZone(avatar.bounds(), event.clientX, event.clientY);
    from = event.button === 0 && onCharacter ? event : null;
  });
  stage.addEventListener("pointermove", (event) => {
    if (!from || Math.hypot(event.clientX - from.clientX, event.clientY - from.clientY) <= SLACK_PX) return;
    from = null;
    // From here the system moves the window, and no click follows.
    void getCurrentWindow().startDragging();
  });
  stage.addEventListener("pointerup", () => (from = null));
}
