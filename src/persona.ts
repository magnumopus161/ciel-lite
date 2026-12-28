// The "Character" dialog: edit character presets and pick the one in use.
import { invoke } from "@tauri-apps/api/core";

export type Persona = { name: string; prompt: string; speak_language: string };
type Personas = { active: number; list: Persona[] };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** `onChange` hears which character is in use, at start and after every save. */
export function initPersona(onError: (message: string) => void, onChange: (active: Persona) => void) {
  const dialog = $<HTMLDialogElement>("persona");
  const form = $<HTMLFormElement>("persona-form");
  const select = $<HTMLSelectElement>("persona-select");
  const name = $<HTMLInputElement>("persona-name");
  const prompt = $<HTMLTextAreaElement>("persona-prompt");
  const language = $<HTMLSelectElement>("persona-language");
  const remove = $<HTMLButtonElement>("persona-delete");
  const note = $("persona-note");
  // Edited freely in the dialog; only "Save" writes it back.
  let draft: Personas = { active: 0, list: [] };

  const current = () => draft.list[draft.active];

  function keepEdits() {
    Object.assign(current(), { name: name.value, prompt: prompt.value, speak_language: language.value });
  }

  function show() {
    select.replaceChildren(
      ...draft.list.map((persona, index) => new Option(persona.name || "(unnamed)", String(index))),
    );
    select.value = String(draft.active);
    name.value = current().name;
    prompt.value = current().prompt;
    language.value = current().speak_language;
    remove.disabled = draft.list.length < 2;
    note.textContent = "";
  }

  select.addEventListener("change", () => {
    keepEdits();
    draft.active = Number(select.value);
    show();
  });
  name.addEventListener("input", () => {
    select.options[draft.active].textContent = name.value || "(unnamed)";
  });
  $("persona-add").addEventListener("click", () => {
    keepEdits();
    draft.list.push({ name: "New character", prompt: "", speak_language: "" });
    draft.active = draft.list.length - 1;
    show();
    name.select();
  });
  remove.addEventListener("click", () => {
    draft.list.splice(draft.active, 1);
    draft.active = 0;
    show();
  });

  const load = async () => {
    draft = await invoke<Personas>("get_personas");
    onChange(current());
  };
  let openReq = 0;
  $("persona-open").addEventListener("click", async () => {
    if (dialog.open) return;
    const req = ++openReq;
    try {
      await load();
      if (req !== openReq || dialog.open) return;
      show();
      dialog.showModal();
    } catch (error) {
      onError(String(error));
    }
  });
  $("persona-cancel").addEventListener("click", () => dialog.close());
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    keepEdits();
    try {
      draft = await invoke<Personas>("set_personas", { personas: draft });
      onChange(current());
      dialog.close();
    } catch (error) {
      note.textContent = String(error);
    }
  });

  load().catch((error) => onError(String(error)));
}
