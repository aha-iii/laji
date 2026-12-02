// Payload for the screenshot overlay. Coordinates are DIP, relative to the captured display.

export interface SnipBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SnipWindow extends SnipBox {
  title: string;
}

export interface SnipSession {
  /** Frozen display image (PNG data URL). */
  imageDataUrl: string;
  /** Top-level windows on this display, topmost first. */
  windows: SnipWindow[];
  /** Foreground window, already clipped to the display. Null when it is off-screen. */
  initial: SnipBox | null;
}
