import { mount, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { SelectDropdown } from "../../src/ui/overlays";

const options = [
  { value: "alpha", label: "Alpha" },
  { value: "bravo", label: "Bravo", disabled: true },
  { value: "beta", label: "Beta" },
  { value: "gamma", label: "Gamma" },
  { value: "delta", label: "Delta", disabled: true },
];
const catalog = Array.from({ length: 400 }, (_, i) => ({
  label: `Entry ${i}`, value: `id-${i}`, disabled: i === 399, separator: i % 25 === 0,
}));

function App() {
  const choice = signal("alpha");
  return (
    <View style={{ flex: 1, maxWidth: 360, padding: 24, gap: 20 }}>
      <Input autoFocus testID="before-select" multiline style={{ height: 80 }} />
      <SelectDropdown
        testID="plain-select"
        accessibilityLabel="Plain choice"
        options={options}
        value={choice()}
        onChange={value => choice.set(value)}
      />
      <SelectDropdown
        testID="filtered-select"
        accessibilityLabel="Filtered choice"
        searchable
        searchPlaceholder="Filter choices"
        options={options}
        value={choice()}
        onChange={value => choice.set(value)}
      />
      <Input testID="after-select" style={{ height: 32 }} />
      <SelectDropdown testID="catalog-select" options={catalog} value={choice()} onChange={choice.set} />
      <SelectDropdown testID="catalog-filter" searchable searchPlaceholder="Find entry"
        options={catalog} value={choice()} onChange={choice.set} />
      <Text>{`Saved: ${choice()}`}</Text>
    </View>
  );
}

mount(App);
