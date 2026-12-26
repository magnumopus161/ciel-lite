import { test } from "node:test";
import assert from "node:assert/strict";
import {
  controlsState,
  formatActiveBar,
  formatActiveDetail,
  formatWindowOption,
  type Target,
} from "../src/computer-core.ts";

const sample: Target = {
  hwnd: 42,
  pid: 1234,
  exe: "notepad.exe",
  title: "Draft.txt - Notepad",
};

test("control states follow tools, selection, active and busy flags", () => {
  assert.deepEqual(
    controlsState({
      toolsEnabled: false,
      active: false,
      windowCount: 0,
      selectedIndex: 0,
      busy: false,
    }),
    { refreshDisabled: true, pickerDisabled: true, enableDisabled: true, stopDisabled: true },
  );

  assert.deepEqual(
    controlsState({
      toolsEnabled: true,
      active: false,
      windowCount: 0,
      selectedIndex: 0,
      busy: false,
    }),
    { refreshDisabled: false, pickerDisabled: true, enableDisabled: true, stopDisabled: true },
  );

  assert.deepEqual(
    controlsState({
      toolsEnabled: true,
      active: false,
      windowCount: 2,
      selectedIndex: 0,
      busy: false,
    }),
    { refreshDisabled: false, pickerDisabled: false, enableDisabled: true, stopDisabled: true },
  );

  assert.deepEqual(
    controlsState({
      toolsEnabled: true,
      active: false,
      windowCount: 2,
      selectedIndex: 1,
      busy: false,
    }),
    { refreshDisabled: false, pickerDisabled: false, enableDisabled: false, stopDisabled: true },
  );

  assert.deepEqual(
    controlsState({
      toolsEnabled: true,
      active: true,
      windowCount: 2,
      selectedIndex: 1,
      busy: false,
    }),
    { refreshDisabled: true, pickerDisabled: true, enableDisabled: true, stopDisabled: false },
  );

  assert.deepEqual(
    controlsState({
      toolsEnabled: true,
      active: false,
      windowCount: 2,
      selectedIndex: 1,
      busy: true,
    }),
    { refreshDisabled: true, pickerDisabled: true, enableDisabled: true, stopDisabled: true },
  );
});

test("labels format exe, pid, title and hotkey fallback", () => {
  assert.equal(formatWindowOption(sample), "notepad.exe (1234) — Draft.txt - Notepad");
  assert.equal(formatActiveBar(sample), "Controlling notepad.exe — Draft.txt - Notepad");

  const withHotkey = formatActiveDetail(sample, true);
  assert.match(withHotkey, /notepad\.exe/);
  assert.match(withHotkey, /PID 1234/);
  assert.match(withHotkey, /Ctrl\+Alt\+Backspace/);

  const withoutHotkey = formatActiveDetail(sample, false);
  assert.match(withoutHotkey, /Global hotkey unavailable/);
  assert.match(withoutHotkey, /Esc in Ciel/);
});
