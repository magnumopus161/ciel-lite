export function passages(lines: string[]) {
  return lines.flatMap((line, index) => {
    const parts = [];
    let rest = line.trim();
    while (rest) {
      const head = rest.slice(0, 220);
      const split = head.lastIndexOf(" ");
      const size = rest.length <= 220 ? rest.length : split > 0 ? split : 220;
      parts.push({ index, text: rest.slice(0, size) });
      rest = rest.slice(size).trimStart();
    }
    return parts;
  });
}

export class Narration {
  parts: ReturnType<typeof passages> = [];
  cursor = 0;
  state: "Ready" | "Reading" | "Paused" = "Ready";
  private generation = 0;
  private speak: (text: string, done: () => void, fail: () => void) => void;
  private cancel: () => void;
  private render: () => void;

  constructor(speak: Narration["speak"], cancel: () => void, render: () => void) {
    this.speak = speak;
    this.cancel = cancel;
    this.render = render;
  }

  get index() { return this.parts[this.cursor]?.index ?? 0; }

  load(lines: string[], start: number) {
    this.generation++;
    if (this.state === "Reading") this.cancel();
    this.state = "Ready";
    this.parts = passages(lines);
    this.seek(start);
  }

  seek(index: number) {
    const next = this.parts.findIndex(p => p.index >= index);
    this.cursor = next < 0 ? 0 : next;
    this.render();
  }

  move(direction: number) {
    const indices = [...new Set(this.parts.map(p => p.index))];
    const next = indices[indices.indexOf(this.index) + direction];
    if (next === undefined) return;
    this.seek(next);
    if (this.state === "Reading") this.play();
  }

  stop(paused = false) {
    this.generation++;
    if (this.state === "Reading") this.cancel();
    this.state = paused ? "Paused" : "Ready";
    this.render();
  }

  play() {
    const part = this.parts[this.cursor];
    if (!part) return;
    const id = ++this.generation;
    if (this.state === "Reading") this.cancel();
    this.state = "Reading";
    this.render();
    this.speak(part.text, () => {
      if (id !== this.generation) return;
      if (this.cursor + 1 === this.parts.length) {
        this.cursor = 0;
        this.stop();
      } else {
        this.state = "Ready";
        this.cursor++;
        this.play();
      }
    }, () => { if (id === this.generation) this.stop(); });
  }
}
