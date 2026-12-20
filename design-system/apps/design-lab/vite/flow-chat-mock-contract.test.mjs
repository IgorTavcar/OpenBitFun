import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = path => readFile(new URL(path, import.meta.url), "utf8");

test("The NSH preview reads the same published conversation metrics as the product", async () => {
  const [lab, product, library, projection, tokens] = await Promise.all([
    read("../native/Conversation.tsx"),
    read("../../../../src/nsh-ui/src/scenes/SessionsScene.tsx"),
    read("../../../packages/nsh-ui/src/conversation.tsx"),
    read("../../../../src/nsh-ui/src/generated/designTokens.ts"),
    read("../../../packages/design-tokens/src/system.tokens.json").then(JSON.parse),
  ]);
  const { componentTokens } = JSON.parse(projection.slice(projection.indexOf("{"), projection.lastIndexOf("} as const") + 1));
  for (const name of ["ConversationToolbar", "UserMessageSurface", "TurnNotice", "MessageActionRow"]) {
    assert.ok(lab.includes(`<${name}`), name);
    assert.ok(product.includes(`<${name}`), name);
  }
  for (const name of ["userMessagePaddingBlock", "metadataActionSize"]) {
    assert.ok(Object.hasOwn(tokens.control.flowChat, name), name);
    assert.ok(library.includes(`flowSize("${name}")`), name);
    assert.ok(Object.hasOwn(componentTokens, `control.flowChat.${name}`), name);
  }
  for (const name of ["transcriptMaxWidth", "turnRailOffset", "turnRailWidth", "userMessageMarginBlockStart"]) {
    assert.ok(Object.hasOwn(tokens.control.flowChat, name), name);
    assert.ok(lab.includes(`flowSize("${name}")`), name);
    assert.ok(Object.hasOwn(componentTokens, `control.flowChat.${name}`), name);
  }
  assert.match(tokens.control.flowChat.userMessageRadius.$value, /\{control\.flowChat\.cardRadius\} \+ 2px/);
  assert.match(library, /color\.action\.quiet\.hover/);
});

test("Playback and the tool gallery consume shared recorded contracts in the native route", async () => {
  const [app, conversation, commands, toolCards, tools, registry] = await Promise.all([
    read("../native/App.tsx"), read("../native/Conversation.tsx"), read("../native/ConversationCards.tsx"),
    read("../../../packages/nsh-ui/src/toolResults.tsx"),
    read("../native/ConversationTools.tsx"), read("../src/preview/flowChatMockToolsData.ts"),
  ]);
  assert.match(app, /page\(\) === "flow-chat-mock"[\s\S]*?<Conversation t=/);
  assert.match(conversation, /<ComposerSurface\b/);
  assert.match(conversation, /flowChatMockScenarios/);
  assert.match(commands, /from "@openbitfun\/flow-chat-presentation\/exec\/model"/);
  assert.match(commands, /<flow\.CommandToolCard\b/);
  assert.match(toolCards, /<Terminal\b/);
  assert.match(tools, /mockToolCoverage\.filter/);
  assert.match(registry, /Object\.entries\(toolPresentationRegistry\)/);
  assert.doesNotMatch(conversation + commands + toolCards + tools, /from ["']react|fetch\(/);
});
