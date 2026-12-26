export type Task = { title: string; done: boolean; due: number | null };
export function initial() {
  return { rest: false, remaining: 1500000, end: 0, tasks: [] as Task[], notices: [] as string[] };
}
type State = ReturnType<typeof initial>;

export function restore(raw: string | null): State {
  if (!raw) return initial();
  const s = JSON.parse(raw);
  if (typeof s?.rest !== "boolean" || !Number.isFinite(s.remaining) || s.remaining < 0 ||
      !Number.isFinite(s.end) || !Array.isArray(s.tasks) ||
      !s.tasks.every((t: Task) => typeof t?.title === "string" && typeof t.done === "boolean" &&
        (t.due === null || (Number.isFinite(t.due) && Math.abs(t.due) <= 8.64e15))) ||
      !Array.isArray(s.notices) || !s.notices.every((n: unknown) => typeof n === "string")) {
    throw new Error("Invalid focus data");
  }
  return s;
}

export function reset(s: State) {
  s.end = 0;
  s.remaining = (s.rest ? 5 : 25) * 60000;
}

export function toggle(s: State, now: number) {
  if (s.end) {
    s.remaining = Math.max(0, s.end - now);
    s.end = 0;
  } else s.end = now + s.remaining;
}

export function advance(s: State, now: number) {
  const count = s.notices.length;
  if (s.end && now >= s.end) {
    s.notices.push(s.rest ? "Break over. Ready to focus?" : "Focus complete. Take a five-minute break.");
    s.rest = !s.rest;
    reset(s);
  }
  for (const task of s.tasks) {
    if (task.due !== null && task.due <= now) {
      if (!task.done) s.notices.push("Reminder: " + task.title);
      task.due = null;
    }
  }
  return count !== s.notices.length;
}
