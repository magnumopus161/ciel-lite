// Saved conversations: start a new one, reopen or delete an old one.
import { invoke } from "@tauri-apps/api/core";

type Chat = { id: number; title: string; updated_at: number; exchanges: number };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const time = (seconds: number) =>
  new Date(seconds * 1000).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" });

/** The conversation new messages belong to; 0 holds what was said before there were several. */
export const currentChat = () => Number(localStorage.getItem("chat")) || 0;

export function initChats(host: { busy(): boolean; reload(): void }) {
  const dialog = $<HTMLDialogElement>("chats");
  const list = $<HTMLUListElement>("chats-list");
  const note = $("chats-note");

  function open(id: number) {
    if (host.busy()) {
      note.textContent = "A reply is in progress, switch when it is done.";
      return;
    }
    localStorage.setItem("chat", String(id));
    host.reload();
    dialog.close();
  }

  function button(label: string, name: string, onClick: (self: HTMLButtonElement) => void) {
    const element = document.createElement("button");
    element.type = "button";
    element.className = "border small";
    element.textContent = label;
    element.setAttribute("aria-label", name);
    element.addEventListener("click", () => onClick(element));
    return element;
  }

  function row(chat: Chat) {
    const item = document.createElement("li");
    const heading = document.createElement("strong");
    heading.textContent = chat.title + (chat.id === currentChat() ? " (open)" : "");
    const detail = document.createElement("p");
    detail.textContent = `${time(chat.updated_at)} · ${chat.exchanges} exchanges`;
    const remove = button("Delete", `Delete ${chat.title}`, async (self) => {
      // Deleting takes a second click.
      if (!self.dataset.armed) {
        self.dataset.armed = "true";
        self.textContent = "Press again to delete";
        return;
      }
      if (host.busy()) {
        note.textContent = "A reply is in progress, delete when it is done.";
        return;
      }
      try {
        await invoke("memory_delete_chat", { chat: chat.id });
        if (chat.id === currentChat()) host.reload();
        await render();
      } catch (error) {
        note.textContent = String(error);
      }
    });
    item.append(heading, detail, button("Open", `Open ${chat.title}`, () => open(chat.id)), remove);
    return item;
  }

  async function render() {
    try {
      const chats = await invoke<Chat[]>("memory_chats");
      list.replaceChildren(...chats.map(row));
      note.textContent = chats.length ? "" : "No saved conversations yet.";
    } catch (error) {
      note.textContent = String(error);
    }
  }

  $("chats-open").addEventListener("click", () => {
    dialog.showModal();
    void render();
  });
  $("chats-new").addEventListener("click", () => open(Date.now()));
  $("chats-close").addEventListener("click", () => dialog.close());
}
