import { snapshotKey, type CutiaSnapshot } from "./project.ts";

// Removing a just-assembled clip may restore the previous picture exactly.
// Still save the new manifest so the next open respects that deletion.
function saveKey(snapshot: CutiaSnapshot, automatic: boolean) {
  return snapshotKey(snapshot) + JSON.stringify(snapshot.manifest) + automatic;
}

/** Serialize backend writes, coalescing drag updates without losing the latest edit. */
export class CutiaSaveQueue {
  private pending: { snapshot: CutiaSnapshot; automatic: boolean } | null = null;
  private running: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private savedKey: string;
  private failure: Error | null = null;
  constructor(initial: CutiaSnapshot, private save: (snapshot: CutiaSnapshot, automatic: boolean) => Promise<void>, private notify: (state: "saving" | "saved" | "error", error?: Error) => void, automatic = false) {
    this.savedKey = saveKey(initial, automatic);
  }
  get dirty() { return Boolean(this.pending || this.running); }
  enqueue(snapshot: CutiaSnapshot, automatic = false) {
    if (this.timer) clearTimeout(this.timer);
    if (!this.running && !this.failure && saveKey(snapshot, automatic) === this.savedKey) {
      if (this.pending) this.notify("saved");
      this.pending = null;
      return;
    }
    this.pending = { snapshot, automatic };
    this.notify("saving");
    if (!this.failure) this.timer = setTimeout(() => { void this.flush().catch(() => undefined); }, 300);
  }
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.failure) throw this.failure;
    if (this.running) return this.running;
    this.running = (async () => {
      while (this.pending) {
        const pending = this.pending;
        const { snapshot, automatic } = pending;
        this.pending = null;
        this.notify("saving");
        try { await this.save(snapshot, automatic); this.savedKey = saveKey(snapshot, automatic); }
        catch (cause) {
          this.pending ??= pending;
          this.failure = cause instanceof Error ? cause : new Error("Unable to save editing changes.");
          this.notify("error", this.failure);
          throw this.failure;
        }
      }
      this.notify("saved");
    })();
    try { await this.running; } finally { this.running = null; }
  }
  async retry() { this.failure = null; return this.flush(); }
  dispose() { if (this.timer) clearTimeout(this.timer); this.timer = null; }
}
