// The newest frame of a share, for the engine worker. Frames arrive faster than the engine ticks,
// and a video frame holds capture memory until it's closed: one left open stalls the share. So the
// slot keeps only the newest, closing each one it replaces, and a tick takes the frame out of the
// slot before copying it, so one arriving mid-copy never closes the frame being copied.

/** A frame that holds memory until closed, as a `VideoFrame` does. */
export interface Closable {
  close(): void;
}

export class FrameSlot<F extends Closable> {
  private newest: F | null = null;

  /** A frame arrived: it replaces the one waiting, which is closed. */
  put(frame: F): void {
    this.newest?.close();
    this.newest = frame;
  }

  /**
   * The frame waiting, taken out of the slot; `null` when none came since the last take. The
   * taker closes it once copied.
   */
  take(): F | null {
    const frame = this.newest;
    this.newest = null;
    return frame;
  }

  /** Closes the frame waiting: the share ended. */
  clear(): void {
    this.newest?.close();
    this.newest = null;
  }
}
