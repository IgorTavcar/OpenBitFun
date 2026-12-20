import { fileSave as browserSave } from "browser-fs-access";
import { newId } from "./id";

export { fileOpen, supported } from "browser-fs-access";

type ExportReply = { id: string; cancelled?: boolean; error?: string };
type Post = (type: string, payload: Record<string, unknown>) => void;
let send: Post | undefined;
const pending = new Map<string, (reply: ExportReply) => void>();

export function enableFileExport(post: Post) {
  send = post;
}

export function finishFileExport(reply: ExportReply) {
  const finish = pending.get(reply.id);
  pending.delete(reply.id);
  finish?.(reply);
}

export function readDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export const fileSave: typeof browserSave = async (...args) => {
  const post = send;
  if (!post) return browserSave(...args);
  const [source, options] = args;
  const fileName = (Array.isArray(options) ? options[0] : options)?.fileName;
  const blob = source instanceof Response ? await source.blob() : await source;
  const id = newId();
  const base64 = (await readDataUrl(blob)).split(",")[1];
  await new Promise<void>((resolve, reject) => {
    pending.set(id, reply => {
      if (reply.cancelled) reject(new DOMException("Cancelled", "AbortError"));
      else if (reply.error) reject(new Error(reply.error));
      else resolve();
    });
    post("exportFile", { id, fileName, base64 });
  });
  return null;
};
