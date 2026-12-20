import { Buffer } from "buffer";
import { cleanup, signal, Storage } from "nsh";
import { decodeFigureReaderEvent, decodeFigureReaderState, MAX_FIGURE_READER_BYTES, type FigureReaderState } from "./visualize/readerState";

const pending = new Map<string, Promise<void>>();

function decode(value: unknown): unknown {
  if (typeof value !== "string" || !value || value.length > MAX_FIGURE_READER_BYTES ||
      Buffer.byteLength(value, "utf8") > MAX_FIGURE_READER_BYTES) return null;
  try { return JSON.parse(value); } catch { return null; }
}

export async function readFigureReaderState(key: string): Promise<FigureReaderState | null> {
  await pending.get(key)?.catch(() => undefined);
  return decodeFigureReaderState(decode(await Storage.getItem(key).catch(() => null)));
}

export function writeFigureReaderState(key: string, state: FigureReaderState): Promise<void> {
  const serialized = JSON.stringify(state);
  if (Buffer.byteLength(serialized, "utf8") > MAX_FIGURE_READER_BYTES) {
    return Promise.reject(new Error("Figure reader state exceeds the storage limit"));
  }
  const previous = pending.get(key);
  const write = (previous?.catch(() => undefined) ?? Promise.resolve()).then(() => Storage.setItem(key, serialized));
  pending.set(key, write);
  const release = () => { if (pending.get(key) === write) pending.delete(key); };
  void write.then(release, release);
  return write;
}

export function parseFigureReaderEvent(message: unknown, nonce: string) {
  return decodeFigureReaderEvent(decode(message), nonce);
}

/** A native reader uses the same persisted widget fields as the sealed document. */
export function createFigureWidgetReader(key: string, initial: Record<string, string>) {
  const state = signal(initial);
  const failed = signal(false);
  let revision = 0;
  cleanup(() => { revision++; });

  function update(patch: Record<string, string>) {
    const next = { ...state(), ...patch };
    state.set(next);
    const request = ++revision;
    void writeFigureReaderState(key, { group: null, charts: [], widget: next }).then(
      () => { if (request === revision) failed.set(false); },
      () => { if (request === revision) failed.set(true); },
    );
  }

  return { state, failed, update };
}
