// The "MCP servers" dialog: edit mcp.json and see which tools came up.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function initMcp(onError: (message: string) => void) {
  const dialog = $<HTMLDialogElement>("mcp");
  const source = $<HTMLTextAreaElement>("mcp-source");
  const save = $<HTMLButtonElement>("mcp-save");
  const note = $("mcp-note");

  void listen<string>("mcp-error", (event) => onError(`MCP: ${event.payload}`));
  let openReq = 0;
  $("mcp-open").addEventListener("click", async () => {
    if (dialog.open) return;
    const req = ++openReq;
    try {
      const text = await invoke<string>("get_mcp_config");
      if (req !== openReq || dialog.open) return;
      source.value = text;
      note.textContent = "";
      dialog.showModal();
    } catch (error) {
      onError(String(error));
    }
  });
  $("mcp-close").addEventListener("click", () => dialog.close());
  save.addEventListener("click", async () => {
    save.disabled = true;
    note.textContent = "Starting the servers…";
    try {
      const found = await invoke<string[]>("set_mcp_config", { source: source.value });
      note.textContent = found.join("\n") || "Saved. No servers.";
    } catch (error) {
      note.textContent = String(error);
    } finally {
      save.disabled = false;
    }
  });
}
