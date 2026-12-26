import { invoke } from "@tauri-apps/api/core";
import "./live-chat.css";

type Item = { id: string; author: string; body: string };
type Inbox = { serial: number; destination: string; connected: boolean; status: string; messages: Item[] };

const dialog = document.createElement("dialog");
dialog.id = "live";
dialog.setAttribute("aria-labelledby", "live-title");
// Only static markup. Provider data is assigned exclusively through textContent.
dialog.innerHTML = `
  <div class="live-bar"><h1 id="live-title">Live chat</h1><button class="border" id="live-close">Close</button></div>
  <div class="live-scroll">
    <form>
      <fieldset><legend>Service</legend>
        <label><input type="radio" name="service" value="twitch" checked> Twitch</label>
        <label><input type="radio" name="service" value="discord"> Discord</label>
      </fieldset>
      <label><span id="live-label"></span><input name="channel" required maxlength="25" spellcheck="false"></label>
      <label>Access token<input name="token" type="password" autocomplete="off" placeholder="Leave blank to reuse saved token"></label>
      <p id="live-help"></p>
      <p>Validated tokens are encrypted on this Windows account.</p>
      <button>Connect</button>
    </form>
    <div class="live-bar"><strong role="status"></strong><button class="border" id="live-stop" hidden>Disconnect</button></div>
    <p role="alert"></p>
    <section hidden>
      <p>External messages stay here. Only replies you approve are sent.</p>
      <div id="live-compose" hidden>
        <blockquote></blockquote>
        <label>Your reply<input id="live-body" maxlength="380" autocomplete="off"></label>
        <button id="live-send">Approve and send</button> <button class="border" id="live-cancel">Cancel</button>
      </div>
      <h2>Recent messages</h2>
      <div id="live-list"></div>
    </section>
  </div>`;
document.body.append(dialog);
const get = <T extends HTMLElement = HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
const form = get<HTMLFormElement>("form");
const channel = get<HTMLInputElement>("[name=channel]");
const token = get<HTMLInputElement>("[name=token]");
const draft = get<HTMLInputElement>("#live-body");
const send = get<HTMLButtonElement>("#live-send");
const error = get("[role=alert]");
const list = get("#live-list");
const stop = get("#live-stop");
const compose = get("#live-compose");
const service = () => get<HTMLInputElement>("[name=service]:checked").value;
let selected: { serial: number; id: string } | undefined;
let pending = false;
let revision = 0;
let timer: number;

function explain() {
  const twitch = service() === "twitch";
  get("#live-label").textContent = twitch ? "Channel login (without #)" : "Channel ID";
  get("#live-help").textContent = twitch
    ? "Use a user token with chat:read and chat:edit, without oauth:."
    : "Use a bot token with Message Content enabled and View Channel, Read Message History and Send Messages permissions. Loads up to 50 recent messages.";
  channel.value = token.value = "";
}
form.querySelector("fieldset")!.onchange = explain;
explain();

function clearReply() {
  selected = undefined;
  compose.hidden = true;
  draft.value = "";
}
function render(state: Inbox) {
  const active = state.connected || state.status === "Connecting…";
  form.hidden = active;
  stop.hidden = !active;
  get("section").hidden = !state.connected;
  get("[role=status]").textContent = active
    ? `${state.destination} · ${state.status}`
    : state.status || "Disconnected";
  if (!state.connected || selected?.serial !== state.serial || !state.messages.some(m => m.id === selected?.id)) clearReply();
  const key = JSON.stringify([state.serial, state.messages.map(m => m.id)]);
  if (list.dataset.key === key) return;
  list.dataset.key = key;
  list.replaceChildren();
  if (!state.messages.length) list.textContent = "Waiting for messages…";
  for (const m of state.messages.reverse()) {
    const row = document.createElement("article");
    const author = document.createElement("strong");
    author.textContent = m.author;
    const text = document.createElement("p");
    text.textContent = m.body;
    const button = document.createElement("button");
    button.className = "border";
    button.textContent = "Reply";
    button.onclick = () => {
      if (selected && draft.value && selected.id !== m.id) {
        error.textContent = "Cancel your current reply before switching messages.";
        return;
      }
      selected = { serial: state.serial, id: m.id };
      get("blockquote").textContent = m.author + " · " + m.body;
      compose.hidden = false;
      draft.focus();
    };
    row.append(author, text, button);
    list.append(row);
  }
}
async function refresh() {
  const current = ++revision;
  try {
    const state = await invoke<Inbox>("live_status");
    if (current === revision) render(state);
  } catch (e) { error.textContent = String(e); }
}
async function act(command: string, args = {}) {
  if (pending) return;
  pending = send.disabled = true;
  revision++;
  error.textContent = "";
  try {
    await invoke(command, args);
    clearReply();
  } catch (e) { error.textContent = String(e); }
  finally {
    pending = send.disabled = false;
    await refresh();
  }
}
form.onsubmit = event => {
  event.preventDefault();
  void act("live_connect", { service: service(), channel: channel.value, token: token.value });
  token.value = "";
};
stop.onclick = () => void act("live_stop");
send.onclick = () => {
  if (selected) void act("live_approve", { ...selected, body: draft.value });
};
get("#live-cancel").onclick = clearReply;
get("#live-close").onclick = () => dialog.close();
dialog.onclose = () => {
  window.clearInterval(timer);
  token.value = "";
  clearReply();
};
document.getElementById("live-open")!.onclick = () => {
  dialog.showModal();
  void refresh();
  timer = window.setInterval(() => { if (!pending) void refresh(); }, 1200);
};
