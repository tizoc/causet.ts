// A bounded ring of recent context entries, for reports to include the
// last few steps of a workflow: the oldest is overwritten once it is full.

/**
 * A bounded ring of recent entries: the oldest is overwritten once it is
 * full. Entries are values; to update one in place, make them objects.
 */
export class ContextTrail<T> implements Iterable<T> {
  private readonly buf: (T | undefined)[];
  private head = 0;
  private len = 0;

  /** An empty trail holding at most `capacity` entries. */
  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 0) {
      throw new RangeError(`ContextTrail: bad capacity ${capacity}`);
    }
    this.buf = new Array<T | undefined>(capacity).fill(undefined);
  }

  /** The most entries it holds. */
  get capacity(): number {
    return this.buf.length;
  }

  /** How many entries it holds. */
  get length(): number {
    return this.len;
  }

  /** Whether it holds none. */
  isEmpty(): boolean {
    return this.len === 0;
  }

  /** Drops every entry. */
  clear(): void {
    this.buf.fill(undefined);
    this.head = 0;
    this.len = 0;
  }

  /** Pushes `item`, overwriting the oldest if full; nothing when the capacity is zero. */
  push(item: T): void {
    const cap = this.buf.length;
    if (cap === 0) return;
    this.buf[this.head] = item;
    this.head = (this.head + 1) % cap;
    if (this.len < cap) this.len++;
  }

  /** The first entry, in slot order, that `predicate` accepts. */
  find(predicate: (item: T) => boolean): T | undefined {
    // Until the ring first fills, its entries are the slots below its
    // length; once full, every slot.
    for (let i = 0; i < this.len; i++) {
      const item = this.buf[i] as T;
      if (predicate(item)) return item;
    }
    return undefined;
  }

  /**
   * The first entry `predicate` accepts, or a new one from `make`, pushed:
   * undefined only when the capacity is zero.
   */
  getOrPush(predicate: (item: T) => boolean, make: () => T): T | undefined {
    const found = this.find(predicate);
    if (found !== undefined || this.buf.length === 0) return found;
    const item = make();
    this.push(item);
    return item;
  }

  /** The most recent `max` entries, oldest first. */
  recent(max: number): T[] {
    const cap = this.buf.length;
    const count = Math.min(this.len, Math.max(0, max));
    const out: T[] = [];
    for (let i = 0; i < count; i++) out.push(this.buf[(this.head + cap - count + i) % cap] as T);
    return out;
  }

  /** Every entry, oldest first. */
  toArray(): T[] {
    return this.recent(this.len);
  }

  /** Every entry, oldest first. */
  [Symbol.iterator](): Iterator<T> {
    return this.toArray()[Symbol.iterator]();
  }
}
