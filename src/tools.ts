// Approval card for tool calls the backend is holding. Only these buttons can approve one.
import { Channel, invoke } from "@tauri-apps/api/core";
import { setupComputer } from "./computer";

type ToolRequest = { id: number; kind: "open_url" | "read_file" | "mcp" | "windows_ui"; detail: string };

const MAX_FILE_BYTES = 100_000; // same limit as tools.rs
const APPROVE_DELAY_MS = 600; // the card appears on its own, so ignore a click already under way

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function createTools(status: HTMLElement, onWait: () => void) {
  const toggle = $<HTMLInputElement>("use-tools");
  const card = $("tool-card");
  const title = $("tool-title");
  const detail = $("tool-detail");
  const problem = $("tool-problem");
  const approve = $<HTMLButtonElement>("tool-approve");
  const deny = $<HTMLButtonElement>("tool-deny");
  const picker = $<HTMLInputElement>("tool-file");
  let pending: ToolRequest | undefined;
  let onDenied: (() => void) | undefined;
  let generation = 0;
  setupComputer(toggle, () => {
    if (pending?.kind === "windows_ui") void resolve(false);
  });

  function hide() {
    generation++;
    onDenied = undefined;
    pending = undefined;
    card.hidden = true;
  }

  async function resolve(approved: boolean, file?: { name: string; content: string }) {
    if (!pending) return;
    const { id } = pending;
    pending = undefined;
    card.hidden = true;
    if (!approved) onDenied?.();
    status.textContent = "Replying";
    try {
      await invoke("resolve_tool", { id, approved, file });
    } catch (error) {
      status.textContent = String(error);
    }
  }

  function show(request: ToolRequest) {
    pending = request;
    // Tools were switched off while the model was still answering.
    if (!toggle.checked) return void resolve(false);
    const [heading, action] = {
      read_file: ["The assistant wants to read a file", "Choose file and send"],
      open_url: ["The assistant wants to open a web page", "Open this page"],
      mcp: ["The assistant wants to use an MCP tool", "Allow"],
      windows_ui: ["Review Windows action", "Allow once"],
    }[request.kind];
    title.textContent = heading;
    detail.textContent = request.detail;
    problem.textContent = "";
    approve.textContent = action;
    approve.disabled = true;
    setTimeout(() => {
      if (pending === request) approve.disabled = false;
    }, APPROVE_DELAY_MS);
    card.hidden = false;
    status.textContent = "Waiting for your approval";
    onWait();
    deny.focus();
  }

  approve.addEventListener("click", () => {
    if (pending?.kind !== "read_file") return void resolve(true);
    picker.value = "";
    picker.click();
  });
  deny.addEventListener("click", () => void resolve(false));
  toggle.addEventListener("change", () => {
    if (!toggle.checked) void resolve(false);
  });
  picker.addEventListener("change", async () => {
    const file = picker.files?.[0];
    const request = pending;
    if (!file || request?.kind !== "read_file") return;
    try {
      if (file.size > MAX_FILE_BYTES) throw new Error("The file is larger than 100 KB.");
      const content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (pending === request) await resolve(true, { name: file.name, content });
    } catch (error) {
      problem.textContent =
        error instanceof TypeError ? "The file is not UTF-8 text." : (error as Error).message;
    }
  });

  return {
    hide,
    enabled: () => toggle.checked,
    channel(denied?: () => void) {
      const ticket = ++generation;
      onDenied = denied;
      const channel = new Channel<ToolRequest>();
      channel.onmessage = request => {
        if (ticket === generation) show(request);
      };
      return channel;
    },
  };
}
