import { inputModality, mount, signal, Text, View } from "nsh";

function App() {
  const selected = signal("");
  return (
    <View style={{ padding: 20 }}>
      <View selectable onSelectionChange={({ text }) => selected.set(text)}>
        <Text style={{ userSelect: "text" }}>Drag across these words to select them</Text>
      </View>
      <View focusable><Text>Action</Text></View>
      <Text>{inputModality() ?? "unknown"}</Text>
      <Text>{selected() ? "Selection active" : "Selection empty"}</Text>
    </View>
  );
}

mount(App);
