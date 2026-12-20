import { colorScheme, signal, View } from "nsh";
import systemTokens from "../../design-tokens/dist/tokens.json";
import theme from "../../theme-openbitfun/dist/theme-data.json";
import solidMark from "../.nsh/openbitfun-app-mark.png";
import appIcon from "../.nsh/openbitfun-app-icon-256.png";
import { Button, ScrollArea, Select, TextLabel, UiTheme, token, type UiAppearance } from "../src/index";
import { componentNames, type ComponentName } from "../src/registry";
import { baseSpecimens } from "./BaseSpecimens";
import { flowSpecimens } from "./FlowSpecimens";
import { mobileSpecimens } from "./MobileSpecimens";
import { publicSpecimens } from "./PublicSpecimens";
import { specimenLabels, type SpecimenRenderer } from "./SpecimenLabels";

const items = componentNames.map(name => ({ value: name, title: name }));

function CatalogSpecimen(props: { name: ComponentName }) {
  const specimens = {
    ...baseSpecimens(), ...flowSpecimens(), ...mobileSpecimens(), ...publicSpecimens,
  } satisfies Record<ComponentName, SpecimenRenderer>;
  return <View testID={`specimen-${props.name}`} style={{ minWidth: 0, width: "100%", maxWidth: 860, alignSelf: "center" }}>
    {specimens[props.name](specimenLabels)}
  </View>;
}

function Catalog() {
  const selected = signal<ComponentName>(componentNames[0]);
  const move = (step: number) => selected.set(componentNames[(componentNames.indexOf(selected()) + step + componentNames.length) % componentNames.length]);
  return <View style={{ flex: 1, minHeight: 0, minWidth: 0, backgroundColor: token("color.surface.scene") }}>
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", padding: 16, gap: 8,
      borderBottomWidth: 1, borderBottomColor: token("color.border.subtle") }}>
      <TextLabel heading={1} weight="600">OpenBitFun Components</TextLabel>
      <Select label="Component" value={selected()} items={items} onChange={selected.set} />
      <Button label="Previous component" size="sm" variant="quiet" onPress={() => move(-1)} />
      <Button label="Next component" size="sm" variant="quiet" onPress={() => move(1)} />
    </View>
    <ScrollArea style={{ flex: 1 }} contentStyle={{ padding: 24 }}>
      <Each of={[selected()]} key={name => name}>{name => <CatalogSpecimen name={name()} />}</Each>
    </ScrollArea>
  </View>;
}

export default function App() {
  const appearance = (): UiAppearance => ({
    tokens: { ...systemTokens, ...(colorScheme() === "dark" ? theme.dark : theme.light) },
    fontFamily: systemTokens["font.family.sans"], monospace: systemTokens["font.family.mono"],
    artwork: { solidMark, appIcon },
  });
  return <UiTheme.Provider value={appearance()}><Catalog /></UiTheme.Provider>;
}
