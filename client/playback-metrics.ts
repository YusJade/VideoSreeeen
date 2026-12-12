/** Per-film, local-only counters. Never retain paths, credentials or file hashes. */
export class PlaybackMetrics {
  private waits: number[] = [];
  private waitingSince?: number;
  private job = '';
  private samples: { time: number; bytes: number }[] = [];
  private lastWrite?: number;
  reset() {
    this.waits = [];
    this.waitingSince = undefined;
    this.job = '';
    this.samples = [];
    this.lastWrite = undefined;
  }
  waiting(now = performance.now()) {
    if (this.waitingSince !== undefined) return;
    this.waitingSince = now;
    this.waits = this.waits.filter((t) => t > now - 60000);
    this.waits.push(now);
  }
  resume() {
    this.waitingSince = undefined;
  }
  progress(job: string, bytes: number, now = performance.now()) {
    if (job !== this.job) {
      this.job = job;
      this.samples = [];
      this.lastWrite = undefined;
    }
    const previous = this.samples.at(-1);
    if (previous && bytes <= previous.bytes) return;
    if (bytes > 0) this.lastWrite = now;
    this.samples = this.samples.filter((s) => s.time >= now - 5000);
    if (this.samples.length > 1 && previous && now - previous.time < 200) previous.bytes = bytes;
    else this.samples.push({ time: now, bytes });
  }
  playback(now = performance.now()) {
    return {
      waitsLastMinute: this.waits.filter((t) => t > now - 60000).length,
      waitingMs: this.waitingSince === undefined ? 0 : Math.round(now - this.waitingSince),
    };
  }
  transfer(job: string, now = performance.now()) {
    if (job !== this.job || this.lastWrite === undefined) return {};
    const first = this.samples.find((s) => s.time >= now - 5000);
    const last = this.samples.at(-1);
    return {
      lastProgressMs: Math.round(now - this.lastWrite),
      bytesPerSecond:
        now - this.lastWrite >= 5000
          ? 0
          : first && last && now - first.time >= 500 && first !== last
            ? Math.round(((last.bytes - first.bytes) * 1000) / (now - first.time))
            : null,
    };
  }
}
