import { expect, open, test } from "nsh/test";
import systemTokens from "@openbitfun/design-tokens/tokens.json";
import themes from "@openbitfun/theme-openbitfun/theme-data.json";
import { componentRegistry } from "@openbitfun/nsh-ui/catalog";
import { toolPresentationRegistry } from "@openbitfun/flow-chat-presentation/registry";
import { execScenarios } from "@openbitfun/flow-chat-presentation/scenarios";
import { messages } from "../src/i18n/messages";
import type { NativeLabBoot } from "../src/nativeLabContract";
import { getNativePage, routeHash } from "../src/labRouting";
import { getInitialPreviewState } from "../src/preview/componentPresentation";
import { mockToolCoverage } from "../src/preview/flowChatMockToolsData";

const text = messages["en-US"];
const tokens = Object.fromEntries(Object.entries({ ...systemTokens, ...themes.light }).map(([key, value]) => [key, String(value)]));

function boot(page: NativeLabBoot["page"], hash = "#" + page, locale: NativeLabBoot["state"]["locale"] = "en-US"): NativeLabBoot {
  return { page, hash, url: "https://design.example/", state: {
    text: messages[locale], tokens, locale, drafts: 0, appearance: { colorScheme: "light", contrast: "standard", density: "compact" },
  } };
}

test("Foundations opens chapter links and applies spacing controls", async () => {
  const app = await open("App.tsx", { width: 1440, height: 900, host: { handlers: { "lab.load": boot("foundations", "#foundations/space") } } });
  await app.waitFor("id:foundation-space");
  await app.press(`role:tab[${text["foundations.space.stack"]}]`);
  await app.waitFor("role:image[16px between the stacked elements, shown at actual size.]");
  await app.press(`role:switch[${text["foundations.space.guides"]}]`);
  await app.host.send("lab.route", "#foundations/accessibility");
  await app.press(`role:switch[${text["foundations.exampleControl"]}]`);
  expect(app.texts()).toContain(text["foundations.enabled"]);
});

test("Token workbench reserves colors for the Colors page and validates drafts for other tokens", async () => {
  const app = await open("App.tsx", { width: 1440, height: 960, host: { handlers: {
    "lab.load": boot("tokens"), "lab.tokens.status": true, "lab.tokens.update": null, "lab.tokens.download": null,
  } } });
  await app.type("id:token-search", "color.surface.canvas");
  await app.waitFor(`text:${text["tokens.empty"]}`);
  await app.clear("id:token-search");
  await app.type("id:token-search", "space.4");
  const input = "id:token-value";
  await app.type(input, "bad");
  await app.waitFor("text:Fix 1 invalid edits before saving.");
  await expect(app.press(`role:button[${text["tokens.saveSource"]}]`)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.press(`role:button[${text["tokens.export"]}]`);
  expect(app.host.calls().find(call => call.name === "lab.tokens.download")?.data).toEqual({ drafts: { "system:compact:space.4": "16pxbad" } });
  await app.press(`role:button[${text["tokens.inspector.resetToken"]}]`);
  expect(app.host.calls().at(-1)).toEqual({ name: "lab.tokens.update", data: { drafts: {} } });
});

test("Brand gallery selects all motion exhibits and downloads the original asset", async () => {
  const app = await open("App.tsx", { width: 1440, height: 1000, reducedMotion: true, host: { handlers: {
    "lab.load": boot("brand", "#brand/motion"), "lab.brand.download": null,
  } } });
  for (const key of ["brandAssets.characterMotion", "brandAssets.breathe", "brandAssets.flow", "brandAssets.particles"] as const) {
    await app.press(`role:tab[${text[key]}]`);
  }
  await app.waitFor(`text:${text["brandAssets.voiceIdle"]}`);
  await app.press(`role:button[${text["brand.pause"]}]`);
  await app.waitFor(`role:button[${text["brand.play"]}]`);
  await app.press(`role:button[Download ${text["design.appIcon"]} (ICO)]`);
  expect(app.host.calls().at(-1)).toEqual({ name: "lab.brand.download", data: { filename: "openbitfun-app-icon.ico" } });
});

test("Patterns keeps every labelled panel available on a narrow viewport and restores settings", async () => {
  const app = await open("App.tsx", { width: 390, height: 960, host: { handlers: { "lab.load": boot("patterns") } } });
  await app.press(`role:switch[${text["patterns.settings.pointer"]}]`);
  for (const id of ["navigation", "search", "device", "provider", "toolbar", "menu", "settings"] as const) {
    const label = text[`patterns.${id}.title`];
    await app.press(`role:tab[${label}]`);
    await app.waitFor(`role:tabpanel[${label}]`);
  }
  await app.press(`role:tab[${text["patterns.menu.title"]}]`);
  await app.press(`role:button[${text["patterns.menu.open"]}]`);
  await app.press(`role:menuitem[${text["patterns.actions.openFiles"]}]`);
  expect(app.texts()).toContain(text["patterns.menu.lastAction"].replace("{action}", text["patterns.actions.openFiles"]));
});

test("Button workbench uses its loading state and exposes theme details", async () => {
  const app = await open("App.tsx", { width: 1440, height: 960, host: { handlers: { "lab.load": boot("components") } } });
  await app.press(`role:button[${text["design.configure"]}]`);
  await app.press(`role:switch[${text["detail.loading"]}]`);
  await expect(app.press(`role:button[${text["components.preview.session"]}]`)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.press(`role:tab[${text["detail.inspector.styles"]}]`);
  await app.waitFor(`text:${text["detail.inspector.supportedStates"]}`);
});

test("every catalog detail workbench has a visible specimen", async () => {
  const app = await open("App.tsx", { width: 1440, height: 960, reducedMotion: true, host: { handlers: {
    "lab.load": boot("components"),
  } } });
  const specimen = "id:component-specimen";
  await app.waitFor("role:header[Button]");
  for (const item of componentRegistry) {
    expect(item.states).toContain(getInitialPreviewState(item));
    if (item.name === "Button") continue;
    await app.host.send("lab.route", routeHash({ page: "component", componentName: item.name }));
    await app.waitFor(`role:header[${item.name}]`);
    if (!app.shows(specimen)) await app.press(`role:button[${text["design.configure"]}]`);
    const layout = app.layout(specimen);
    if (!layout || layout.width <= 0 || layout.height <= 0) throw new Error(`${item.name} has an empty specimen`);
  }
  expect(getNativePage("#component/unregistered-example")).toBe("overview");
}, 45_000);

test("NumberBadge edits update the visible value and copyable NSH example", async () => {
  const app = await open("App.tsx", { width: 1440, height: 1100, reducedMotion: true, host: { handlers: {
    "lab.load": boot("component", "#component/numberbadge"), "lab.copy": null,
  } } });
  await app.press(`role:button[${text["design.configure"]}]`);
  await app.clear("label:value");
  await app.type("label:value", "42");
  await app.waitFor("id:component-specimen >> text:42");
  await app.press(`role:button[${text["detail.code"]}]`);
  await app.press(`role:button[${text["foundations.copy"].replace("{name}", text["detail.copy"])}]`);
  expect(app.host.calls().find(call => call.name === "lab.copy")?.data).toEqual({
    text: 'import { NumberBadge } from "@openbitfun/nsh-ui";\n\n<NumberBadge value={"42"} />',
  });
});

test("Textarea examples expose independent editing, validation and disabled states", async () => {
  const app = await open("App.tsx", { width: 1440, height: 1500, reducedMotion: true, host: { handlers: {
    "lab.load": boot("component", "#component/textarea"),
  } } });
  const tryState = (state: string) => `role:button[${text["preview.inspect"].replace("{component}", "Textarea").replace("{state}", state)}]`;
  const editor = "id:component-specimen >> id:textarea-preview-input";
  await app.press(tryState("default"));
  await app.clear(editor);
  await app.type(editor, "Two lines\nIn the specimen");
  expect(app.value(editor)).toBe("Two lines\nIn the specimen");
  await app.waitFor("id:component-specimen >> text:25 / 200");
  await app.press(`role:tab[${text["preview.examples"]}]`);
  await app.press(tryState("invalid"));
  await app.waitFor(`id:component-specimen >> text:${text["components.preview.inputError"]}`);
  await app.press(`role:tab[${text["preview.examples"]}]`);
  await app.press(tryState("disabled"));
  expect(app.enabled(editor)).toBe(false);
});

test("the icon catalog filters named artwork and selects it in the live example", async () => {
  const app = await open("App.tsx", { width: 1440, height: 960, reducedMotion: true, host: { handlers: {
    "lab.load": boot("component", "#component/icon"),
  } } });
  await app.type(`label:${text["preview.searchIcons"]}`, "git");
  await app.press("role:button[git]");
  expect(app.accessibility("role:button[git]")?.selected).toBe(true);
  await app.press(`role:tab[${text["design.standalone"]}]`);
  await app.waitFor("id:component-specimen >> text:git");
});

test("ColorPicker exposes the actual palette and applies the chosen swatch", async () => {
  const app = await open("App.tsx", { width: 1440, height: 1100, reducedMotion: true, host: { handlers: {
    "lab.load": boot("component", "#component/colorpicker"),
  } } });
  const palette = `role:group[${text["colorPicker.palette"]}]`;
  const swatches = app.accessibility(palette)?.children.filter(node => /^#[\dA-F]{6}$/u.test(node.name)) ?? [];
  expect(swatches.length).toBe(19);
  await app.waitFor(`role:adjustable[${text["colorPicker.lightness"]}]`);
  const chosen = swatches.find(node => !node.selected)!;
  await app.press(`role:button[${chosen.name}]`);
  expect(app.value(`label:${text["colorPicker.color"]}`)).toBe(chosen.name);
});

test("navigation tabs switch panels and the composer can edit and send its preview draft", async () => {
  const app = await open("App.tsx", { width: 1440, height: 1000, reducedMotion: true, host: { handlers: {
    "lab.load": boot("component", "#component/tabgroup"),
  } } });
  const agent = text["components.preview.segmentedAgent"];
  await app.press(`role:tab[${agent}]`);
  await app.waitFor(`role:tabpanel[${agent}]`);
  expect(app.count("role:tabpanel")).toBe(1);
  await app.host.send("lab.route", "#component/composer");
  const editor = `label:${text["components.preview.composerLabel"]}`;
  const send = `role:button[${text["components.preview.composerSend"]}]`;
  expect(app.enabled(send)).toBe(false);
  await app.type(editor, "Review the component catalog");
  await app.press(send);
  expect(app.value(editor)).toBe("");
  expect(app.enabled(send)).toBe(false);
});

test("the mobile composer previews submitted text beside the existing conversation", async () => {
  const app = await open("App.tsx", { width: 390, height: 1100, reducedMotion: true, host: { handlers: {
    "lab.load": boot("component", "#component/mobilecomposer"),
  } } });
  const editor = `label:${text["components.preview.composerLabel"]}`;
  await app.waitFor(`text:${text["design.contextAssistant"]}`);
  await app.type(editor, "Check the mobile preview");
  await app.press(`role:button[${text["components.preview.composerSend"]}]`);
  await app.waitFor("text:Check the mobile preview");
  expect(app.value(editor)).toBe("");
});

test("FlowChat previews keep code evidence monospace and surrounding prose proportional", async () => {
  const app = await open("App.tsx", { width: 1440, height: 1100, reducedMotion: true, host: { handlers: {
    "lab.load": boot("component", "#component/toolcode"),
  } } });
  const command = "id:component-specimen >> text:git status --short";
  const prose = `id:component-specimen >> text:${text["components.preview.appearanceDescription"]} >> nth=0`;
  const context = `text:${text["design.contextUser"]}`;
  await app.waitFor(context);
  await app.press(`role:tab[${text["design.standalone"]}]`);
  expect(app.shows(context)).toBe(false);
  expect(app.spanStyle(command).fontFamily).toBe(systemTokens["font.family.mono"]);
  expect(app.spanStyle(prose).fontFamily).not.toBe(systemTokens["font.family.mono"]);
});

test("FlowChat comparisons render the published states in the order declared by the catalog", async () => {
  const app = await open("App.tsx", { width: 1440, height: 2300, reducedMotion: true, host: { handlers: {
    "lab.load": boot("component", "#flow-chat"),
  } } });
  for (const entry of componentRegistry.filter(item => item.category === "flow-chat")) {
    await app.host.send("lab.route", routeHash({ page: "component", componentName: entry.name }));
    await app.press(`role:button[${text["design.compare"]}]`);
    let previousY = -Infinity;
    for (const state of entry.states) {
      const sample = app.layout(`id:comparison-${state}`);
      if (!sample || sample.y <= previousY || sample.height <= 0) throw new Error(`${entry.name} / ${state} is missing from the vertical comparison`);
      previousY = sample.y;
    }
  }
}, 30_000);

test("the NSH FlowChat catalog covers the shared tool bindings and localizes image tools", async () => {
  const standard = Object.entries(toolPresentationRegistry)
    .flatMap(([tool, entry]) => entry.owner === "standard" ? [{ tool, component: entry.component }] : []);
  expect(mockToolCoverage.map(({ tool, component }) => ({ tool, component }))).toEqual(standard);
  const published = new Set(componentRegistry.filter(item => item.category === "flow-chat").map(item => item.name));
  expect(standard.every(entry => entry.component && published.has(entry.component))).toBe(true);
  for (const locale of ["en-US", "zh-CN", "zh-TW"] as const) {
    const copy = messages[locale];
    for (const { tool } of standard.filter(entry => entry.component === "ImageAnalysisToolCard")) {
      expect(copy[`flowChat.builtin.tools.${tool}` as keyof typeof copy]).toBeTruthy();
    }
    const app = await open("App.tsx", { width: 1440, height: 1000, host: { handlers: {
      "lab.load": boot("component", "#component/imageanalysistoolcard", locale),
    } } });
    await app.waitFor(`id:component-specimen >> text:${copy["flowChat.builtin.tools.analyze_image"]}`);
  }
});

test("command playback preserves manual expansion during output updates and resets when replayed", async () => {
  const app = await open("App.tsx", { width: 1440, height: 1400, reducedMotion: true, host: { handlers: {
    "lab.load": boot("component", "#component/commandtoolcard"), "lab.copy": null,
  } } });
  await app.press(`role:button[${text["components.flowChat.templatesTitle"]}]`);
  const replay = "id:tool-replay";
  const next = `${replay} >> role:button[${text["flowChat.scenario.next"]}]`;
  const thinking = `${replay} >> role:button[${text["flowChat.scenario.thinking"]}]`;
  const card = `${replay} >> role:button[${text["flowChat.toolCards.execProcess.executeCommand"]}]`;
  expect(app.accessibility(thinking)?.expanded).toBe(true);
  await app.press(next);
  expect(app.accessibility(thinking)?.expanded).toBe(false);
  for (let step = 0; step < 3; step++) await app.press(next);
  expect(app.accessibility(card)?.expanded).toBe(false);
  await app.press(card);
  for (const _ of execScenarios[0]!.steps.slice(3)) {
    await app.press(next);
    expect(app.accessibility(card)?.expanded).toBe(true);
  }
  expect(app.enabled(next)).toBe(false);
  const copyOutput = `${replay} >> role:button[${text["flowChat.scenario.copy"]}] >> nth=1`;
  await app.press(copyOutput);
  expect(app.host.calls().find(call => call.name === "lab.copy")?.data).toEqual({ text: "Running unit tests…\n12 tests passed\n" });
  await app.press(`role:button[${text["flowChat.scenario.reset"]}]`);
  expect(app.shows(card)).toBe(false);
  expect(app.accessibility(thinking)?.expanded).toBe(true);
});

test("public subcomponent references render the actual dialog and listbox compositions", async () => {
  const app = await open("App.tsx", { width: 1440, height: 960, reducedMotion: true, host: { handlers: {
    "lab.load": boot("component", "#component/modalheader"),
  } } });
  await app.press("id:open-component-dialog");
  await app.waitFor(`role:dialog[${text["components.preview.settings"]}]`);
  await app.press(`role:button[${text["components.preview.modalSave"]}]`);
  expect(app.shows(`role:dialog[${text["components.preview.settings"]}]`)).toBe(false);
  await app.host.send("lab.route", "#component/listboxoption");
  const option = `role:option[${text["components.preview.notifications"]}]`;
  await app.press(option);
  expect(app.accessibility(option)?.selected).toBe(true);
});

test("Getting Started shows the NSH entry and appearance provider", async () => {
  const app = await open("App.tsx", { width: 1440, height: 960, host: { handlers: {
    "lab.load": boot("getting-started"),
  } } });
  await app.waitFor(`text:${text["gettingStarted.title"]}`);
  const copy = app.texts().join("\n");
  expect(copy).toContain('from "@openbitfun/nsh-ui"');
  expect(copy).toContain("<DesignSystemProvider");
  expect(copy).toContain("mount(() => <App />);");
});

test("Setup Wizard retains the name when returning to a step in the narrow layout", async () => {
  const app = await open("App.tsx", { width: 390, height: 960, host: { handlers: {
    "lab.load": boot("component", "#component/setupwizard"),
  } } });
  await app.waitFor("id:setup-wizard-surface");
  await app.type("id:setup-workflow-name", "Inspection");
  await app.press(`role:button[${text["setupWizard.next"]}]`);
  await app.waitFor("id:setup-workflow-rules");
  await app.press(`role:button[${text["setupWizard.back"]}]`);
  await app.waitFor("id:setup-workflow-name");
  expect(app.value("id:setup-workflow-name")).toBe("Inspection");
  await app.press(`role:button[${text["setupWizard.next"]}]`);
  await app.press(`role:button[${text["setupWizard.next"]}]`);
  await app.press(`role:button[${text["setupWizard.finish"]}]`);
  await app.waitFor(`text:${text["setupWizard.complete"]}`);
});

test("Conversation keeps queued follow-ups and the draft through stop and fullscreen", async () => {
  const app = await open("App.tsx", { width: 1440, height: 1000, host: { handlers: {
    "lab.load": boot("flow-chat-mock"), "lab.fullscreen": null,
  } } });
  await app.press(`role:tab[${text["flowChat.mock.variant.running"]}]`);
  const input = "id:conversation-preview-input";
  await app.type(input, "queued follow-up");
  await app.press(`role:button[${text["flowChat.mock.enqueue"]}]`);
  await app.waitFor("text:queued follow-up");
  await expect(app.press(`role:button[${text["flowChat.mock.sendQueued"]}]`)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.type(input, "draft survives");
  await app.press(`role:button[${text["flowChat.mock.enterFullscreen"]}]`);
  await app.press(`role:button[${text["flowChat.mock.exitFullscreen"]}]`);
  await app.press(`role:button[${text["flowChat.mock.stop"]}]`);
  await app.press(`role:button[${text["flowChat.mock.sendQueued"]}]`);
  await app.press(`role:button[${text["flowChat.mock.send"]}]`);
  await app.waitFor("text:draft survives");
  await app.waitFor(`text:${text["flowChat.mock.localReply"]}`);
});

test("Conversation respects the diagnosis-only branch and derives the catalogue from binding coverage", async () => {
  const app = await open("App.tsx", { width: 390, height: 960, host: { handlers: { "lab.load": boot("flow-chat-mock") } } });
  await app.press(`role:tab[${text["flowChat.mock.variant.question"]}]`);
  await app.press(`role:radio[${text["flowChat.mock.inspect"]}]`);
  await app.press(`role:button[${text["flowChat.mock.confirm"]}]`);
  await app.waitFor(`text:${text["flowChat.mock.result.analysis"]}`);
  expect(app.texts()).not.toContain("src/pages/LoginPage.test.tsx");
  const count = mockToolCoverage.length;
  await app.press(`role:tab[${text["flowChat.mock.allTools"].replace("{count}", String(count))}]`);
  await app.waitFor(`text:${count} of ${count} standard tool bindings`);
});

test("Conversation applies the chosen fix and replays the same references", async () => {
  const app = await open("App.tsx", { width: 1440, height: 1000, host: { handlers: { "lab.load": boot("flow-chat-mock") } } });
  const next = `role:button[${text["flowChat.scenario.next"]}]`;
  const thinking = `role:button[${text["flowChat.scenario.thinking"]}]`;
  await app.press(`role:tab[${text["flowChat.mock.variant.question"]}]`);
  await expect(app.press(next)).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await app.press(`role:radio[${text["flowChat.mock.frontend"]}]`);
  await app.press(`role:button[${text["flowChat.mock.confirm"]}]`);
  await app.waitFor(`text:${text["flowChat.mock.applied"]}`);
  expect(app.texts()).toContain("src/pages/LoginPage.test.tsx");
  await app.press(`role:button[${text["flowChat.scenario.reset"]}]`);
  await app.waitFor(`text:${text["flowChat.mock.reasoning"]}`);
  await app.press(thinking);
  await app.press(next);
  expect(app.texts()).not.toContain(text["flowChat.mock.reasoning"]);
  await app.press(`role:button[${text["flowChat.scenario.reset"]}]`);
  await app.waitFor(`text:${text["flowChat.mock.reasoning"]}`);
});

test("Conversation handles external fullscreen exit and clears unfinished state on scenario change", async () => {
  const app = await open("App.tsx", { width: 1440, height: 1000, host: { handlers: {
    "lab.load": boot("flow-chat-mock"), "lab.fullscreen": null,
  } } });
  const enter = `role:button[${text["flowChat.mock.enterFullscreen"]}]`;
  const exit = `role:button[${text["flowChat.mock.exitFullscreen"]}]`;
  const input = "id:conversation-preview-input";
  await app.press(`role:tab[${text["flowChat.mock.variant.running"]}]`);
  await app.type(input, "queued and removed");
  await app.press(`role:button[${text["flowChat.mock.enqueue"]}]`);
  await app.press(`role:button[${text["flowChat.mock.deleteQueued"]}]`);
  expect(app.texts()).not.toContain("queued and removed");
  await app.type(input, "unfinished draft");
  await app.press(enter);
  await app.waitFor(exit);
  await app.host.send("lab.exit-fullscreen", null);
  await app.waitFor(enter);
  await app.press(`role:tab[${text["flowChat.mock.variant.error"]}]`);
  expect(app.texts()).not.toContain("unfinished draft");
  await app.press(enter);
  await app.host.send("lab.route", "#foundations");
  expect(app.host.calls().filter(call => call.name === "lab.fullscreen").at(-1)?.data).toEqual({ fullscreen: false });
});
