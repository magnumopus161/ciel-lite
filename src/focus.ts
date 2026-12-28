import { advance, initial, reset, restore, toggle } from "./focus-core";
import "./focus.css";

const key = "ciel.focus.v1";
const get = <T extends HTMLElement = HTMLElement>(name: string) =>
  document.getElementById("focus-" + name) as T;
const panel = get<HTMLDialogElement>("panel");
const form = get<HTMLFormElement>("form");
const title = get<HTMLInputElement>("task");
const calendar = get<HTMLDetailsElement>("calendar");
const reminderTime = get<HTMLInputElement>("clock");
let day: Date | null = null;
let month = new Date();

function reminder() {
  if (!day || !reminderTime.value) return null;
  const [h, m] = reminderTime.value.split(":").map(Number);
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
}
function renderCalendar() {
  const y = month.getFullYear(), m = month.getMonth();
  get("date").textContent = reminder()?.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) ?? "Reminder (optional)";
  get("month").textContent = month.toLocaleDateString("en-US", { month: "long", year: "numeric" });
  const grid = get("days");
  grid.replaceChildren();
  const today = new Date().toDateString();
  const count = new Date(y, m + 1, 0).getDate();
  for (let n = 1; n <= count; n++) {
    const date = new Date(y, m, n);
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = String(n);
    b.setAttribute("aria-label", date.toLocaleDateString("en-US", { dateStyle: "full" }));
    b.setAttribute("aria-pressed", String(date.toDateString() === day?.toDateString()));
    if (date.toDateString() === today) b.setAttribute("aria-current", "date");
    if (n === 1) b.style.gridColumnStart = String((date.getDay() + 6) % 7 + 1);
    b.onclick = () => { pick(date); reminderTime.focus(); };
    grid.append(b);
  }
}
function pick(date: Date | null) {
  day = date;
  month = date ?? new Date();
  reminderTime.required = !!date;
  if (!date) reminderTime.value = "";
  else if (!reminderTime.value) {
    const soon = new Date(Date.now() + 900000);
    reminderTime.value = soon.toDateString() === new Date().toDateString() ? soon.toTimeString().slice(0, 5) : "23:59";
  }
  renderCalendar();
}
for (const [id, delta] of [["prev", -1], ["next", 1]] as const) {
  get(id).onclick = () => {
    month = new Date(month.getFullYear(), month.getMonth() + delta, 1);
    renderCalendar();
  };
}
reminderTime.oninput = () => reminderTime.value && !day ? pick(new Date()) : renderCalendar();
reminderTime.oninvalid = () => { calendar.open = true; };
get("today").onclick = () => pick(new Date());
get("clear").onclick = () => { pick(null); calendar.open = false; };
calendar.ontoggle = () => {
  if (!calendar.open) return;
  renderCalendar();
  calendar.scrollIntoView({ block: "nearest" });
};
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
  const parent = Array.from(document.querySelectorAll("dialog[open]")).at(-1) ?? document.body;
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
  state.tasks.push({ title: title.value.trim(), done: false, due: reminder()?.getTime() ?? null });
  advance(state, Date.now());
  save();
  form.reset();
  pick(null);
  calendar.open = false;
  title.focus();
};
banner.querySelector("button")!.onclick = () => { state.notices.shift(); save(); };
render();
tick();
window.setInterval(tick, 1000);
document.addEventListener("visibilitychange", tick);
