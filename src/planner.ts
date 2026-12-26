import { Channel, invoke } from "@tauri-apps/api/core";
import type { createTools } from "./tools";
import { attempts, draft, execute, validate, type Plan, type Runner } from "./planner-core";
import "./planner.css";

export function initPlanner(tools: ReturnType<typeof createTools>, send: HTMLButtonElement,
  status: HTMLElement, currentChat: () => number, released: () => void) {
  const panel = document.createElement("dialog");
  panel.id = "planner";
  panel.setAttribute("aria-labelledby", "plan-title");
  panel.innerHTML = `
    <h1 id="plan-title">Task planner</h1>
    <div class="plan-body">
      <label>Goal<textarea id="plan-goal" maxlength="1500" rows="2"></textarea></label>
      <button id="plan-draft" class="border">Suggest steps</button>
      <ol></ol>
      <label>Remaining steps · one per line, 8 total<textarea id="plan-steps" rows="5"></textarea></label>
      <small></small>
    </div>
    <p role="status"></p>
    <div class="actions">
      <button id="plan-clear" class="quiet">Clear</button>
      <button id="plan-close" class="border">Close</button>
      <button id="plan-run">Approve &amp; run</button>
    </div>`;
  document.body.append(panel);
  const goal = panel.querySelector<HTMLTextAreaElement>("#plan-goal")!;
  const steps = panel.querySelector<HTMLTextAreaElement>("#plan-steps")!;
  const button = (id: string) => panel.querySelector<HTMLButtonElement>("#plan-" + id)!;
  const note = panel.querySelector("p")!;
  const card = document.getElementById("tool-card")!;
  const anchor = document.createComment("tool card");
  card.before(anchor);
  const key = "ciel.planner.v1";
  let plan: Plan | undefined;
  let busy = false;
  let stopped = false;
  let failure = "";

  function render() {
    const done = plan?.results.length ?? 0;
    const finished = !!plan && done === plan.steps.length;
    goal.readOnly = busy || !!done || !!plan?.tries;
    steps.readOnly = busy || finished;
    button("draft").disabled = goal.readOnly;
    button("close").disabled = button("clear").disabled = busy;
    button("run").disabled = !busy && (finished || plan?.tries === attempts);
    button("run").textContent = busy ? "Stop" : finished ? "Completed" :
      plan?.tries ? "Approve & retry" : done ? "Approve & resume" : "Approve & run";
    panel.querySelector("ol")!.replaceChildren(...(plan?.results ?? []).map((result, i) => {
      const item = document.createElement("li");
      item.textContent = "Done · " + plan!.steps[i] + "\n" + result;
      return item;
    }));
    panel.querySelector("small")!.textContent =
      (tools.enabled() ? "Each tool call needs your approval." : "Tools off. Enable in Features for tool access.") +
      " One plan saved locally across chats. Prior results go to the model with each step.";
    note.textContent = failure || (finished ? "All steps completed." : busy ?
      plan ? `Running step ${done + 1} of ${plan.steps.length} · attempt ${plan.tries}/${attempts}` : "Planning…" :
      plan?.tries ? `Paused · ${plan.tries}/${attempts} attempts used. Check for completed actions before retrying.` :
      "Review or edit the steps before approval.");
  }

  function save() {
    if (!plan) return;
    steps.value = plan.steps.slice(plan.results.length).join("\n");
    render();
    localStorage.setItem(key, JSON.stringify(plan));
  }

  function stop() {
    if (!busy || stopped) return;
    stopped = true;
    tools.hide();
    note.textContent = "Stopping…";
    void invoke("stop_chat").catch(error => { note.textContent = String(error); });
  }

  const run: Runner = async (prompt, allowTools) => {
    try {
      return await invoke<string>("chat", {
        messages: [{ role: "user", content: prompt }], chatId: currentChat(),
        automatic: false, planner: true, seeScreen: false, useTools: allowTools && tools.enabled(),
        onToken: new Channel<string>(), onTool: tools.channel(stop),
      });
    } finally {
      tools.hide();
    }
  };

  async function start(suggest: boolean) {
    if (busy || send.disabled) return;
    busy = send.disabled = true;
    stopped = false;
    failure = "";
    try {
      if (suggest) {
        const previous = plan;
        plan = undefined;
        render();
        try {
          const next = await draft(goal.value.trim(), run);
          if (!stopped) plan = next;
        } finally {
          plan ??= previous;
        }
        if (!stopped) save();
      } else {
        const results = plan?.results ?? [];
        const remaining = steps.value.split("\n").map(line => line.trim()).filter(Boolean);
        if (!remaining.length) throw new Error("Enter at least one step.");
        plan = validate({ goal: goal.value.trim(), results, tries: plan?.tries ?? 0,
          steps: [...(plan?.steps.slice(0, results.length) ?? []), ...remaining] });
        await execute(plan, run, save, () => stopped);
      }
    } catch (error) {
      if (!stopped) failure = String(error) + (plan?.tries ?
        ` · ${plan.tries}/${attempts} attempts used. Check for side effects.` : "");
    } finally {
      busy = send.disabled = false;
      status.textContent = "Ready";
      render();
      released();
    }
  }

  document.getElementById("planner-open")!.onclick = () => {
    if (send.disabled) {
      status.textContent = "Finish the current reply first";
      (document.getElementById("features") as HTMLDialogElement).close();
      return;
    }
    (document.getElementById("features") as HTMLDialogElement).close();
    panel.insertBefore(card, note);
    render();
    panel.showModal();
  };
  panel.oncancel = event => {
    if (busy) { event.preventDefault(); stop(); }
  };
  panel.onclose = () => anchor.after(card);
  button("close").onclick = () => panel.close();
  button("draft").onclick = () => void start(true);
  button("run").onclick = () => busy ? stop() : void start(false);
  button("clear").onclick = () => {
    try {
      localStorage.removeItem(key);
      plan = undefined;
      failure = goal.value = steps.value = "";
      render();
      goal.focus();
    } catch (error) { note.textContent = String(error); }
  };
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      plan = validate(JSON.parse(raw));
      goal.value = plan.goal;
      steps.value = plan.steps.slice(plan.results.length).join("\n");
    }
  } catch (error) { failure = "Cannot load saved plan. " + String(error); }
  return { busy: () => busy, stop };
}
