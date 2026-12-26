export type Entry = { text: string; time: number };

export class Recall {
  state: "Off" | "Active" | "Paused" = "Off";
  entries: Entry[] = [];
  limit = 50;
  error = "";
  private generation = 0;
  private busy = false;

  change(state: Recall["state"]) {
    this.generation++;
    this.state = state;
    this.error = "";
  }

  remove(entry?: Entry) {
    this.generation++;
    this.entries = entry ? this.entries.filter(item => item !== entry) : [];
  }

  resize(limit: number) {
    if (![10, 50, 100].includes(limit)) return;
    this.limit = limit;
    this.entries = this.entries.slice(0, limit);
  }

  find(query: string) {
    const key = query.trim().toLowerCase();
    return this.entries.filter(item => item.text.toLowerCase().includes(key));
  }

  async sample(read: () => Promise<string>) {
    if (this.state !== "Active" || this.busy) return;
    this.busy = true;
    const generation = this.generation;
    const time = Date.now();
    try {
      const text = (await read()).trim().slice(0, 32000);
      if (generation !== this.generation || !text || text === this.entries[0]?.text) return;
      this.entries.unshift({ text, time });
      this.resize(this.limit);
    } catch (error) {
      if (generation === this.generation) {
        this.change("Paused");
        this.error = String(error);
      }
    } finally {
      this.busy = false;
    }
  }
}
