// What the extension's scripts use that TypeScript's libraries don't describe.

/** popup.js puts it there for relay.js. */
declare var TcPopup: { mount(doc: Document, handlers: { onSet: (change: object) => void; themed?: boolean }): any };

/** WhatsApp's own module loader. */
interface Window {
  require?: (module: string) => any;
}

interface AudioContextOptions {
  sinkId?: string | { type: 'none' };
}

// The audio thread, where page.js runs its worklet.
declare const sampleRate: number;
declare function registerProcessor(name: string, processor: new () => AudioWorkletProcessor): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
