import { mount, signal, Text, View } from "nsh";
import { ContextMenuOverlay, DropdownMenu, SelectDropdown, type DropdownMenuItem } from "../../src/ui/overlays";
import { textSize } from "../../src/theme";

const short = "从文件添加图片";
const long = "Add a reference from workspace";

function App() {
  const mode = signal("short");
  const label = () => mode() === "short" ? short : long;
  const items = (): DropdownMenuItem[] => mode() === "mixed"
    ? [
        { id: "with-icon", icon: "copy", label: "复制", onSelect: () => mode.set("closed") },
        { id: "without-icon", label: "无图标项", onSelect: () => mode.set("closed") },
      ]
    : [
        { id: "reference", icon: "image", label: label(), onSelect: () => mode.set("closed") },
        { id: "remove", icon: "trash", label: "删除", confirmDelete: true, confirmLabel: "Remove workspace" },
      ];
  return (
    <View style={{ flex: 1, alignItems: "flex-start" }}>
      <Text testID="short-text" style={{ fontSize: textSize(13) }}>{short}</Text>
      <Text testID="long-text" style={{ fontSize: textSize(13) }}>{long}</Text>
      <Text testID="confirm-text" style={{ fontSize: textSize(12), fontWeight: "600" }}>Remove workspace</Text>
      <View role="button" accessibilityLabel="context" onPress={() => mode.set("context")}><Text>Context</Text></View>
      <View role="button" accessibilityLabel="mixed" onPress={() => mode.set("mixed")}><Text>Mixed</Text></View>
      <SelectDropdown testID="select" options={[{ value: "s", label: short }]} value="s" onChange={() => {}} />
      <DropdownMenu open={mode() === "short" || mode() === "mixed"} items={items()} anchor={{ x: 8, y: 100 }} onClose={() => mode.set("closed")} />
      <ContextMenuOverlay open={mode() === "context"} items={items()} position={{ x: 8, y: 100 }} onClose={() => mode.set("closed")} />
    </View>
  );
}

mount(App);
