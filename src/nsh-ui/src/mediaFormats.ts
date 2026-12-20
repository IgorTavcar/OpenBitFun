import { extensionOf } from "./format";

export const MEDIA_PREVIEW_LIMIT_BYTES = 32 * 1024 * 1024;

const MEDIA_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  avif: "image/avif",
  heif: "image/heif",
  apng: "image/apng",
  jfif: "image/jpeg",
  heic: "image/heic",
  tif: "image/tiff",
  tiff: "image/tiff",
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  ogv: "video/ogg",
  mpg: "video/mpeg",
  mpeg: "video/mpeg",
  "3gp": "video/3gpp",
  avi: "video/x-msvideo",
  mkv: "video/x-matroska",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  oga: "audio/ogg",
  opus: "audio/ogg",
  weba: "audio/webm",
  aif: "audio/aiff",
  aiff: "audio/aiff",
  flac: "audio/flac",
};

export function mediaMimeOf(path: string, fallback = "application/octet-stream"): string {
  const ext = extensionOf(path);
  return Object.hasOwn(MEDIA_MIME, ext) ? MEDIA_MIME[ext] : fallback;
}
