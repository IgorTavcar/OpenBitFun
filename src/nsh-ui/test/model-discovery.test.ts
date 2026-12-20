import { expect, test } from "nsh/test";
import { mergedDiscoveredOptions, remoteDiscoveredModels } from "../src/modelDiscoveryStore";
import { modelCatalog, modelCatalogProvider, modelDraft } from "../src/modelSettingsStore";

test("model discovery matches each catalog entry at most once per result set", () => {
  const previousCatalog = modelCatalog();
  const previousProvider = modelCatalogProvider();
  const previousRemote = remoteDiscoveredModels();
  try {
    let reads = 0;
    const providers = Array.from({ length: 32 }, (_, provider) => ({
      id: "p" + provider,
      name: "Provider " + provider,
      endpoints: [{ baseUrl: "https://fixture-" + provider + ".example", format: provider === 31 ? "openai" : "gemini", label: "" }],
      models: Array.from({ length: 64 }, (_, index) => ({
        get id() { reads++; return "model-" + index; },
        label: "Provider " + provider + " model " + index,
        context: 128000,
        output: 16000,
      })),
    }));
    modelCatalog.set(providers);
    modelCatalogProvider.set(null);
    remoteDiscoveredModels.set([
      ...Array.from({ length: 256 }, (_, index) => ({ id: "MODEL-" + index })),
      { id: " model-0 " },
    ]);
    const draft = { ...modelDraft(), baseUrl: "https://custom.example", provider: "openai" };
    const options = mergedDiscoveredOptions(draft);
    expect(options.length).toBe(256);
    expect(options[0]).toEqual({
      id: "MODEL-0", label: "Provider 31 model 0", description: "128K ctx · 16K out", source: "remote",
    });
    expect(options[255].label).toBe("MODEL-255");
    expect(reads).toBeLessThanOrEqual(32 * 64);
  } finally {
    modelCatalog.set(previousCatalog);
    modelCatalogProvider.set(previousProvider);
    remoteDiscoveredModels.set(previousRemote);
  }
});

test("model discovery preserves endpoint preference, remote limits and the local catalog fallback", () => {
  const previousCatalog = modelCatalog();
  const previousProvider = modelCatalogProvider();
  const previousRemote = remoteDiscoveredModels();
  try {
    modelCatalog.set([
      { id: "first", name: "First", endpoints: [], models: [
        { id: "common", label: "Fallback" }, { id: "other", label: "Other" },
      ] },
      { id: "preferred", name: "Preferred", endpoints: [{ baseUrl: "https://preferred.example/", format: "gemini", label: "" }], models: [
        { id: "common", label: "Preferred" }, { id: "remote", label: "Base", context: 120000, output: 8000 },
        { id: "local", label: "Local" },
      ] },
    ]);
    modelCatalogProvider.set(null);
    remoteDiscoveredModels.set([
      { id: "remote", display_name: "Remote", context_window: 32000, max_tokens: 0 },
      { id: "COMMON" }, { id: " common " }, { id: "other" },
    ]);
    const options = mergedDiscoveredOptions({ ...modelDraft(), baseUrl: "https://PREFERRED.example", provider: "openai" });
    expect(options.map(item => item.label)).toEqual(["Remote", "Preferred", "Other", "Local"]);
    expect(options[0].description).toBe("32K ctx");
    expect(options[3].source).toBe("catalog");
  } finally {
    modelCatalog.set(previousCatalog);
    modelCatalogProvider.set(previousProvider);
    remoteDiscoveredModels.set(previousRemote);
  }
});
