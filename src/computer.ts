import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  controlsState,
  formatActiveBar,
  formatActiveDetail,
  formatWindowOption,
  type Target,
} from "./computer-core";
import "./computer.css";

export function setupComputer(tools: HTMLInputElement, deny: () => void) {
  const panel = document.createElement("section");
  panel.className = "computer-panel";
  panel.setAttribute("aria-labelledby", "computer-heading");
  panel.dataset.active = "false";
  panel.innerHTML = `
    <div class="computer-head">
      <h3 class="computer-title" id="computer-heading">Windows control</h3>
      <span class="computer-badge" data-state="off" role="status">Off</span>
    </div>
    <p class="computer-note">Off by default. Turn on Tools, pick one window, and approve each action. Inspection shares visible labels with your model.</p>
    <label class="computer-field">Target window <select></select></label>
    <div class="computer-actions">
      <button type="button" class="border small" data-action="refresh">Refresh windows</button>
      <button type="button" class="small" data-action="enable">Enable for window</button>
      <button type="button" class="small computer-stop" data-action="stop">Stop control</button>
    </div>
    <p class="computer-detail" aria-live="polite"></p>`;
  tools.closest("label")!.after(panel);

  const badge = panel.querySelector<HTMLElement>(".computer-badge")!;
  const detail = panel.querySelector<HTMLElement>(".computer-detail")!;
  const picker = panel.querySelector("select")!;
  const refresh = panel.querySelector<HTMLButtonElement>('[data-action="refresh"]')!;
  const enable = panel.querySelector<HTMLButtonElement>('[data-action="enable"]')!;
  const stop = panel.querySelector<HTMLButtonElement>('[data-action="stop"]')!;

  // Mounted inside #chat so companion.ts keeps it inside the clickable overlay region.
  const bar = document.createElement("div");
  bar.className = "computer-bar";
  bar.setAttribute("role", "status");
  bar.hidden = true;
  bar.innerHTML = `
    <span class="computer-bar-dot" aria-hidden="true"></span>
    <span class="computer-bar-text"></span>
    <button type="button" class="computer-bar-stop">Stop</button>`;
  document.getElementById("active")?.after(bar);
  const barText = bar.querySelector<HTMLElement>(".computer-bar-text")!;
  const barStop = bar.querySelector<HTMLButtonElement>(".computer-bar-stop")!;

  let windows: Target[] = [];
  let revision = 0;
  let active = false;
  let busy = false;

  function setStatus(kind: "off" | "on" | "error", label: string, note = "") {
    badge.dataset.state = kind;
    badge.textContent = label;
    detail.textContent = note;
  }

  function sync() {
    panel.dataset.active = String(active);
    const state = controlsState({
      toolsEnabled: tools.checked,
      active,
      windowCount: windows.length,
      selectedIndex: picker.selectedIndex,
      busy,
    });
    refresh.disabled = state.refreshDisabled;
    picker.disabled = state.pickerDisabled;
    enable.disabled = state.enableDisabled;
    stop.disabled = state.stopDisabled;
    if (!active) {
      bar.hidden = true;
      barText.textContent = "";
    }
  }

  function resetOptions(list: Target[]) {
    windows = list;
    const placeholder = new Option(list.length ? "Choose a window…" : "No eligible windows");
    picker.replaceChildren(placeholder, ...list.map((w) => new Option(formatWindowOption(w))));
  }

  async function disable(reason = "", alreadyCleared = false) {
    const current = ++revision;
    deny();
    active = false;
    busy = false;
    bar.hidden = true;
    barText.textContent = "";
    setStatus("off", alreadyCleared ? "Off" : "Stopping…", reason);
    sync();
    try {
      await invoke<boolean>("computer_select", { target: null });
      if (current !== revision) return;
      setStatus("off", "Off", reason);
    } catch (error) {
      if (current !== revision) return;
      setStatus("error", "Error", `Stop failed: ${String(error)}`);
    }
    sync();
  }

  refresh.onclick = async () => {
    const current = ++revision;
    busy = true;
    sync();
    try {
      const list = await invoke<Target[]>("computer_windows");
      if (current !== revision) return;
      resetOptions(list);
      setStatus("off", "Off", list.length ? "" : "No eligible windows found.");
    } catch (error) {
      if (current !== revision) return;
      setStatus("error", "Error", String(error));
    } finally {
      if (current === revision) {
        busy = false;
        sync();
      }
    }
  };

  enable.onclick = async () => {
    const target = windows[picker.selectedIndex - 1];
    if (!target || !tools.checked) return;
    const current = ++revision;
    busy = true;
    sync();
    try {
      const globalHotkey = await invoke<boolean>("computer_select", { target });
      if (current !== revision) return;
      if (!tools.checked) {
        void disable("Stopped because Tools was turned off.");
        return;
      }
      active = true;
      barText.textContent = formatActiveBar(target);
      bar.hidden = false;
      setStatus("on", "On", formatActiveDetail(target, globalHotkey));
    } catch (error) {
      if (current !== revision) return;
      active = false;
      setStatus("error", "Error", String(error));
    } finally {
      if (current === revision) {
        busy = false;
        sync();
      }
    }
  };

  picker.onchange = sync;
  stop.onclick = () => void disable("Stopped manually.");
  barStop.onclick = () => void disable("Stopped manually.");
  tools.addEventListener("change", () => {
    if (!tools.checked && (active || busy)) void disable("Stopped because Tools was turned off.");
    sync();
  });
  window.addEventListener(
    "keydown",
    (event) => {
      if (active && event.key === "Escape") void disable("Stopped with Esc.");
    },
    true,
  );
  void listen<string>("computer-stopped", () => {
    void disable("Stopped by global hotkey (Ctrl+Alt+Backspace).", true);
  });

  resetOptions([]);
  void disable();
  sync();
}
