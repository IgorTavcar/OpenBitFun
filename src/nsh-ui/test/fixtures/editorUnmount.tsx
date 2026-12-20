import { mount, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { PromptReferenceEditor } from "../../src/ui/PromptReferenceEditor";

function UnmountEditor() {
  const editing = signal(true);
  const draft = signal("");
  const submitted = signal(false);
  return (
    <View style={{ flex: 1, padding: 80 }}>
      <If when={editing()}>
        <PromptReferenceEditor draft={draft} inputLabel="edit" placeholder=""
          fontSize={14} lineHeight={20} minHeight={20} maxHeight={100} disabled={false}
          onChange={value => draft.set(value)} onSubmit={() => editing.set(false)} />
      </If>
      <Input accessibilityLabel="next-field" style={{ height: 30 }} onSubmit={() => submitted.set(true)} />
      <If when={submitted()}><Text>Submitted ordinary input</Text></If>
    </View>
  );
}
mount(UnmountEditor);
