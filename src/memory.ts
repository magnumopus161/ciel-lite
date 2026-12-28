// The "Memory" dialog: see, search and delete what is remembered.
import { invoke } from "@tauri-apps/api/core";

type Exchange = { id: number; user: string; reply: string; created_at: number };
type Summary = { session: number; text: string };
type Listing = { summaries: Summary[]; exchanges: Exchange[] };

const PAGE = 50;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const time = (ms: number) => new Date(ms).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "short" });

export function initMemory(onChanged: () => void) {
  initProfile();
  const dialog = $<HTMLDialogElement>("memory");
  const search = $<HTMLInputElement>("memory-search");
  const list = $<HTMLUListElement>("memory-list");
  const note = $("memory-note");
  const more = $<HTMLButtonElement>("memory-more");
  const clear = $<HTMLButtonElement>("memory-clear");
  let limit = PAGE;
  let latest = 0;

  function disarm() {
    delete clear.dataset.armed;
    clear.textContent = "Delete all";
  }

  async function remove(command: string, args: Record<string, unknown>) {
    try {
      await invoke(command, args);
      onChanged();
      await render();
      search.focus();
    } catch (error) {
      note.textContent = String(error);
    }
  }

  function row(title: string, text: string, onDelete: () => void) {
    const item = document.createElement("li");
    const heading = document.createElement("strong");
    heading.textContent = title;
    const body = document.createElement("p");
    body.textContent = text;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Delete";
    button.className = "border small";
    button.setAttribute("aria-label", `Delete ${title}: ${text.slice(0, 40)}`);
    button.addEventListener("click", onDelete);
    item.append(heading, body, button);
    return item;
  }

  async function render() {
    const request = ++latest;
    try {
      const found = await invoke<Listing>("memory_list", { query: search.value, limit });
      if (request !== latest) return; // a newer search is on its way
      list.replaceChildren(
        ...found.summaries.map((s) =>
          row(`Session summary ${time(s.session)}`, s.text, () =>
            remove("memory_delete_summary", { session: s.session }),
          ),
        ),
        ...found.exchanges.map((e) =>
          row(`Exchange ${time(e.created_at * 1000)}`, `You: ${e.user}\nReply: ${e.reply}`, () =>
            remove("memory_delete", { id: e.id }),
          ),
        ),
      );
      note.textContent = list.childElementCount ? "" : "Nothing is remembered.";
      more.hidden = found.exchanges.length < limit;
    } catch (error) {
      note.textContent = String(error);
    }
  }

  $("memory-open").addEventListener("click", () => {
    limit = PAGE;
    search.value = "";
    disarm();
    dialog.showModal();
    void render();
  });
  search.addEventListener("input", () => {
    limit = PAGE;
    void render();
  });
  more.addEventListener("click", () => {
    limit += PAGE;
    void render();
  });
  // Deleting everything takes a second click.
  clear.addEventListener("click", () => {
    if (!clear.dataset.armed) {
      clear.dataset.armed = "true";
      clear.textContent = "Press again to delete everything";
      return;
    }
    disarm();
    void remove("memory_clear", {});
  });
  clear.addEventListener("blur", disarm);
  $("memory-close").addEventListener("click", () => dialog.close());
}

function initProfile() {
  const dialog = $<HTMLDialogElement>("profile");
  const form = $<HTMLFormElement>("profile-form");
  const fields = form.querySelector("fieldset")!;
  const save = $<HTMLButtonElement>("profile-save");
  const cancel = $<HTMLButtonElement>("profile-cancel");
  const remove = $<HTMLButtonElement>("profile-delete");
  const status = $("profile-status");
  let request = 0;

  function lock(locked: boolean) {
    fields.disabled = save.disabled = locked;
  }

  function disarm() {
    delete remove.dataset.armed;
    remove.textContent = "Delete profile";
  }

  $("profile-open").addEventListener("click", async () => {
    const current = ++request;
    form.reset();
    disarm();
    lock(true);
    status.textContent = "Loading…";
    dialog.showModal();
    try {
      const profile = await invoke<Record<string, string>>("memory_profile");
      if (current !== request || !dialog.open) return;
      form.querySelectorAll("textarea").forEach(field => field.value = profile[field.name] ?? "");
      status.textContent = "";
      lock(false);
      form.querySelector("textarea")!.focus();
    } catch (error) {
      if (current === request) status.textContent = String(error);
    }
  });

  async function persist(deleting: boolean) {
    if (fields.disabled) return;
    const profile: Record<string, string> = {};
    form.querySelectorAll("textarea").forEach(field => {
      profile[field.name] = deleting ? "" : field.value;
    });
    lock(true);
    cancel.disabled = true;
    status.textContent = "Saving…";
    try {
      await invoke("memory_save_profile", { profile });
      dialog.close();
    } catch (error) {
      status.textContent = String(error);
    } finally {
      cancel.disabled = false;
      lock(false);
    }
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    void persist(false);
  });
  remove.addEventListener("click", () => {
    if (remove.dataset.armed) {
      disarm();
      return void persist(true);
    }
    remove.dataset.armed = "true";
    remove.textContent = "Press again to delete profile";
  });
  remove.addEventListener("blur", disarm);
  dialog.addEventListener("close", disarm);
  dialog.addEventListener("cancel", event => {
    if (cancel.disabled) event.preventDefault();
  });
  cancel.addEventListener("click", () => dialog.close());
}
