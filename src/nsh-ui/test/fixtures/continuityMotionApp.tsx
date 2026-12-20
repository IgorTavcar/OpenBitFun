// Minimal self-contained fixture exercising Waves 1-6 motion primitives directly
// (Reduce Motion tokens, DropdownMenu, SelectDropdown, SegmentedTabs, TabGroup,
// UnderlineTabs, ToggleSwitch, and ModalDialog bottom sheet / desktop dialog).

import { Scroll, Text, View, effect, mount, signal, windowSize, type ViewRef } from "nsh";
import {
  MOTION_DURATION,
  animateLayout,
  motionDuration,
  motionReduced,
  pressTransition,
  rotatingChevronStyle,
  tactileActiveStyle,
} from "../../src/ui/motion";
import { DropdownMenu, ModalDialog, SelectDropdown, ToastHost } from "../../src/ui/overlays";
import { Button, SegmentedTabs, ToggleSwitch, UnderlineTabs } from "../../src/ui/primitives";
import { TabGroup } from "../../src/ui/TabGroup";
import { compactLayout, layout, palette, space } from "../../src/theme";

export default function ContinuityMotionApp() {
  effect(() => {
    const w = windowSize().width;
    if (w > 0) compactLayout.set(w <= layout.phoneMaxWidth);
  });
  const seg = signal<"a" | "b" | "c">("a");
  const tab = signal<"a" | "b" | "c">("a");
  const wrapTab = signal<"w1" | "w2" | "w3" | "w4" | "w5" | "w6">("w1");
  const underline = signal<"u1" | "u2" | "u3">("u1");
  const sw = signal(false);
  const layoutCalls = signal(0);
  const menuOpen = signal(false);
  const menuPicked = signal("");
  const menuAnchor = signal<ViewRef | null>(null);
  const selectVal = signal<"alpha" | "beta" | "gamma">("alpha");
  const sheetOpen = signal(false);

  const pressStyle = () => pressTransition(MOTION_DURATION.fast);
  const activeStyle = () => tactileActiveStyle(0.97, { opacity: 0.9 });
  const chevronStyle = () => rotatingChevronStyle(true);

  return (
    <View style={{ flex: 1, backgroundColor: palette().canvas }}>
      <Scroll style={{ flex: 1 }} contentStyle={{ padding: space.lg, gap: space.md }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <View testID="motion-reduced-flag"><Text>{`reduced=${motionReduced()}`}</Text></View>
          <View testID="motion-duration-flag"><Text>{`duration=${motionDuration(420, { desktopMs: 280 })}`}</Text></View>
          <View testID="press-transition-flag">
            <Text>{`transform=${String(pressStyle().transitionProperty ?? "").includes("transform")}`}</Text>
          </View>
          <View testID="tactile-active-flag">
            <Text>{`hasTransform=${Boolean(activeStyle().transform)}`}</Text>
          </View>
          <View testID="chevron-duration-flag">
            <Text>{`chevronMs=${String(chevronStyle().transitionDuration ?? "")}`}</Text>
          </View>
          <View testID="animate-layout-flag"><Text>{`calls=${layoutCalls()}`}</Text></View>
          <View testID="seg-value"><Text>{seg()}</Text></View>
          <View testID="tab-value"><Text>{tab()}</Text></View>
          <View testID="wrap-value"><Text>{wrapTab()}</Text></View>
          <View testID="underline-value"><Text>{underline()}</Text></View>
          <View testID="switch-value"><Text>{sw() ? "on" : "off"}</Text></View>
          <View testID="menu-picked"><Text>{menuPicked()}</Text></View>
          <View testID="select-value"><Text>{selectVal()}</Text></View>
          <View testID="sheet-open-flag"><Text>{`open=${sheetOpen()}`}</Text></View>
        </View>

        <Button
          testID="run-animate-layout"
          label="Run layout"
          onPress={() => animateLayout(() => layoutCalls.update(n => n + 1))}
        />

        <SegmentedTabs
          value={seg()}
          onChange={v => seg.set(v)}
          options={[
            { value: "a", label: "One", accessibilityLabel: "seg-a" },
            { value: "b", label: "Two", accessibilityLabel: "seg-b" },
            { value: "c", label: "Three", accessibilityLabel: "seg-c" },
          ]}
        />
        <View style={{ flexDirection: "row", gap: space.xs }}>
          <Button testID="seg-opt-a" label="Seg A" onPress={() => seg.set("a")} />
          <Button testID="seg-opt-b" label="Seg B" onPress={() => seg.set("b")} />
          <Button testID="seg-opt-c" label="Seg C" onPress={() => seg.set("c")} />
        </View>

        <TabGroup
          value={tab()}
          onChange={v => tab.set(v)}
          items={[
            { value: "a", label: "Alpha", testID: "tab-opt-a" },
            { value: "b", label: "Beta", testID: "tab-opt-b" },
            { value: "c", label: "Gamma", testID: "tab-opt-c" },
          ]}
        />

        <View style={{ width: 220 }}>
          <TabGroup
            wrap
            value={wrapTab()}
            onChange={v => wrapTab.set(v)}
            items={[
              { value: "w1", label: "First", testID: "wrap-opt-1" },
              { value: "w2", label: "Second", testID: "wrap-opt-2" },
              { value: "w3", label: "Third", testID: "wrap-opt-3" },
              { value: "w4", label: "Fourth", testID: "wrap-opt-4" },
              { value: "w5", label: "Fifth", testID: "wrap-opt-5" },
              { value: "w6", label: "Sixth", testID: "wrap-opt-6" },
            ]}
          />
        </View>

        <UnderlineTabs
          value={underline()}
          onChange={v => underline.set(v)}
          options={[
            { value: "u1", label: "First", accessibilityLabel: "underline-u1" },
            { value: "u2", label: "Second", accessibilityLabel: "underline-u2" },
            { value: "u3", label: "Third", accessibilityLabel: "underline-u3" },
          ]}
        />
        <View style={{ flexDirection: "row", gap: space.xs }}>
          <Button testID="underline-opt-1" label="U1" onPress={() => underline.set("u1")} />
          <Button testID="underline-opt-2" label="U2" onPress={() => underline.set("u2")} />
          <Button testID="underline-opt-3" label="U3" onPress={() => underline.set("u3")} />
        </View>

        <ToggleSwitch testID="test-switch" value={sw()} label="Enable" onChange={v => sw.set(v)} />

        <View ref={el => menuAnchor.set(el)} style={{ alignSelf: "flex-start" }}>
          <Button testID="open-menu-btn" label="Menu" onPress={() => menuOpen.update(v => !v)} />
          <DropdownMenu
            open={menuOpen()}
            anchor={menuAnchor()}
            onClose={() => menuOpen.set(false)}
            items={[
              { id: "rename", testID: "menu-item-rename", label: "Rename", onSelect: () => menuPicked.set("rename") },
              { id: "copy", testID: "menu-item-copy", label: "Copy", hint: "Copy details", onSelect: () => menuPicked.set("copy") },
              {
                id: "delete",
                testID: "menu-item-delete",
                label: "Delete",
                danger: true,
                separator: true,
                confirmDelete: true,
                onSelect: () => menuPicked.set("delete"),
              },
            ]}
          />
        </View>

        <SelectDropdown
          testID="continuity-select"
          searchable
          value={selectVal()}
          onChange={v => selectVal.set(v)}
          options={[
            { value: "alpha", label: "Alpha", description: "First option" },
            { value: "beta", label: "Beta", description: "Second option" },
            { value: "gamma", label: "Gamma", description: "Third option" },
          ]}
        />

        <Button testID="open-sheet-btn" label="Open Sheet" onPress={() => sheetOpen.set(true)} />
      </Scroll>

      <ModalDialog
        open={sheetOpen()}
        title="Continuity Sheet"
        accessibilityLabel="continuity-sheet"
        onClose={() => sheetOpen.set(false)}
      >
        <View style={{ gap: space.sm }}>
          <Text>Sheet content</Text>
          <Button testID="sheet-backdrop-dismiss-test" label="Keep clean" onPress={() => undefined} />
        </View>
      </ModalDialog>
      <ToastHost />
    </View>
  );
}

mount(ContinuityMotionApp);
