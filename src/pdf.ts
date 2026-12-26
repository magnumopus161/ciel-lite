/// <reference types="vite/client" />
// PDF text, read in the reader window with Mozilla's pdf.js.
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { pageText, type Fragment } from "./pdftext";

GlobalWorkerOptions.workerSrc = worker;

export const loadPdf = (data: Uint8Array) => getDocument({ data });

export async function pdfText(data: Uint8Array, progress: (page: number, pages: number) => void) {
  const loading = getDocument({ data });
  try {
    const document = await loading.promise;
    const pages: string[] = [];
    for (let n = 1; n <= document.numPages; n++) {
      progress(n, document.numPages);
      const page = await document.getPage(n);
      const content = await page.getTextContent();
      pages.push(pageText(content.items.filter((item) => "str" in item) as Fragment[]));
      page.cleanup();
    }
    return pages.filter(Boolean).join("\n\n");
  } finally {
    await loading.destroy();
  }
}
