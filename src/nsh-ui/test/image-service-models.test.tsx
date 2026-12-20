// An image generation service and a chat model are two namespaces: `media`
// holds the services, `ai.models` holds the models a session can run on. A model
// name an image service generates with belongs to the service, so the host
// projects that entry as unavailable and no session runs on it. These tests hold
// both ends: the composer never offers such a model, and Settings > Models says
// why instead of leaving the entry looking like a chat model.

import { expect, open, test } from "nsh/test";
import { createBackend, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };

const IMAGE_MODEL = "gemini-nano-banana-2.1";

/** The reason the host stores on a model an image service also generates with. */
const IMAGE_SERVICE_REASON =
  "This model is configured as an image service and cannot run a session";

const CATALOG = {
  version: 1,
  models: [
    {
      id: "cfg-primary",
      name: "Primary model",
      provider: "gemini",
      model_name: "gemini-3.1-pro-preview",
      enabled: true,
      capabilities: ["text_chat"],
      label: "gemini-3.1-pro-preview",
      detail: "Google Gemini",
    },
    {
      // The host marks the entry an image service shares unavailable.
      id: "cfg-image-shared",
      name: "Image model",
      provider: "gemini",
      model_name: IMAGE_MODEL,
      enabled: false,
      capabilities: ["text_chat", "image_understanding"],
      label: IMAGE_MODEL,
      detail: "Google Gemini",
    },
    {
      // A model that declares image generation only never chats.
      id: "cfg-image-only",
      name: "Image only",
      provider: "gemini",
      model_name: "gpt-image-1",
      enabled: true,
      capabilities: ["image_generation"],
      label: "gpt-image-1",
      detail: "Google Gemini",
    },
    {
      // A host from before capabilities published leaves the key out entirely;
      // its models stay selectable rather than vanishing from the picker.
      id: "cfg-legacy",
      name: "Legacy model",
      provider: "openai",
      model_name: "legacy-chat",
      enabled: true,
      label: "legacy-chat",
      detail: "OpenAI",
    },
  ],
  default_models: { primary: "cfg-primary" },
};

const STORED = [
  {
    id: "m-chat",
    name: "Primary model",
    provider: "gemini",
    model_name: "gemini-3.1-pro-preview",
    enabled: true,
    category: "multimodal",
    capabilities: ["text_chat", "image_understanding"],
    base_url: "",
    api_key: "",
  },
  {
    // Stored as the user configured it; the host only projects it as unavailable.
    id: "m-image",
    name: "Image model",
    provider: "gemini",
    model_name: IMAGE_MODEL,
    enabled: false,
    unavailableReason: IMAGE_SERVICE_REASON,
    category: "multimodal",
    capabilities: ["text_chat", "image_understanding"],
    base_url: "",
    api_key: "",
  },
  // Enough rows that the list offers the search field, which is what opens a group.
  ...["gemini-3.1-flash", "gemini-3.1-flash-lite", "gemini-3.0-pro", "gemini-3.0-flash", "gemini-2.5-pro", "gemini-2.5-flash"].map(
    (modelName, index) => ({
      id: `m-filler-${index}`,
      name: modelName,
      provider: "gemini",
      model_name: modelName,
      enabled: true,
      category: "general_chat",
      capabilities: ["text_chat"],
      base_url: "",
      api_key: "",
    }),
  ),
];

test("the model picker offers what the host says a session can run on, including a host without capabilities", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string };
    if (args.action === "get_ai_model_catalog") return { ok: true, transport: "dev", value: CATALOG };
    return base(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");
  await app.press("bot-capsule-trigger");
  await app.waitFor("id:model-picker");

  const texts = app.texts();
  expect(texts).toContain("gemini-3.1-pro-preview");
  expect(texts).toContain("legacy-chat");
  // An image service generates with this name: not a session's model.
  expect(texts).not.toContain(IMAGE_MODEL);
  // Declared image generation only: not a session's model either.
  expect(texts).not.toContain("gpt-image-1");
});

test("Settings > Models says why a model an image service generates with cannot run a session", async () => {
  const backend = createBackend();
  const base = backend.handlers["openbitfun.invoke"];
  backend.handlers["openbitfun.invoke"] = (data: unknown) => {
    const args = (data ?? {}) as { action?: string };
    if (args.action === "get_ai_model_settings") {
      return {
        ok: true,
        transport: "dev",
        value: {
          models: STORED,
          providers: [
            {
              sourceId: "m-chat",
              name: "gemini",
              modelIds: STORED.map(model => model.id),
              enabledCount: STORED.filter(model => model.enabled).length,
            },
          ],
          supportsCustomRequestBody: true,
          imageServiceConflicts: [IMAGE_MODEL],
        },
      };
    }
    return base(data);
  };

  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await app.press("Settings");
  await app.press("nav-settings-page-models");
  await app.waitFor("text:Model providers");

  const texts = app.texts();
  const notice = texts.find(text => text.includes("An image generation service also generates with"));
  expect(notice).toBeDefined();
  expect(notice).toContain(IMAGE_MODEL);

  // Searching opens the provider group so the row itself can say why it is not usable.
  await app.type("models-filter-search", IMAGE_MODEL);
  await app.waitFor(`text:${IMAGE_MODEL}`);
  expect(app.texts()).toContain("Configured as an image service; it cannot run a session.");
});
