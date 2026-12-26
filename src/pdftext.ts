// Turns the positioned fragments pdf.js reports into lines, with a blank line
// between paragraphs, which is what the book splitter on the Rust side reads.

export type Fragment = { str: string; height: number; transform: number[]; hasEOL: boolean };

export function pageText(fragments: Fragment[]): string {
  const lines: string[] = [];
  let line = "";
  let y = 0; // baseline of the line being built
  let size = 0;
  let ended = false;
  const finish = () => {
    if (line.trim()) lines.push(line.trim());
    line = "";
    size = 0;
    ended = false;
  };
  for (const { str, height, transform, hasEOL } of fragments) {
    if (str) {
      const at = transform[5];
      // Superscripts and subscripts shift by less than most of the text height.
      if (line && (ended || Math.abs(at - y) > Math.max(size, height) * 0.7)) finish();
      if (!line) {
        // Single-spaced text drops about 1.2 heights a line; well over that is a gap.
        if (lines.length && y - at > Math.max(height, 1) * 1.8) lines.push("");
        y = at;
      }
      line += str;
      size = Math.max(size, height);
    }
    if (hasEOL) ended = true;
  }
  finish();
  return lines.join("\n");
}
