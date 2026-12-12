/** Only replay local controls if the preceding operation succeeded on the same film. */
export class PlaybackOperations {
  private active?: { id: string; base: number; control: boolean };
  private queue: Record<string, unknown>[] = [];
  private deadline?: ReturnType<typeof setTimeout>;
  watch(id: string, expired: () => void) {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(() => {
      if (this.active?.id !== id) return;
      this.reset();
      expired();
    }, 15000);
  }
  get acceptsControl() {
    return !this.active || this.active.control;
  }
  get pending() {
    return !!this.active;
  }
  begin(message: Record<string, unknown>, base: number, id: string) {
    const control = message.type === 'control';
    if (this.active) {
      if (!this.active.control || !control || this.queue.length >= 16) return 'busy';
      if (message.action === 'seek' && this.queue.at(-1)?.action === 'seek') this.queue.pop();
      this.queue.push(message);
      return 'queued';
    }
    this.active = { id, base, control };
    return 'send';
  }
  acknowledge(id: string | undefined, revision: number, legacy: boolean) {
    if (!this.active || (legacy ? revision <= this.active.base : this.active.id !== id)) return;
    clearTimeout(this.deadline);
    this.active = undefined;
    // Older servers cannot identify the author of a revision reliably.
    if (legacy) this.queue = [];
    return this.queue.shift();
  }
  reject(id: string | undefined, legacy: boolean) {
    if (!this.active || (!legacy && this.active.id !== id)) return false;
    this.reset();
    return true;
  }
  reset() {
    clearTimeout(this.deadline);
    this.active = undefined;
    this.queue = [];
  }
}
