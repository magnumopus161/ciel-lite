import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";

async function source(id: string, action: "get" | "put" | "delete", file?: File) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("reader-pdfs", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("sources");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<Blob | undefined>((resolve, reject) => {
      const tx = db.transaction("sources", action === "get" ? "readonly" : "readwrite");
      const files = tx.objectStore("sources");
      const result = file ? files.put(file, id) : action === "delete" ? files.delete(id) : files.get(id);
      tx.oncomplete = () => resolve(action === "get" ? result.result : undefined);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

export async function storePdf(id: string, file: File) {
  await source(id, "put", file);
  localStorage.removeItem("text-mode:" + id);
}
export async function removePdf(id: string) {
  await source(id, "delete");
  localStorage.removeItem("pdf-page:" + id);
  localStorage.removeItem("text-mode:" + id);
}

const el = (id: string) => document.getElementById(id)!;
const view = el("pdf-view");
const toggle = el("pdf-toggle");
const number = el("pdf-number") as HTMLInputElement;
const status = el("pdf-status");
let book = "", page = 1, zoom = 1, revision = 0;
let loading: PDFDocumentLoadingTask | undefined;
let pdf: PDFDocumentProxy | undefined;
let rendering: RenderTask | undefined;
let beforeShow = () => {};
let afterHide = () => {};

function mode(original: boolean) {
  if (original) beforeShow();
  view.hidden = el("pdf-controls").hidden = !original;
  document.querySelector("main")!.hidden = el("playback").hidden = original;
  toggle.textContent = original ? "Text & Q&A" : "Original PDF";
  document.body.classList.toggle("original", original);
  if (!original) {
    revision++;
    rendering?.cancel();
    view.replaceChildren();
    location.hash = "book=" + book + "&chapter=" + (Number((el("chapters") as HTMLSelectElement).value) + 1);
    afterHide();
  }
}

async function draw(target: number, reset = true) {
  if (!pdf || view.hidden) return;
  const token = ++revision;
  rendering?.cancel();
  page = Math.max(1, Math.min(pdf.numPages, Math.trunc(target) || 1));
  number.value = String(page);
  (el("pdf-prev") as HTMLButtonElement).disabled = page === 1;
  (el("pdf-next") as HTMLButtonElement).disabled = page === pdf.numPages;
  el("pdf-fit").textContent = zoom === 1 ? "Fit width" : Math.round(zoom * 100) + "% · Fit";
  status.textContent = "Rendering…";
  try {
    const sheet = await pdf.getPage(page);
    if (token !== revision) return;
    const width = Math.max(100, view.clientWidth - 32) * zoom;
    const scale = width / sheet.getViewport({ scale: 1 }).width;
    const height = sheet.getViewport({ scale }).height;
    const density = Math.min(Math.max(2, devicePixelRatio), Math.sqrt(16000000 / (width * height)), 8192 / Math.max(width, height));
    const viewport = sheet.getViewport({ scale: scale * density });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    canvas.style.width = width + "px";
    canvas.setAttribute("aria-label", "PDF page " + page);
    rendering = sheet.render({ canvas, viewport });
    try { await rendering.promise; } finally { sheet.cleanup(); }
    if (token !== revision) return;
    view.replaceChildren(canvas);
    if (reset) view.scrollTo(0, 0);
    status.textContent = "";
    localStorage.setItem("pdf-page:" + book, String(page));
    location.hash = "book=" + book + "&page=" + page;
    el("progress").style.transform = "scaleX(" + page / pdf.numPages + ")";
  } catch (error) {
    if (token === revision) {
      view.replaceChildren();
      status.textContent = "Could not render page. " + String(error);
    }
  }
}

export const pdfView = {
  close() {
    if (!view.hidden) mode(false);
    revision++;
    toggle.hidden = true;
    void loading?.destroy();
    loading = pdf = undefined;
    book = "";
  },
  async open(id: string, stop: () => void, onTextMode: () => void = () => {}, onError: (message: string) => void = () => {}) {
    const token = ++revision;
    const blob = await source(id, "get");
    if (!blob || token !== revision) return;
    const [module, data] = await Promise.all([import("./pdf"), blob.arrayBuffer()]);
    if (token !== revision) return;
    loading = module.loadPdf(new Uint8Array(data));
    let doc: PDFDocumentProxy;
    try {
      doc = await loading.promise;
    } catch (error) {
      void loading?.destroy();
      loading = undefined;
      if (token === revision) onError("Could not open PDF. " + String(error));
      return;
    }
    if (token !== revision) return;
    pdf = doc;
    book = id;
    beforeShow = stop;
    afterHide = onTextMode;
    zoom = 1;
    page = Number(localStorage.getItem("pdf-page:" + id)) || 1;
    number.max = String(doc.numPages);
    el("pdf-count").textContent = "of " + doc.numPages;
    toggle.hidden = false;
    if (!localStorage.getItem("text-mode:" + id)) {
      mode(true);
      await draw(page);
    }
  },
};

toggle.onclick = () => {
  mode(view.hidden);
  if (view.hidden) localStorage.setItem("text-mode:" + book, "1");
  else { localStorage.removeItem("text-mode:" + book); void draw(page); }
};
el("pdf-prev").onclick = () => void draw(page - 1);
el("pdf-next").onclick = () => void draw(page + 1);
number.onchange = () => void draw(number.valueAsNumber || page);
for (const [id, step] of [["minus", -1], ["fit", 0], ["plus", 1]] as const) {
  el("pdf-" + id).onclick = () => {
    zoom = step ? Math.min(4, Math.max(0.5, zoom + step * 0.25)) : 1;
    void draw(page, false);
  };
}
view.onkeydown = event => {
  if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
    event.preventDefault();
    void draw(page + (event.key === "ArrowRight" ? 1 : -1));
  }
};
let timer = 0;
window.addEventListener("resize", () => {
  clearTimeout(timer);
  timer = window.setTimeout(() => void draw(page, false), 160);
});
