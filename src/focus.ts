import { advance, initial, reset, restore, toggle } from "./focus-core";
import "./focus.css";

const key = "ciel.focus.v1";
const get = <T extends HTMLElement = HTMLElement>(name: string) =>
  document.getElementById("focus-" + name) as T;
const panel = get<HTMLDialogElement>("panel");
const form = get<HTMLFormElement>("form");
const title = get<HTMLInputElement>("task");
const due = get<HTMLInputElement>("due");
const banner = get("alert");
const run = get("toggle");
let state = initial();
let writable = true;
try {
  state = restore(localStorage.getItem(key));
} catch {
  writable = false;
  state.notices.push("Could not load Focus. Changes are temporary.");
}

function placeBanner() {
  const parent = document.querySelector("dialog[open]") ?? document.body;
  if (banner.parentElement !== parent) parent.append(banner);
}
new MutationObserver(placeBanner).observe(document.body, {
  attributes: true, subtree: true, attributeFilter: ["open"],
});

function clock(now: number) {
  const seconds = Math.max(0, Math.ceil((state.end ? state.end - now : state.remaining) / 1000));
  get("time").textContent = [Math.floor(seconds / 60), seconds % 60]
    .map(n => String(n).padStart(2, "0")).join(":");
}

function render() {
  get("phase").textContent = state.rest ? "Short break" : "Focus session";
  run.textContent = state.end ? "Pause" : state.remaining < (state.rest ? 5 : 25) * 60000 ? "Resume" : "Start";
  clock(Date.now());
  banner.hidden = !state.notices.length;
  banner.querySelector("span")!.textContent = state.notices[0] ?? "";
  const left = state.tasks.filter(t => !t.done).length;
  get("count").textContent = "Tasks · " + left + " remaining";
  get("list").replaceChildren(...state.tasks.map((task, index) => {
    const item = document.createElement("li");
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = task.done;
    box.onchange = () => {
      task.done = box.checked;
      if (task.done) task.due = null;
      save();
      get("list").querySelectorAll("input")[index]?.focus();
    };
    label.append(box, task.title);
    if (task.due !== null) {
      const time = document.createElement("time");
      time.dateTime = new Date(task.due).toISOString();
      time.textContent = new Date(task.due).toLocaleString();
      label.append(time);
    }
    const remove = document.createElement("button");
    remove.className = "quiet";
    remove.textContent = "Delete";
    remove.setAttribute("aria-label", "Delete " + task.title);
    remove.onclick = () => {
      state.tasks.splice(index, 1);
      save();
      (get("list").querySelectorAll("button")[Math.min(index, state.tasks.length - 1)] ?? title).focus();
    };
    item.append(label, remove);
    return item;
  }));
}

function save() {
  if (writable) {
    try {
      localStorage.setItem(key, JSON.stringify(state));
    } catch {
      writable = false;
      state.notices.unshift("Could not save Focus. Changes are temporary.");
    }
  }
  render();
}

function tick() {
  const now = Date.now();
  if (advance(state, now)) save();
  else if (panel.open && state.end) clock(now);
}
get("open").onclick = () => {
  (document.getElementById("features") as HTMLDialogElement).close();
  tick();
  clock(Date.now());
  panel.showModal();
};
get("close").onclick = () => panel.close();
run.onclick = () => {
  const now = Date.now();
  const expired = state.end && now >= state.end;
  advance(state, now);
  if (!expired) toggle(state, now);
  save();
};
get("reset").onclick = () => { reset(state); save(); };
get("skip").onclick = () => { state.rest = !state.rest; reset(state); save(); };
form.onsubmit = event => {
  event.preventDefault();
  state.tasks.push({ title: title.value.trim(), done: false, due: due.value ? new Date(due.value).getTime() : null });
  advance(state, Date.now());
  save();
  form.reset();
  title.focus();
};
banner.querySelector("button")!.onclick = () => { state.notices.shift(); save(); };
render();
tick();
window.setInterval(tick, 1000);
document.addEventListener("visibilitychange", tick);
