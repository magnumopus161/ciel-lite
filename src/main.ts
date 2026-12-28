import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createAvatar } from "./avatar";
import { shortError } from "./errors";
import { createReactor, readTags } from "./emotion";
import { initMemory } from "./memory";
import { initRecall } from "./recall";
import { startCompanion } from "./companion";
import { startSenses } from "./senses";
import { isSilent } from "./senses-core";
import { loadAvatar, saveAvatar } from "./store";
import { initVoice } from "./voice";
import { createTools } from "./tools";
import { initTabs } from "./tabs";
import { clearedKeys, showKey } from "./keys";
import { initPersona } from "./persona";
import { initMcp } from "./mcp";
import { initPlanner } from "./planner";
import "./features.css";
import "./focus";
import { currentChat, initChats } from "./chats";
import { initHandsFree } from "./handsfree";
import { initProactive } from "./proactive";
import { initTouch } from "./touch";
import { initDrag } from "./drag";
import { initCamera } from "./camera";

type Message = { role: "user" | "assistant"; content: string };
type Config = { base_url: string; model: string; api_key: string };

const HISTORY_LIMIT = 20;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const status = $("status");
const log = $<HTMLOListElement>("log");
const input = $<HTMLInputElement>("message");
const send = $<HTMLButtonElement>("send");
const seeScreen = $<HTMLInputElement>("see-screen");
const dialog = $<HTMLDialogElement>("settings");
const settings = $<HTMLFormElement>("settings-form");
const tabs = initTabs(settings);
const avatar = createAvatar($<HTMLCanvasElement>("stage"));
initDrag($("stage"), avatar);
let scale = Number(localStorage.getItem("character-size")) || 100;
function setScale(value: number) {
  scale = Math.min(200, Math.max(50, value));
  document.body.style.setProperty("--model-scale", String(scale / 100));
  avatar.setScale(scale);
  $("model-reset").textContent = scale + "%";
  $<HTMLButtonElement>("model-minus").disabled = scale <= 50;
  $<HTMLButtonElement>("model-plus").disabled = scale >= 200;
  localStorage.setItem("character-size", String(scale));
}
$("model-minus").onclick = () => setScale(scale - 10);
$("model-plus").onclick = () => setScale(scale + 10);
$("model-reset").onclick = () => setScale(100);
setScale(scale);
const chatToggle = $("toggle-chat");
function showChat(visible: boolean) {
  document.body.classList.toggle("chat-collapsed", !visible);
  chatToggle.textContent = visible ? "Hide chat" : "Show chat";
  chatToggle.setAttribute("aria-expanded", String(visible));
  localStorage.setItem("chat-hidden", String(!visible));
  if (visible) log.scrollTop = log.scrollHeight;
}
chatToggle.onclick = () => showChat(document.body.classList.contains("chat-collapsed"));
showChat(localStorage.getItem("chat-hidden") !== "true");
const history: Message[] = [];
let speakLanguage = "";
const voice = initVoice(
  avatar,
  (message) => addLine("error", message),
  () => speakLanguage,
);
const tools = createTools(status, () => avatar.setTalking(false));
const camera = initCamera((message) => addLine("error", message));

function addLine(kind: "user" | "assistant" | "error", text: string) {
  const item = document.createElement("li");
  item.className = kind;
  item.textContent = kind === "error" ? shortError(text) : text;
  log.append(item);
  log.scrollTop = log.scrollHeight;
  return item;
}

const stopButton = $<HTMLButtonElement>("stop");

/** Cuts off the voice and the reply being written. */
let interruptions = 0;
function interrupt() {
  if (planner.busy()) return planner.stop();
  interruptions++;
  voice.stop();
  if (send.disabled) void invoke("stop_chat");
}
stopButton.addEventListener("click", interrupt);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !document.querySelector("dialog[open]")) interrupt();
});

$("chat").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || send.disabled) return;
  input.value = "";
  void sendMessage(text);
});

const handsFree = initHandsFree({
  answering: () => send.disabled || voice.speaking(),
  interrupt,
  async submit(text, live) {
    while (send.disabled) {
      if (!live()) return;
      await new Promise((done) => setTimeout(done, 100));
    }
    if (!live() || document.querySelector("dialog[open]")) return;
    await sendMessage(text);
  },
  onError: (message) => addLine("error", message),
});

/** A turn nobody typed: no tools, nothing stored, and the assistant may stay quiet. */
async function nudge(prompt: string, label: string, seeScreen: boolean, keep: () => boolean = () => true) {
  send.disabled = true;
  stopButton.hidden = false;
  const before = interruptions;
  try {
    const reply = await invoke<string>("chat", {
      messages: [...history.slice(-HISTORY_LIMIT), { role: "user", content: prompt }],
      chatId: currentChat(),
      seeScreen,
      onToken: new Channel<string>(),
      useTools: false,
      automatic: true,
      onTool: new Channel(),
    });
    // Stopped by the user: do not then show and read what there was of it.
    if (interruptions !== before || !keep() || !readTags(reply, true).text.trim() || isSilent(reply)) return;
    const said = createReactor(avatar)(reply, true);
    history.push({ role: "user", content: label }, { role: "assistant", content: said });
    addLine("assistant", said);
    avatar.setTalking(true);
    setTimeout(() => avatar.setTalking(false), 2000);
    voice.reply().end(said);
  } finally {
    send.disabled = false;
    stopButton.hidden = true;
    if (historyStale) void restoreHistory();
  }
}

const free = () =>
  !send.disabled &&
  !input.value &&
  !voice.speaking() &&
  !voice.recording() &&
  !handsFree.busy() &&
  !document.querySelector("dialog[open]");

const proactive = initProactive({
  free,
  nudge: () =>
    nudge(proactive.prompt, "(you started the chat)", false).catch((error) => addLine("error", String(error))),
});
for (const event of ["keydown", "pointerdown"]) document.addEventListener(event, () => proactive.active());

async function sendMessage(text: string) {
  proactive.active();
  send.disabled = true;
  stopButton.hidden = false;
  const speech = voice.reply();
  addLine("user", text);
  history.push({ role: "user", content: text });
  const reply = addLine("assistant", "…");
  let answer = "";
  status.textContent = seeScreen.checked ? "Looking at the screen" : "Replying";
  const react = createReactor(avatar);
  const onToken = new Channel<string>();
  onToken.onmessage = (token) => {
    answer += token;
    const shown = react(answer, false);
    reply.textContent = shown || "…";
    speech.update(shown);
    log.scrollTop = log.scrollHeight;
    avatar.setTalking(true);
  };
  try {
    // The command returns the full text, so late channel messages cannot truncate history.
    const full = await invoke<string>("chat", {
      messages: history.slice(-HISTORY_LIMIT),
      chatId: currentChat(),
      seeScreen: seeScreen.checked,
      camera: camera.frame(),
      onToken,
      useTools: tools.enabled(),
      automatic: false,
      onTool: tools.channel(),
    });
    const said = react(full, true);
    reply.textContent = said || "(no content)";
    // Stopped before anything came: nothing to keep in the conversation.
    if (said) history.push({ role: "assistant", content: said });
    else history.pop();
    speech.end(said);
    status.textContent = "Ready";
  } catch (error) {
    reply.remove();
    history.pop();
    voice.stop();
    addLine("error", String(error));
    status.textContent = "Error";
  } finally {
    tools.hide();
    avatar.setTalking(false);
    send.disabled = false;
    stopButton.hidden = true;
    input.focus();
    if (historyStale) void restoreHistory();
  }
}

// The conversation as memory has it, after a restart or a deletion.
let historyStale = false;
async function restoreHistory() {
  // A reply in progress owns the log; reload when it is done.
  historyStale = send.disabled;
  if (historyStale) return;
  send.disabled = true;
  try {
    const saved = await invoke<Message[]>("memory_history", { chat: currentChat() });
    history.length = 0;
    history.push(...saved);
    log.replaceChildren();
    for (const message of saved) addLine(message.role, message.content);
  } catch (error) {
    addLine("error", String(error));
  } finally {
    send.disabled = false;
    if (historyStale) void restoreHistory();
  }
}
initPersona(
  (message) => addLine("error", message),
  (persona) => (speakLanguage = persona.speak_language),
);
void listen<string>("memory-error", (event) => addLine("error", event.payload));
initMemory(() => void restoreHistory());
initRecall();
initMcp((message) => addLine("error", message));
initChats({ busy: () => send.disabled, reload: () => void restoreHistory() });
void restoreHistory();

const address = settings.elements.namedItem("base_url") as HTMLInputElement;
const modelId = settings.elements.namedItem("model") as HTMLInputElement;
const chatKey = settings.elements.namedItem("api_key") as HTMLInputElement;
const clearKey = settings.elements.namedItem("api_key_clear") as HTMLInputElement;
const modelList = $<HTMLSelectElement>("model-list");
const testModels = $<HTMLButtonElement>("test-models");
const modelStatus = $("model-status");
let probe = 0;

function resetProbe() {
  probe++;
  testModels.disabled = false;
  $("model-options").hidden = true;
  modelList.replaceChildren();
  modelStatus.textContent = !clearKey.checked && !chatKey.value && !$("api_key_clear").hidden && address.value !== address.defaultValue
    ? "Saved key excluded from this test. Enter a new key or delete the saved key before saving a different server."
    : "Test to list models without sending a chat message.";
}
for (const input of [address, chatKey, clearKey]) input.addEventListener("input", resetProbe);
function preset(url: string, model = "") {
  address.value = url;
  modelId.value = model;
  chatKey.value = "";
  clearKey.checked = false;
  resetProbe();
}
$("use-ollama").onclick = () => preset("http://127.0.0.1:11434/v1");
$("use-studio").onclick = () => preset("http://127.0.0.1:1234/v1");
$("use-saved").onclick = () => preset(address.defaultValue, modelId.defaultValue);
modelList.onchange = () => { if (modelList.value) modelId.value = modelList.value; };
modelId.oninput = () => { modelList.value = modelId.value || ""; };
testModels.onclick = async () => {
  resetProbe();
  if (!address.reportValidity()) return;
  const current = probe;
  testModels.disabled = true;
  modelStatus.textContent = "Checking model list…";
  try {
    const ids = await invoke<string[]>("list_models", {
      baseUrl: address.value, apiKey: chatKey.value, clear: clearKey.checked,
    });
    if (current !== probe) return;
    modelStatus.textContent = ids.length
      ? `Connected. Found ${ids.length} model${ids.length === 1 ? "" : "s"}.`
      : "Connected. No models listed. Load a model on the server and try again.";
    modelList.add(new Option("Choose a model", ""));
    for (const id of ids) modelList.add(new Option(id, id));
    modelList.value = ids.includes(modelId.value) ? modelId.value : "";
    $("model-options").hidden = !ids.length;
  } catch (error) {
    if (current === probe) modelStatus.textContent = String(error);
  } finally {
    if (current === probe) testModels.disabled = false;
  }
};

let settingsOpenReq = 0;
$("settings-open").addEventListener("click", async () => {
  if (dialog.open) return;
  const req = ++settingsOpenReq;
  try {
    const [{ api_key_set, ...config }] = await Promise.all([
      invoke<Omit<Config, "api_key"> & { api_key_set: boolean }>("get_config"),
      voice.loadForm(),
    ]);
    if (req !== settingsOpenReq || dialog.open) return;
    for (const [name, value] of Object.entries(config)) {
      (settings.elements.namedItem(name) as HTMLInputElement).value = value;
    }
    showKey(settings, "api_key", api_key_set);
    address.defaultValue = address.value;
    modelId.defaultValue = modelId.value;
    resetProbe();
    $("settings-error").textContent = "";
    tabs.first();
    dialog.showModal();
  } catch (error) {
    addLine("error", String(error));
  }
});
$("settings-cancel").addEventListener("click", () => dialog.close());
settings.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submitButtons = Array.from(
    settings.querySelectorAll<HTMLButtonElement>('button[type="submit"], button:not([type])'),
  );
  if (submitButtons.some((button) => button.disabled)) return;
  submitButtons.forEach((button) => (button.disabled = true));
  const form = new FormData(settings);
  const config: Config = {
    base_url: String(form.get("base_url")),
    model: String(form.get("model")),
    api_key: String(form.get("api_key")),
  };
  $("settings-error").textContent = "";
  try {
    await invoke("set_config", { config, clear: clearedKeys(settings, ["api_key"]) });
    await voice.save();
    dialog.close();
  } catch (error) {
    $("settings-error").textContent = String(error);
  } finally {
    submitButtons.forEach((button) => (button.disabled = false));
  }
});

const AVATAR_KIND = {
  live2d: "Live2D Cubism model",
  ciel2d: "Ciel 2D layered rig (not Cubism .moc3)",
  picture: "flat picture preview",
  vrm: "VRM 3D model",
} as const;

// Finish restoration and each save in order, even when a VRM decodes slowly.
let avatarWork: Promise<void> = loadAvatar()
  .then(async (data) => {
    if (!data) return;
    const kind = await avatar.load(data);
    $("avatar-state").textContent = "Active: " + AVATAR_KIND[kind];
  })
  .catch((error) => { addLine("error", String(error)); });
const avatarFile = $<HTMLInputElement>("vrm-file");
avatarFile.addEventListener("change", () => {
  const file = avatarFile.files?.[0];
  if (!file) return;
  avatarFile.value = "";
  avatarWork = avatarWork.then(async () => {
    $("avatar-state").textContent = "Loading " + file.name;
    const data = await file.arrayBuffer();
    const kind = await avatar.load(data.slice(0));
    $("avatar-state").textContent = "Saving " + file.name;
    await saveAvatar(data);
    $("avatar-state").textContent = "Saved " + file.name + " (" + AVATAR_KIND[kind] + ")";
  }).catch((error) => {
    $("avatar-state").textContent = "Could not load or save " + file.name + ". " + String(error);
  });
});

startCompanion({ avatar, free, nudge });
initTouch({
  avatar,
  free,
  nudge: (prompt, label) => nudge(prompt, label, false).catch((error) => addLine("error", String(error))),
});

startSenses({ free, nudge, addLine });

// The switches live in their own sheet; the composer only says what is on.
const features = $<HTMLDialogElement>("features");
const planner = initPlanner(tools, send, status, currentChat, () => {
  if (historyStale) void restoreHistory();
});
const active = $("active");
function summarize() {
  const on = Array.from(features.querySelectorAll(".feature:has(:checked) strong"), (name) => name.textContent);
  const states = Array.from(features.querySelectorAll<HTMLElement>(".state"));
  // The switch already says off.
  for (const state of states) state.hidden = /^off$/i.test(state.textContent ?? "");
  const failed = states.some((state) => /error|not set up/i.test(state.textContent ?? ""));
  active.textContent = failed
    ? "A feature reports a problem, open Features to see"
    : on.length
      ? `On: ${on.join(", ")}`
      : "";
  active.hidden = !active.textContent;
}
features.addEventListener("change", summarize);
new MutationObserver(summarize).observe(features, { subtree: true, childList: true, characterData: true });
summarize();
$("features-open").addEventListener("click", () => features.showModal());
$("features-close").addEventListener("click", () => features.close());

$("reader-open").addEventListener("click", () => void invoke("open_reader").catch((error) => addLine("error", String(error))));
$("quit").addEventListener("click", () => getCurrentWindow().close());
