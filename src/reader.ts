// The reader window: one chapter at a time, ask about what is selected or on screen.
import { Channel, invoke } from "@tauri-apps/api/core";
import { decodeRecording, encodeWav } from "./audio";
import { initVoice } from "./voice";

type BookInfo = { id: string; title: string };
type Opened = { title: string; chapters: string[]; chapter: number; paragraph: number };
type Selected = { text: string; from: number; to: number };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const page = $("page");
const textBox = $("text");
const books = $<HTMLSelectElement>("books");
const chapters = $<HTMLSelectElement>("chapters");
const status = $("status");
const answers = $<HTMLOListElement>("answers");
const question = $<HTMLInputElement>("question");
const aloud = $<HTMLInputElement>("aloud");
const prepare = $<HTMLInputElement>("prepare");
const hold = $<HTMLButtonElement>("hold");

const report = (error: unknown) => void (status.textContent = String(error));
const voice = initVoice({ setMouth() {} }, report, () => "");

let book = "";
let chapter = 0;
let selected: Selected | null = null;
let asked = 0;
const history: [string, string][] = [];

// ---- library and pages ----

async function listBooks() {
  const list = await invoke<BookInfo[]>("book_list");
  books.replaceChildren(...list.map((b) => new Option(b.title, b.id)));
  books.value = book;
  return list;
}

async function openBook(id: string) {
  const opened = await invoke<Opened>("book_open", { book: id });
  book = id;
  history.length = 0;
  answers.replaceChildren();
  document.title = opened.title;
  chapters.replaceChildren(...opened.chapters.map((title, i) => new Option(title, String(i))));
  await showChapter(opened.chapter, opened.paragraph);
  await listBooks();
}

async function showChapter(n: number, paragraph = 0) {
  if (!book || n < 0 || n >= chapters.options.length) return;
  const text = await invoke<string>("book_chapter", { book, chapter: n });
  chapter = n;
  chapters.value = String(n);
  choose(null);
  $("place").textContent = `Chapter ${n + 1} of ${chapters.options.length}`;
  $("chapter-title").textContent = chapters.options[n].text;
  textBox.replaceChildren(
    ...text.split("\n").map((line) => {
      const p = document.createElement("p");
      p.textContent = line;
      return p;
    }),
  );
  if (paragraph) textBox.children[paragraph]?.scrollIntoView();
  else page.scrollTop = 0;
  $<HTMLButtonElement>("previous").disabled = n === 0;
  $<HTMLButtonElement>("next").disabled = n === chapters.options.length - 1;
  location.hash = `book=${book}&chapter=${n + 1}`;
  savePosition();
  showProgress();
  if (prepare.checked) summarize();
}

/** First and last paragraph visible on screen. */
function onScreen(): { from: number; to: number } {
  const box = page.getBoundingClientRect();
  const visible = Array.from(textBox.children).flatMap((p, i) => {
    const r = p.getBoundingClientRect();
    return r.bottom > box.top + 4 && r.top < box.bottom ? [i] : [];
  });
  return { from: visible[0] ?? 0, to: visible[visible.length - 1] ?? 0 };
}

let saving = 0;
function savePosition() {
  clearTimeout(saving);
  saving = window.setTimeout(() => {
    if (book) void invoke("book_position", { book, chapter, paragraph: onScreen().from }).catch(report);
  }, 400);
}
/** The line under the toolbar: how far down this chapter the reader is. */
function showProgress() {
  const room = page.scrollHeight - page.clientHeight;
  const done = !book ? 0 : room > 0 ? Math.min(1, page.scrollTop / room) : 1;
  $("progress").style.transform = `scaleX(${done})`;
}
page.addEventListener("scroll", () => {
  savePosition();
  showProgress();
});
// Window width and text size both change the chapter's height.
new ResizeObserver(showProgress).observe(textBox);

$<HTMLInputElement>("file").addEventListener("change", async (event) => {
  const picker = event.target as HTMLInputElement;
  const file = picker.files?.[0];
  if (!file) return;
  status.textContent = "Reading and indexing the book…";
  try {
    let data = new Uint8Array(await file.arrayBuffer());
    let name = file.name;
    if (/\.pdf$/i.test(name)) {
      // Loaded only when a PDF is opened: pdf.js is large.
      const { pdfText } = await import("./pdf");
      const text = await pdfText(data, (page, pages) => (status.textContent = `Reading page ${page} of ${pages}…`));
      if (!text) throw "No text found in this PDF (scanned pages cannot be read yet).";
      data = new TextEncoder().encode(text);
      name = name.replace(/\.pdf$/i, ".txt");
      status.textContent = "Indexing the book…";
    }
    const info = await invoke<BookInfo>("book_import", data, { headers: { name: encodeURIComponent(name) } });
    await openBook(info.id);
    status.textContent = "";
  } catch (error) {
    report(error);
  }
  picker.value = "";
});
books.addEventListener("change", () => openBook(books.value).catch(report));
chapters.addEventListener("change", () => showChapter(Number(chapters.value)).catch(report));
$("previous").addEventListener("click", () => showChapter(chapter - 1).catch(report));
$("next").addEventListener("click", () => showChapter(chapter + 1).catch(report));
$("remove").addEventListener("click", async () => {
  if (!book || !confirm(`Remove "${books.selectedOptions[0]?.text}" from the shelf? The original file stays.`)) return;
  await invoke("book_delete", { book }).catch(report);
  location.hash = "";
  location.reload();
});

function resize(step: number) {
  const size = Math.min(30, Math.max(14, Number(localStorage.getItem("size") ?? 19) + step));
  localStorage.setItem("size", String(size));
  document.documentElement.style.setProperty("--size", `${size}px`);
}
$("smaller").addEventListener("click", () => resize(-1));
$("bigger").addEventListener("click", () => resize(1));
resize(0);

// ---- selection ----

function choose(next: Selected | null) {
  selected = next;
  $("chosen").hidden = !next;
  $("chosen-text").textContent = next
    ? `Selected: “${next.text.length > 90 ? `${next.text.slice(0, 90)}…` : next.text}”`
    : "";
}

let warmed = 0;
/** Opens the connection to the model ahead of a likely question. */
function warm() {
  if (Date.now() - warmed < 60_000) return;
  warmed = Date.now();
  void invoke("book_warm");
}

// Kept after focus moves to the question box; a click in the page clears it.
document.addEventListener("selectionchange", () => {
  const selection = getSelection();
  if (!selection?.anchorNode || !textBox.contains(selection.anchorNode)) return;
  const text = selection.toString().trim();
  if (!text) return choose(null);
  const range = selection.getRangeAt(0);
  const touched = Array.from(textBox.children).flatMap((p, i) => (range.intersectsNode(p) ? [i] : []));
  if (!touched.length) return;
  choose({ text, from: touched[0], to: touched[touched.length - 1] });
  warm();
});
$("unchoose").addEventListener("click", () => {
  getSelection()?.removeAllRanges();
  choose(null);
});
question.addEventListener("focus", warm);

// ---- asking ----

async function ask(asking: string) {
  if (!book) return report("Open a book first.");
  const mine = ++asked;
  const speech = aloud.checked ? voice.reply() : null;
  if (!speech) voice.stop();
  const shown = asking || (selected ? "Explain the selection" : "Explain what I am reading");

  const item = document.createElement("li");
  const heading = document.createElement("h2");
  heading.textContent = shown;
  const body = document.createElement("p");
  body.textContent = "…";
  const timing = document.createElement("small");
  item.append(heading, body, timing);
  answers.append(item);
  answers.scrollTop = answers.scrollHeight;

  const id = book;
  const request = {
    book,
    chapter,
    ...(selected ? { from: selected.from, to: selected.to, selection: selected.text } : onScreen()),
    question: asking,
    history,
  };
  const started = performance.now();
  let answer = "";
  const onToken = new Channel<string>();
  onToken.onmessage = (token) => {
    if (mine !== asked) return;
    if (!answer) timing.textContent = `First words after ${((performance.now() - started) / 1000).toFixed(1)} s`;
    answer += token;
    body.textContent = answer;
    speech?.update(answer);
    answers.scrollTop = answers.scrollHeight;
  };
  try {
    const full = await invoke<string>("book_ask", { ask: request, onToken });
    if (mine !== asked) return;
    body.textContent = full || "(no content)";
    speech?.end(full);
    history.push([shown, full]);
    history.splice(0, history.length - 2);
    const keep = document.createElement("button");
    keep.type = "button";
    keep.textContent = "Save to memory";
    keep.addEventListener("click", () => {
      keep.disabled = true;
      invoke("book_remember", { book: id, question: shown, answer: full }).then(
        () => (keep.textContent = "Saved"),
        report,
      );
    });
    item.append(keep);
    warmed = Date.now();
  } catch (error) {
    // A newer question cancels this one.
    body.textContent = mine === asked ? String(error) : answer || "(stopped)";
  }
}

$("ask").addEventListener("submit", (event) => {
  event.preventDefault();
  status.textContent = "";
  const text = question.value.trim();
  question.value = "";
  void ask(text);
});

function summarize() {
  if (book) void invoke("book_prepare", { book, chapter }).catch(report);
}
for (const box of [aloud, prepare]) {
  box.checked = localStorage.getItem(box.id) === "1";
  box.addEventListener("change", () => localStorage.setItem(box.id, box.checked ? "1" : "0"));
}
aloud.addEventListener("change", () => !aloud.checked && voice.stop());
prepare.addEventListener("change", () => prepare.checked && summarize());

// ---- spoken question, through the speech-to-text set up for the chat ----

let held = false;
let recorder: MediaRecorder | null = null;

async function press() {
  if (held) return;
  held = true;
  voice.stop();
  warm();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const release = () => stream.getTracks().forEach((track) => track.stop());
    if (!held) return release();
    const chunks: Blob[] = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (event) => chunks.push(event.data);
    recorder.onstop = () => {
      release();
      void heard(new Blob(chunks));
    };
    recorder.start();
    status.textContent = "Listening, release to ask";
  } catch (error) {
    held = false;
    report(`Cannot use the microphone: ${error}`);
  }
}

async function heard(blob: Blob) {
  status.textContent = "Recognizing speech";
  const context = new AudioContext({ sampleRate: 16000 });
  try {
    const audio = await decodeRecording(blob, (data) => context.decodeAudioData(data));
    if (!audio) return report("No sound recorded: hold the button while you speak");
    if (audio.duration < 0.3) return report("");
    const text = await invoke<string>("transcribe", encodeWav(audio.getChannelData(0), audio.sampleRate));
    status.textContent = "";
    if (text) await ask(text);
  } catch (error) {
    report(`Could not recognize speech: ${error}`);
  } finally {
    void context.close();
  }
}

function letGo() {
  held = false;
  if (recorder?.state === "recording") recorder.stop();
  recorder = null;
}

hold.addEventListener("pointerdown", (event) => {
  if (event.button !== 0) return;
  hold.setPointerCapture(event.pointerId);
  void press();
});
hold.addEventListener("pointerup", letGo);
hold.addEventListener("pointercancel", letGo);
hold.addEventListener("blur", letGo);
const isHoldKey = (event: KeyboardEvent) => event.key === " " || event.key === "Enter";
hold.addEventListener("keydown", (event) => {
  if (!isHoldKey(event)) return;
  event.preventDefault();
  if (!event.repeat) void press();
});
hold.addEventListener("keyup", (event) => isHoldKey(event) && letGo());

async function settings() {
  const config = await invoke<{ stt_enabled: boolean }>("get_voice_config");
  hold.hidden = !config.stt_enabled;
  const model = await invoke<string>("book_model");
  $("privacy").textContent =
    `Books stay on this computer. When you ask, only the selection (or the passage on screen), its surroundings and a few related excerpts are sent to ${model}.`;
}
window.addEventListener("focus", () => void settings().catch(report));
void settings().catch(report);

listBooks()
  .then((list) => list[0] && openBook(list[0].id))
  .catch(report);
