// Stored API keys stay in Rust; the form only knows whether there is one.
const field = (form: HTMLFormElement, name: string) => form.elements.namedItem(name) as HTMLInputElement;

export function showKey(form: HTMLFormElement, name: string, stored: boolean) {
  field(form, name).value = "";
  field(form, name).placeholder = stored ? "Saved, leave empty to keep" : "";
  field(form, `${name}_clear`).checked = false;
  document.getElementById(`${name}_clear`)!.hidden = !stored;
}

/** The keys among `names` that the user asked to delete. */
export function clearedKeys(form: HTMLFormElement, names: string[]) {
  return names.filter((name) => field(form, `${name}_clear`).checked);
}
