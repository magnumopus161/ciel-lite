import { invoke } from "@tauri-apps/api/core";
import { Recall } from "./recall-core";
import "./recall.css";

export function initRecall() {
  const session = new Recall();
  const get = <T extends HTMLElement = HTMLButtonElement>(name: string) =>
    document.getElementById("recall-" + name) as T;
  const dialog = document.querySelector<HTMLDialogElement>("#recall")!;
  const query = get<HTMLInputElement>("query");
  const list = get<HTMLUListElement>("list");
  const limit = get<HTMLSelectElement>("limit");
  const memory = document.querySelector("#memory-open")!;
  let timer: number | undefined;

  function render() {
    const state = session.state;
    get("open").textContent = "Screen Recall · " + state;
    memory.setAttribute("title", "Memory · Screen Recall " + state);
    memory.setAttribute("aria-label", "Memory · Screen Recall " + state);
    if (state !== "Active") window.clearInterval(timer);
    if (!dialog.open) return;
    get("toggle").textContent = { Off: "Enable Recall", Active: "Pause", Paused: "Resume" }[state];
    get("off").hidden = state === "Off";
    get("clear").disabled = !session.entries.length;
    const results = session.find(query.value);
    get("status").textContent = [state, results.length + " of " + session.entries.length + " entries", session.error].filter(Boolean).join(" · ");
    list.replaceChildren(...results.map(entry => {
      const row = document.createElement("li");
      const stamp = document.createElement("time");
      stamp.dateTime = new Date(entry.time).toISOString();
      stamp.textContent = new Date(entry.time).toLocaleString();
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "quiet";
      remove.textContent = "Delete";
      remove.setAttribute("aria-label", "Delete entry from " + stamp.textContent);
      remove.onclick = () => { session.remove(entry); render(); };
      const body = document.createElement("p");
      body.textContent = entry.text;
      row.append(stamp, remove, body);
      return row;
    }));
  }

  async function sample() {
    // Avoid recording the history viewer itself.
    if (dialog.open) return;
    await session.sample(() => invoke<string>("recall_read"));
    render();
  }

  get("toggle").onclick = () => {
    if (session.state === "Active") session.change("Paused");
    else {
      session.change("Active");
      timer = window.setInterval(sample, 30_000);
    }
    render();
  };
  get("off").onclick = () => { session.change("Off"); render(); };
  get("open").onclick = () => { dialog.showModal(); render(); };
  get("close").onclick = () => dialog.close();
  dialog.onclose = () => {
    list.replaceChildren();
    query.value = "";
  };
  // Keep private OCR queries out of browser history.
  query.oninput = render;
  limit.onchange = () => { session.resize(Number(limit.value)); render(); };
  get("clear").onclick = () => { session.remove(); render(); };
}
