import type { JsonRpcConnection } from "./json-rpc.js";
import type { StructuredOutputCapabilities } from "./wire/index.js";
import { SdkError } from "../errors.js";
import type { Input, TurnInput } from "../types.js";

export function normalizeInput(input: Input): {
  prompt: string;
  images: string[];
} {
  if (typeof input === "string") {
    return { prompt: input, images: [] };
  }

  const promptParts: string[] = [];
  const images: string[] = [];
  for (const item of input) {
    if (item.type === "text") {
      promptParts.push(item.text);
    } else if (item.type === "local_image") {
      images.push(item.path);
    }
  }
  return { prompt: promptParts.join("\n\n"), images };
}

export async function structuredOutputCapabilities(connection: JsonRpcConnection): Promise<StructuredOutputCapabilities> {
  try {
    return await connection.request<StructuredOutputCapabilities>("capabilities/structuredOutput", {});
  } catch (error) {
    if (error instanceof SdkError && error.stage === "protocol" && error.code === "capability_unavailable") {
      return { schemaValidation: false, outputCorrections: false };
    }
    throw error;
  }
}

export async function outputOptions(connection: JsonRpcConnection, input: TurnInput) {
  const retries = input.maxOutputRetries ?? 0;
  if (!Number.isInteger(retries) || retries < 0 || retries > 0xffff_ffff) {
    throw new RangeError("maxOutputRetries must be an unsigned 32-bit integer");
  }
  if (retries === 0) return { outputSchema: input.outputSchema };
  if (!input.outputSchema) throw new Error("maxOutputRetries requires outputSchema");
  if (!(await structuredOutputCapabilities(connection)).outputCorrections) {
    throw new Error("SDK Host does not support structured output corrections");
  }
  return { outputSchema: input.outputSchema, maxOutputRetries: retries };
}
