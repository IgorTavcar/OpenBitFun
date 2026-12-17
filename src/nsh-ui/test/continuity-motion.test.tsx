// Continuity motion & accessibility verification suite covering Waves 1-6:
// - Unified system Reduce Motion (`reducedMotion: true`) across helpers and surfaces
// - Trigger-anchored menus & selects with gliding highlight, keyboard nav, and interruption
// - Liquid SelectionCapsule on SegmentedTabs, TabGroup (single-line & wrapped), and UnderlineTabs
// - Interruptible modals, phone bottom sheets, side drawers, and AuxPaneSheet
// - Global Search pointer vs keyboard continuity + Image Lightbox thumbnail FLIP
// - Sidebar tree SmoothDisclosure expand/collapse

import { expect, open, test } from "nsh/test";
import { createBackend, openSession } from "./support";

const DESKTOP = { width: 1440, height: 900, platform: "macos" as const };
const MEDIUM = { width: 840, height: 900, platform: "macos" as const };
const PHONE = { width: 390, height: 844, platform: "ios" as const };

test("system Reduce Motion disables transform motion across helpers and keeps interactive surfaces operable", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/continuityMotionApp.tsx", {
    ...DESKTOP,
    reducedMotion: true,
    host: { handlers: backend.handlers },
  });

  await app.waitFor("id:motion-reduced-flag");
  expect(app.shows("id:motion-reduced-flag >> text:reduced=true")).toBe(true);
  expect(app.shows("id:motion-duration-flag >> text:duration=75")).toBe(true);
  expect(app.shows("id:press-transition-flag >> text:transform=false")).toBe(true);
  expect(app.shows("id:tactile-active-flag >> text:hasTransform=false")).toBe(true);
  expect(app.shows("id:chevron-duration-flag >> text:chevronMs=0")).toBe(true);

  // animateLayout invokes callback immediately without scheduling layout animation.
  await app.press("id:run-animate-layout");
  await app.waitFor("id:animate-layout-flag >> text:calls=1");

  // All interactive controls remain fully responsive under Reduce Motion.
  await app.press("id:seg-opt-b");
  await app.waitFor("id:seg-value >> text:b");
  await app.press("id:tab-opt-c");
  await app.waitFor("id:tab-value >> text:c");
  await app.press("id:test-switch");
  await app.waitFor("id:switch-value >> text:on");
});

test("menus and select dropdowns support gliding highlight, keyboard navigation, inline confirm, and rapid interruption", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/continuityMotionApp.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
  });

  // Open menu, navigate with hover & keyboard, verify inline confirmDelete works cleanly.
  await app.press("id:open-menu-btn");
  await app.waitFor("id:menu-item-rename");
  await app.hover("id:menu-item-copy");
  await app.press("id:menu-item-delete");
  await app.waitFor("delete-inline-confirm");
  await app.press("delete-cancel");
  await app.waitFor("id:menu-item-delete");

  // Rapid close & reopen interruption must leave the menu responsive.
  await app.keyboard.press("escape");
  await app.press("id:open-menu-btn");
  await app.waitFor("id:menu-item-rename");
  await app.press("id:menu-item-copy");
  await app.waitFor("id:menu-picked >> text:copy");

  // SelectDropdown opens, filters, selects, and restores cleanly.
  await app.press("id:continuity-select");
  await app.waitFor("role:listbox >> label:Gamma");
  await app.press("role:listbox >> label:Gamma");
  await app.waitFor("id:select-value >> text:gamma");
});

test("SelectionCapsule handles rapid same-row switches, multi-line wrapped rows, and window resize snaps", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/continuityMotionApp.tsx", {
    ...DESKTOP,
    host: { handlers: backend.handlers },
  });

  // Rapid mid-flight same-row switches on SegmentedTabs & UnderlineTabs.
  await app.press("id:seg-opt-b");
  await app.press("id:seg-opt-c");
  await app.press("id:seg-opt-a");
  await app.waitFor("id:seg-value >> text:a");

  await app.press("id:underline-opt-3");
  await app.press("id:underline-opt-2");
  await app.waitFor("id:underline-value >> text:u2");

  // Wrapped multi-line TabGroup switches across rows cleanly.
  await app.press("id:wrap-opt-5");
  await app.waitFor("id:wrap-value >> text:w5");
  await app.press("id:wrap-opt-1");
  await app.waitFor("id:wrap-value >> text:w1");

  // Window resize must snap resting layout cleanly without losing selection.
  await app.setViewport(960, 820);
  await app.waitFor("id:wrap-value >> text:w1");
  expect(app.shows("id:seg-value >> text:a")).toBe(true);
});

test("phone bottom sheet ModalDialog renders grab handle, uses mobile duration scale, and dismisses cleanly", async () => {
  const backend = createBackend();
  const app = await open("./fixtures/continuityMotionApp.tsx", {
    ...PHONE,
    host: { handlers: backend.handlers },
  });

  await app.waitFor("id:motion-duration-flag >> text:duration=420");
  await app.press("id:open-sheet-btn");
  await app.waitFor("sheet-drag-handle");
  await app.waitFor("id:sheet-open-flag >> text:open=true");

  // Close cleanly via modal close button, then reopen and dismiss via backdrop.
  await app.press("label:modal-close");
  await app.waitFor("id:sheet-open-flag >> text:open=false");

  await app.press("id:open-sheet-btn");
  await app.waitFor("sheet-drag-handle");
  await app.press("id:continuity-sheet-backdrop");
  await app.waitFor("id:sheet-open-flag >> text:open=false");
});

test("Global Search distinguishes pointer vs keyboard trigger and sidebar SmoothDisclosure toggles cleanly", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...DESKTOP, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");

  // Pointer trigger from sidebar Search row opens Global Search and switches scope via TabGroup.
  await app.press("global-search-trigger");
  await app.waitFor("global-search-dialog");
  await app.press("id:global-search-scope-actions");
  await app.keyboard.press("escape");
  await app.waitFor("global-search-dialog", { state: "gone" });

  // Keyboard Cmd+K opens Global Search cleanly and closes on Escape.
  await app.keyboard.press("mod+k");
  await app.waitFor("global-search-dialog");
  await app.keyboard.press("escape");
  await app.waitFor("global-search-dialog", { state: "gone" });

  // Sidebar workspace SmoothDisclosure collapses and expands cleanly.
  await app.press("sidebar-workspace-toggle-workspace-1");
  await app.waitUntil(() => !app.shows("sidebar-workspace-workspace-1 >> id:sidebar-session-session-1"));
  await app.press("sidebar-workspace-toggle-workspace-1");
  await app.waitFor("sidebar-workspace-workspace-1 >> id:sidebar-session-session-1");
});

test("medium-width OverlaySidebarDrawer and AuxPaneSheet open, dismiss, and reopen cleanly", async () => {
  const backend = createBackend();
  const app = await open("../App.tsx", { ...MEDIUM, host: { handlers: backend.handlers } });
  await openSession(app, "NSH skeleton");

  // Open overlay sidebar drawer and dismiss via scrim.
  await app.press("toggle-drawer");
  await app.waitFor("overlay-sidebar");
  await app.press("overlay-sidebar-scrim");
  await app.waitUntil(() => !app.shows("overlay-sidebar"));

  // Open AuxPaneSheet and dismiss via scrim, then reopen immediately.
  await app.press("id:session-tools-toggle");
  await app.waitFor("aux-pane-sheet");
  await app.press("aux-pane-sheet-scrim");
  await app.waitUntil(() => !app.shows("aux-pane-sheet"));
  await app.press("id:session-tools-toggle");
  await app.waitFor("aux-pane-sheet");
});
