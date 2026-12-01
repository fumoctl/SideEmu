const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function findSoi(view: Uint8Array): number {
  const limit = view.length - 3;
  let pos = 0;
  while (pos <= limit) {
    const idx = view.indexOf(0xff, pos);
    if (idx === -1 || idx > limit) {
      return -1;
    }
    if (view[idx + 1] === 0xd8 && view[idx + 2] === 0xff) {
      return idx;
    }
    pos = idx + 1;
  }
  return -1;
}

function findEoi(view: Uint8Array, startPos: number): number {
  const limit = view.length - 2;
  let pos = startPos;
  while (pos <= limit) {
    const idx = view.indexOf(0xff, pos);
    if (idx === -1 || idx > limit) {
      return -1;
    }
    if (view[idx + 1] === 0xd9) {
      return idx;
    }
    pos = idx + 1;
  }
  return -1;
}

export class MjpegParser {
  private buf = new Uint8Array(65536);
  private len = 0;
  private hasSoi = false;
  private scanPos = 0;

  constructor(
    private readonly onFrame: (frame: Uint8Array) => void,
    private readonly onPreamble?: (bytes: Uint8Array) => void,
  ) {}

  reset(): void {
    this.len = 0;
    this.hasSoi = false;
    this.scanPos = 0;
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) {
      return;
    }
    if (this.len + chunk.length > MAX_BUFFER_BYTES) {
      this.reset();
      if (chunk.length > MAX_BUFFER_BYTES) {
        return;
      }
    }

    if (this.len + chunk.length > this.buf.length) {
      let nextCap = Math.max(65536, this.buf.length * 2);
      while (nextCap < this.len + chunk.length) {
        nextCap *= 2;
      }
      const grown = new Uint8Array(nextCap);
      if (this.len > 0) {
        grown.set(this.buf.subarray(0, this.len), 0);
      }
      this.buf = grown;
    }

    this.buf.set(chunk, this.len);
    this.len += chunk.length;

    while (true) {
      if (!this.hasSoi) {
        const view = this.buf.subarray(0, this.len);
        const soi = findSoi(view);
        if (soi === -1) {
          if (this.len > 2048) {
            this.onPreamble?.(view.subarray(0, this.len - 2));
            this.buf.copyWithin(0, this.len - 2, this.len);
            this.len = 2;
          }
          break;
        }
        if (soi > 0) {
          this.onPreamble?.(view.subarray(0, soi));
          this.buf.copyWithin(0, soi, this.len);
          this.len -= soi;
        }
        this.hasSoi = true;
        this.scanPos = 3;
      }

      const frameView = this.buf.subarray(0, this.len);
      const eoi = findEoi(frameView, Math.max(3, this.scanPos - 1));
      if (eoi === -1) {
        this.scanPos = this.len;
        break;
      }

      const end = eoi + 2;
      const frame = this.buf.slice(0, end);
      const rem = this.len - end;
      if (rem > 0) {
        this.buf.copyWithin(0, end, this.len);
      }
      this.len = rem;
      this.hasSoi = false;
      this.scanPos = 0;
      this.onFrame(frame);
    }
  }
}
