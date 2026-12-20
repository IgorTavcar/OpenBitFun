import "../../src/agentEvents";
import { mount, signal, Text, View } from "nsh";
import { BASE_FONT_SIZE, palette, space, textSize, textStyle, uiFontBasePx } from "../../src/theme";
import { Button, IconButton, SearchField, SegmentedTabs, TextField, ToggleSwitch } from "../../src/ui/primitives";
import { TabGroup } from "../../src/ui/TabGroup";

function Controls() {
  const query = signal("OpenBitFun");
  const tab = signal("recent");
  const busy = signal(false);
  const enabled = signal(false);
  return (
    <View style={{ flex: 1, gap: space.lg, padding: space.xxl, backgroundColor: palette().surfaceElevated }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Button testID="reference-button" label="Search 搜索" size="md" variant="primary"
          leadingIcon="search" trailingIcon="chevron-right" onPress={() => undefined} />
        <IconButton testID="reference-icon-xs" icon="close" accessibilityLabel="Close menu" size="xs"
          onPress={() => undefined} />
        <IconButton testID="reference-icon-standard" icon="search" accessibilityLabel="Find" size="standard"
          onPress={() => undefined} />
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Button testID="reference-fill" label="Apply changes" size="sm" variant="fill" leadingIcon="check"
          trailingIcon="chevron-right" loading={busy()} onPress={() => busy.set(true)} />
        <Button testID="reference-quiet" label="Dismiss" size="sm" variant="quiet" onPress={() => undefined} />
        <Button testID="reference-glass" label="Preview" size="sm" variant="glass" onPress={() => undefined} />
        <Button testID="reference-text" label="Learn more" size="sm" variant="text" onPress={() => undefined} />
        <IconButton testID="reference-annotation" icon="info" size="xs" variant="annotation"
          accessibilityLabel="Information" onPress={() => undefined} />
        <IconButton testID="reference-round" icon="arrow-up" variant="primary" shape="circle"
          accessibilityLabel="Send" loading={busy()} onPress={() => undefined} />
      </View>
      <TextField accessibilityLabel="Reference text field" value={query()} onChange={query.set} />
      <SearchField testID="reference-field" accessibilityLabel="Reference search" value={query()} onChange={query.set}
        clearTestID="reference-clear" />
      <TabGroup value={tab()} onChange={tab.set} size="sm" accessibilityLabel="Search scope"
        items={[{ value: "recent", label: "Recent", testID: "reference-tab" }, { value: "all", label: "All" }]} />
      <SearchField testID="reference-panel" variant="panel" accessibilityLabel="Read-only search" value="Saved query"
        readonly onChange={() => undefined} clearTestID="reference-panel-clear"
        footer={<Text style={{ ...textStyle("caption"), padding: space.sm }}>Search this project</Text>} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <ToggleSwitch checked={enabled()} testID="reference-switch" accessibilityLabel="Enable notifications" onChange={enabled.set} />
        <ToggleSwitch value={enabled()} disabled testID="reference-disabled-switch" label="Read-only notifications" onChange={enabled.set} />
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Button testID="reference-resize" label="Resize" size="sm"
          onPress={() => uiFontBasePx.set(uiFontBasePx() === 20 ? BASE_FONT_SIZE : 20)} />
        <SegmentedTabs size="xs" value={tab()} onChange={tab.set}
          options={[{ value: "recent", label: "预览", testID: "reference-segment" }, { value: "all", label: "Source" }]} />
        <TextField testID="reference-heading" accessibilityLabel="Heading" size="sm" fontSize={textSize(22)}
          value={query()} onChange={query.set} />
      </View>
    </View>
  );
}

mount(Controls);
