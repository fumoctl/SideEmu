export class Disposable {
  constructor(private readonly fn: () => void = () => {}) {}
  dispose(): void {
    this.fn();
  }
}

export class EventEmitter<T> {
  private listeners: Array<(e: T) => void> = [];
  readonly event = (listener: (e: T) => void): Disposable => {
    this.listeners.push(listener);
    return new Disposable(() => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    });
  };
  fire(data: T): void {
    for (const l of this.listeners) {
      l(data);
    }
  }
  dispose(): void {
    this.listeners = [];
  }
}

let clipboardText = '';

export const env = {
  clipboard: {
    async readText(): Promise<string> {
      return clipboardText;
    },
    async writeText(val: string): Promise<void> {
      clipboardText = val;
    },
  },
};

export const window = {
  createOutputChannel: () => ({
    info() {},
    warn() {},
    error() {},
    debug() {},
    show() {},
    dispose() {},
  }),
};

export const workspace = {
  isTrusted: true,
  workspaceFolders: undefined,
  getConfiguration: () => ({
    get: <T>(_key: string, defaultValue?: T): T => defaultValue as T,
  }),
};
