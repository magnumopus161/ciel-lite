import { invoke } from "@tauri-apps/api/core";

type Target = { hwnd: number; pid: number; exe: string; title: string };

export function setupComputer(tools: HTMLInputElement, deny: () => void) {
  const panel = document.createElement("fieldset");
  panel.innerHTML = `
    <legend>Windows control</legend>
    <p>Enable Tools, then choose a window. Each action needs approval. Inspection shares visible labels with your model.</p>
    <button type="button" class="border">Refresh windows</button>
    <label>Target window <select style="width:100%;max-width:100%"></select></label>
    <button type="button">Enable for this window</button>
    <p role="status">Off</p>
    <button type="button" class="border">Stop control (Esc)</button>`;
  panel.style.cssText = "min-width:0;border:1px solid currentColor;border-radius:10px;overflow-wrap:anywhere";
  tools.closest("label")!.after(panel);
  const [refresh, enable, stop] = Array.from(panel.querySelectorAll("button"));
  const picker = panel.querySelector("select")!;
  const state = panel.querySelector<HTMLElement>('[role="status"]')!;
  let windows: Target[] = [];
  let revision = 0;
  let active = false;

  function sync() {
    refresh.disabled = !tools.checked || active;
    picker.disabled = refresh.disabled || !windows.length;
    enable.disabled = picker.disabled || picker.selectedIndex < 1;
    stop.disabled = !active;
  }

  async function disable() {
    const current = ++revision;
    deny();
    state.textContent = "Stopping…";
    try {
      await invoke("computer_select", { target: null });
      if (current !== revision) return;
      active = false;
      state.textContent = "Off";
    } catch (error) {
      state.textContent = "Stop failed. " + String(error);
    }
    sync();
  }

  refresh.onclick = async () => {
    const current = ++revision;
    try {
      const list = await invoke<Target[]>("computer_windows");
      if (current !== revision) return;
      windows = list;
      picker.replaceChildren(new Option("Choose a window"), ...list.map(
        w => new Option(`${w.exe} (${w.pid}) — ${w.title}`)
      ));
      state.textContent = list.length ? "Off" : "Off · No eligible windows";
      sync();
    } catch (error) {
      state.textContent = String(error);
    }
  };
  enable.onclick = async () => {
    const target = windows[picker.selectedIndex - 1];
    if (!target || !tools.checked) return;
    const current = ++revision;
    active = true;
    sync();
    try {
      await invoke("computer_select", { target });
      if (current === revision) state.textContent = "On · " + target.exe + " · Press Esc in Ciel to stop";
    } catch (error) {
      if (current !== revision) return;
      active = false;
      state.textContent = "Off · " + String(error);
      sync();
    }
  };
  picker.onchange = sync;
  stop.onclick = disable;
  tools.addEventListener("change", () => {
    if (!tools.checked) void disable();
    sync();
  });
  window.addEventListener("keydown", event => {
    if (active && event.key === "Escape") void disable();
  }, true);
  void disable();
  sync();
}
