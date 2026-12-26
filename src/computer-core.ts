// Pure helpers for Windows control UI state and labels; importable from `node --test`.

export type Target = { hwnd: number; pid: number; exe: string; title: string };

export type ControlsInput = {
  toolsEnabled: boolean;
  active: boolean;
  windowCount: number;
  selectedIndex: number;
  busy: boolean;
};

export type ControlsState = {
  refreshDisabled: boolean;
  pickerDisabled: boolean;
  enableDisabled: boolean;
  stopDisabled: boolean;
};

export function formatWindowOption(target: Target): string {
  return `${target.exe} (${target.pid}) — ${target.title}`;
}

export function formatActiveBar(target: Target): string {
  return `Controlling ${target.exe} — ${target.title}`;
}

export function formatActiveDetail(target: Target, globalHotkey: boolean): string {
  const stopHint = globalHotkey
    ? "Press Ctrl+Alt+Backspace anywhere or Esc in Ciel to stop."
    : "Press Esc in Ciel or click Stop to halt. Global hotkey unavailable.";
  return `Target: ${target.exe} (PID ${target.pid}) — ${target.title}. ${stopHint}`;
}

export function controlsState(input: ControlsInput): ControlsState {
  const refreshDisabled = !input.toolsEnabled || input.active || input.busy;
  const pickerDisabled = refreshDisabled || input.windowCount === 0;
  const enableDisabled = pickerDisabled || input.selectedIndex < 1;
  const stopDisabled = !input.active;
  return { refreshDisabled, pickerDisabled, enableDisabled, stopDisabled };
}
