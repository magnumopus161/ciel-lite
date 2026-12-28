import { pdfView, storePdf, removePdf } from "./pdf-view";
import { Narration } from "./narration";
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
const summary = $<HTMLButtonElement>("summarize");
const hold = $<HTMLButtonElement>("hold");

const report = (error: unknown) => void (status.textContent = String(error));
const voice = initVoice({ setMouth() {} }, report, () => "");
window.speechSynthesis?.getVoices();
window.speechSynthesis?.addEventListener?.("voiceschanged", () => window.speechSynthesis.getVoices());

let book = "";
let chapter = 0;
let selected: Selected | null = null;
let asked = 0;
let bookReq = 0;
let chapterReq = 0;
const history: [string, string][] = [];

const read = $<HTMLButtonElement>("read");
let current: SpeechSynthesisUtterance | null = null;
let marked: Element | undefined;
const narration = new Narration((text, done, fail) => {
  const synth = window.speechSynthesis;
  const voices = synth?.getVoices().filter(v => v.localService);
  const local = voices?.find(v => v.default) ?? voices?.[0];
  if (!local) {
    fail();
    return report("No local voice available. Install a system voice and try again.");
  }
  const utterance = new SpeechSynthesisUtterance(text);
  current = utterance;
  utterance.voice = local;
  utterance.lang = local.lang;
  utterance.onend = done;
  utterance.onerror = () => {
    if (current !== utterance) return;
    report("The local voice could not read this passage.");
    fail();
  };
  synth.speak(utterance);
}, () => {
  current = null;
  window.speechSynthesis?.cancel();
}, renderReading);

function renderReading() {
  const { state, index, parts } = narration;
  read.textContent = state === "Reading" ? "Pause" : state === "Paused" ? "Resume" : "Read aloud";
  read.disabled = !parts.length;
  $<HTMLButtonElement>("stop").disabled = state === "Ready";
  $<HTMLButtonElement>("back").disabled = !parts.length || index === parts[0].index;
  $<HTMLButtonElement>("forward").disabled = !parts.length || index === parts.at(-1)?.index;
  $("reading").textContent = parts.length
    ? state + " · Paragraph " + (index + 1) + " of " + textBox.childElementCount
    : "No readable text";
  const next = textBox.children[index];
  if (marked !== next) {
    marked?.removeAttribute("aria-current");
    marked = next;
    if (parts.length && next) {
      next.setAttribute("aria-current", "true");
      next.scrollIntoView({ block: "nearest" });
    }
  }
}

read.onclick = () => {
  if (narration.state === "Reading") return narration.stop(true);
  if (!window.speechSynthesis) return report("Speech synthesis is unavailable on this device.");
  voice.stop();
  if (narration.state === "Ready") {
    const visible = onScreen();
    if (selected) narration.seek(selected.from);
    else if (narration.index < visible.from || narration.index > visible.to) narration.seek(visible.from);
  }
  narration.play();
};
$("back").onclick = () => narration.move(-1);
$("forward").onclick = () => narration.move(1);
$("stop").onclick = () => narration.stop();
document.addEventListener("keydown", event => {
  if (event.key === "Escape") narration.stop();
});
window.addEventListener("pagehide", () => narration.stop());

// ---- library and pages ----

async function listBooks() {
  const list = await invoke<BookInfo[]>("book_list");
  books.replaceChildren(...list.map((b) => new Option(b.title, b.id)));
  books.value = book;
  return list;
}

async function openBook(id: string) {
  clearTimeout(saving);
  const req = ++bookReq;
  chapterReq++;
  const opened = await invoke<Opened>("book_open", { book: id });
  if (req !== bookReq) return;
  pdfView.close();
  asked++;
  book = id;
  history.length = 0;
  answers.replaceChildren();
  document.title = opened.title;
  chapters.replaceChildren(...opened.chapters.map((title, i) => new Option(title, String(i))));
  await showChapter(opened.chapter, opened.paragraph);
  if (req !== bookReq) return;
  await listBooks();
  if (req === bookReq && book === id) {
    await pdfView.open(id, () => { narration.stop(); choose(null); clearTimeout(saving); }, showProgress, report);
  }
}

async function showChapter(n: number, paragraph = 0) {
  if (!book || n < 0 || n >= chapters.options.length) return;
  clearTimeout(saving);
  const myBook = book;
  const req = ++chapterReq;
  narration.stop();
  if (window.speechSynthesis) voice.stop();
  const text = await invoke<string>("book_chapter", { book: myBook, chapter: n });
  if (req !== chapterReq || book !== myBook || n >= chapters.options.length) return;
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
  $("playback").hidden = false;
  narration.load(text.split("\n"), paragraph);
  if (paragraph) textBox.children[paragraph]?.scrollIntoView();
  else page.scrollTop = 0;
  $<HTMLButtonElement>("previous").disabled = n === 0;
  $<HTMLButtonElement>("next").disabled = n === chapters.options.length - 1;
  location.hash = `book=${book}&chapter=${n + 1}`;
  savePosition();
  showProgress();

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
  if (!$("pdf-view").hidden) return;
  clearTimeout(saving);
  const savedBook = book;
  const savedChapter = chapter;
  saving = window.setTimeout(() => {
    if (savedBook && savedBook === book && savedChapter === chapter) {
      void invoke("book_position", { book: savedBook, chapter: savedChapter, paragraph: onScreen().from }).catch(report);
    }
  }, 400);
}
/** The line under the toolbar: how far down this chapter the reader is. */
function showProgress() {
  if (!$("pdf-view").hidden) return;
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
    let warning = "";
    if (/\.pdf$/i.test(file.name)) {
      try { await storePdf(info.id, file); }
      catch { warning = "Only text was saved. Check free disk space and reopen the PDF."; }
    }
    await openBook(info.id);
    status.textContent = warning;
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
  try {
    await invoke("book_delete", { book });
    await removePdf(book);
  } catch (error) { report(error); return; }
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
});
$("unchoose").addEventListener("click", () => {
  getSelection()?.removeAllRanges();
  choose(null);
});


// ---- asking ----

async function ask(asking: string) {
  if (!book) return report("Open a book first.");
  if (!confirm("Send your question, recent Q&A, nearby passages, summaries and related excerpts to " +
      model + "?" + (aloud.checked ? " The configured voice service may also receive the answer." : ""))) return;
  narration.stop();
  const mine = ++asked;
  if (question.value.trim() === asking) question.value = "";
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

  } catch (error) {
    // A newer question cancels this one.
    body.textContent = mine === asked ? String(error) : answer || "(stopped)";
  }
}

$("ask").addEventListener("submit", (event) => {
  event.preventDefault();
  status.textContent = "";
  const text = question.value.trim();

  void ask(text);
});

summary.onclick = async () => {
  if (!book) return;
  const notice = "If no summary is saved, Ciel will send up to the first 24,000 characters of this chapter to " +
    model + " and save the summary on this computer. Continue?";
  if (!confirm(notice)) return;
  const item = document.createElement("li");
  const title = document.createElement("h2");
  title.textContent = "Summary · " + chapters.selectedOptions[0].text;
  const body = document.createElement("p");
  body.textContent = "Preparing summary…";
  item.append(title, body);
  answers.append(item);
  answers.scrollTop = answers.scrollHeight;
  summary.disabled = true;
  try {
    body.textContent = await invoke<string>("book_prepare", { book, chapter });
  } catch (error) {
    body.textContent = String(error);
  } finally {
    summary.disabled = false;
  }
};
aloud.checked = localStorage.getItem("aloud") === "1";
aloud.onchange = () => {
  localStorage.setItem("aloud", aloud.checked ? "1" : "0");
  if (!aloud.checked && narration.state !== "Reading") voice.stop();
};

// ---- spoken question, through the speech-to-text set up for the chat ----

const MAX_RECORDING_MS = 60_000;
let held = false;
let busy = false;
let pressToken = 0;
let limit = 0;
let recorder: MediaRecorder | null = null;

async function press() {
  if (held || busy) return;
  held = true;
  busy = true;
  const mine = ++pressToken;
  narration.stop();
  voice.stop();
  let release = () => {};
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    release = () => stream.getTracks().forEach((track) => track.stop());
    if (!held || mine !== pressToken) {
      release();
      busy = false;
      return;
    }
    const chunks: Blob[] = [];
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (event) => chunks.push(event.data);
    recorder.onstop = () => {
      release();
      void heard(new Blob(chunks));
    };
    recorder.start();
    limit = window.setTimeout(letGo, MAX_RECORDING_MS);
    status.textContent = "Listening, release to ask";
  } catch (error) {
    release();
    held = false;
    busy = false;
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
    if (!confirm("Send this recording to the configured speech recognition service for transcription?")) return report("");
    const text = await invoke<string>("transcribe", encodeWav(audio.getChannelData(0), audio.sampleRate));
    status.textContent = "";
    if (text) await ask(text);
  } catch (error) {
    report(`Could not recognize speech: ${error}`);
  } finally {
    busy = false;
    void context.close();
  }
}

function letGo() {
  held = false;
  clearTimeout(limit);
  if (recorder?.state === "recording") recorder.stop();
  else busy = false;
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

let model = "the configured model service";
async function settings() {
  const config = await invoke<{ stt_enabled: boolean }>("get_voice_config");
  hold.hidden = !config.stt_enabled;
  model = await invoke<string>("book_model");
  $("privacy").textContent =
    `Read aloud uses a local system voice. Questions and summaries may send book text to ${model}. Voice questions and spoken answers may use external speech services.`;
}
window.addEventListener("focus", () => void settings().catch(report));
void settings().catch(report);

listBooks()
  .then((list) => list[0] && openBook(list[0].id))
  .catch(report);
