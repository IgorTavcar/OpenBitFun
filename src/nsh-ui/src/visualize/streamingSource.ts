import type { ToolCallView } from "../format";
import { canonicalVisualizePath } from "../ui/markdown";
import { normalizeToolName } from "../toolPresentation";

const FIGURE_URI_PREFIX = "openbitfun://current-session/artifacts/visualizations/v2/";
const MAX_SOURCE_BYTES = 1024 * 1024;

export interface StreamingFigureSource {
  path: string;
  source: string;
}

/** Avoid reparsing a large artifact for every incomplete ParamsPartial chunk. */
export function figureSourceLooksComplete(source: string): boolean {
  const trimmed = source.trimEnd();
  return trimmed.startsWith("{")
    ? trimmed.endsWith("}")
    : /<\/(?:figure|html)>\s*$/i.test(trimmed);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function figurePath(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const path = canonicalVisualizePath(value.trim());
  if (!path.startsWith(FIGURE_URI_PREFIX) || !path.endsWith(".html")) return null;
  return path;
}

function sourceFromPayload(payload: string): StreamingFigureSource | null {
  const newline = payload.indexOf("\n");
  if (newline < 0) return null;
  const header = payload.slice(0, newline).trimEnd().replace(/^\+\+\+\s+/, "");
  const path = figurePath(header);
  const source = payload.slice(newline + 1);
  if (!path || !source.trim() || source.length > MAX_SOURCE_BYTES) return null;
  return { path, source };
}

/**
 * Decode the value prefix of a JSON string field. ParamsPartial normally ends
 * in the middle of the model's escaped `payload` string, so JSON.parse cannot
 * be used until the tool call is complete.
 */
function jsonStringPrefix(buffer: string, field: string): string | null {
  const marker = new RegExp(`\\"${field}\\"\\s*:\\s*\\"`).exec(buffer);
  if (!marker) return null;
  let value = "";
  for (let index = marker.index + marker[0].length; index < buffer.length; index += 1) {
    const char = buffer[index];
    if (char === '"') return value;
    if (char !== "\\") {
      value += char;
      continue;
    }
    const escaped = buffer[++index];
    if (escaped === undefined) break;
    switch (escaped) {
      case '"': value += '"'; break;
      case "\\": value += "\\"; break;
      case "/": value += "/"; break;
      case "b": value += "\b"; break;
      case "f": value += "\f"; break;
      case "n": value += "\n"; break;
      case "r": value += "\r"; break;
      case "t": value += "\t"; break;
      case "u": {
        const code = buffer.slice(index + 1, index + 5);
        if (!/^[0-9a-f]{4}$/i.test(code)) return value;
        value += String.fromCharCode(Number.parseInt(code, 16));
        index += 4;
        break;
      }
      default: return value;
    }
  }
  return value;
}

function sourceFromCallInput(call: ToolCallView): StreamingFigureSource | null {
  const input = record(call.input);
  const payload = input?.payload;
  return typeof payload === "string" ? sourceFromPayload(payload) : null;
}

function sourceFromCallResult(call: ToolCallView): StreamingFigureSource | null {
  const result = record(call.result);
  if (!result) return null;
  const source = [result.visualization_source, result.visualization_rendered_source]
    .find(value => typeof value === "string" && value.trim()) as string | undefined;
  const path = figurePath(result.visualization_uri ?? result.file_path);
  return source && path && source.length <= MAX_SOURCE_BYTES ? { path, source } : null;
}

/**
 * Reads the in-flight Write payload used by the visualize skill. A figure is
 * returned only for the session artifact namespace, so ordinary Write calls
 * never turn into previews. Completed arguments take precedence, while the
 * bounded ParamsPartial buffer lets a preview appear before Started arrives.
 */
export function streamingFigureSourceOf(call: ToolCallView): StreamingFigureSource | null {
  const result = sourceFromCallResult(call);
  if (result) return result;
  if (normalizeToolName(call.name) !== "write") return null;
  const complete = sourceFromCallInput(call);
  if (complete) return complete;
  const partial = call.partialParams ? jsonStringPrefix(call.partialParams, "payload") : null;
  return partial ? sourceFromPayload(partial) : null;
}

