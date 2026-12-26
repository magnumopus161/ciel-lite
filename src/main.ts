import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createAvatar } from "./avatar";
import { createReactor } from "./emotion";
import { initMemory } from "./memory";
import { startCompanion } from "./companion";
import { startSenses } from "./senses";
import { loadAvatar, saveAvatar } from "./store";
import { initVoice } from "./voice";
import { createTools } from "./tools";
import { initTabs } from "./tabs";
import { clearedKeys, showKey } from "./keys";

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
const history: Message[] = [];
const voice = initVoice(avatar, (message) => addLine("error", message));
const tools = createTools(status, () => avatar.setTalking(false));

function addLine(kind: "user" | "assistant" | "error", text: string) {
  const item = document.createElement("li");
  item.className = kind;
  item.textContent = text;
  log.append(item);
  log.scrollTop = log.scrollHeight;
  return item;
}

$("chat").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || send.disabled) return;
  input.value = "";
  send.disabled = true;
  const speech = voice.reply();
  addLine("user", text);
  history.push({ role: "user", content: text });
  const reply = addLine("assistant", "…");
  let answer = "";
  status.textContent = seeScreen.checked ? "Đang xem màn hình và trả lời" : "Đang trả lời";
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
      seeScreen: seeScreen.checked,
      onToken,
      useTools: tools.enabled(),
      automatic: false,
      onTool: tools.channel(),
    });
    const said = react(full, true);
    reply.textContent = said || "(không có nội dung)";
    history.push({ role: "assistant", content: said });
    speech.end(said);
    status.textContent = "Sẵn sàng";
  } catch (error) {
    reply.remove();
    history.pop();
    voice.stop();
    addLine("error", String(error));
    status.textContent = "Lỗi";
  } finally {
    tools.hide();
    avatar.setTalking(false);
    send.disabled = false;
    input.focus();
    if (historyStale) void restoreHistory();
  }
});

// The conversation as memory has it, after a restart or a deletion.
let historyStale = false;
async function restoreHistory() {
  // A reply in progress owns the log; reload when it is done.
  historyStale = send.disabled;
  if (historyStale) return;
  send.disabled = true;
  try {
    const saved = await invoke<Message[]>("memory_history");
    history.length = 0;
    history.push(...saved);
    log.replaceChildren();
    for (const message of saved) addLine(message.role, message.content);
  } catch (error) {
    addLine("error", String(error));
  } finally {
    send.disabled = false;
  }
}
void listen<string>("memory-error", (event) => addLine("error", event.payload));
initMemory(() => void restoreHistory());
void restoreHistory();

$("settings-open").addEventListener("click", async () => {
  const { api_key_set, ...config } = await invoke<Omit<Config, "api_key"> & { api_key_set: boolean }>("get_config");
  for (const [name, value] of Object.entries(config)) {
    (settings.elements.namedItem(name) as HTMLInputElement).value = value;
  }
  showKey(settings, "api_key", api_key_set);
  $("settings-error").textContent = "";
  tabs.first();
  dialog.showModal();
});
$("settings-cancel").addEventListener("click", () => dialog.close());
settings.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(settings);
  const config: Config = {
    base_url: String(form.get("base_url")),
    model: String(form.get("model")),
    api_key: String(form.get("api_key")),
  };
  try {
    await invoke("set_config", { config, clear: clearedKeys(settings, ["api_key"]) });
    dialog.close();
  } catch (error) {
    $("settings-error").textContent = String(error);
  }
});

$<HTMLInputElement>("vrm-file").addEventListener("change", async (event) => {
  const file = (event.target as HTMLInputElement).files?.[0];
  if (!file) return;
  try {
    const data = await file.arrayBuffer();
    await avatar.load(data.slice(0));
    await saveAvatar(data);
  } catch (error) {
    addLine("error", String(error));
  }
});

startCompanion({
  avatar,
  history,
  historyLimit: HISTORY_LIMIT,
  send,
  addLine,
  idle: () => void (historyStale && restoreHistory()),
});

startSenses({
  avatar,
  history,
  historyLimit: HISTORY_LIMIT,
  send,
  addLine,
  idle: () => void (historyStale && restoreHistory()),
});

$("reader-open").addEventListener("click", () => void invoke("open_reader").catch((error) => addLine("error", String(error))));
$("quit").addEventListener("click", () => getCurrentWindow().close());

loadAvatar()
  .then((data) => data && avatar.load(data))
  .catch((error) => addLine("error", String(error)));
