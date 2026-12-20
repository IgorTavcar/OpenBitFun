import { mount, Scroll, View } from "nsh";
import { Editor, Scrollbar } from "nsh/base";
import { palette, syncGlobalNativeTheme } from "../../src/theme";
import { createEditorStyles } from "../../src/ui/markdown";
import { MarkdownDocumentEditor, MarkdownPreview } from "../../src/ui/markdownEditor";

const setTheme = Scrollbar.setTheme;
Scrollbar.setTheme = theme => setTheme(theme ? {
  ...theme,
  vertical: { ...theme.vertical, accessibilityLabel: "vertical-track" },
} : theme);
syncGlobalNativeTheme();

const lines = Array.from({ length: 100 }, (_, i) => "const line" + i + " = " + i + ";");
const markdown = lines.join("\n\n");

function FileViews() {
  return (
    <View style={{ flex: 1, padding: 16, gap: 16, backgroundColor: palette().canvas }}>
      <View testID="source" style={{ flex: 1, minHeight: 0 }}>
        <Editor value={lines.join("\n")} language="typescript" styles={createEditorStyles()} style={{ flex: 1, minHeight: 0 }} />
      </View>
      <View testID="visual" style={{ flex: 1, minHeight: 0 }}>
        <MarkdownDocumentEditor documentName="notes.md" documentKey="notes.md" text={markdown} onChange={() => {}} />
      </View>
      <Scroll testID="preview" style={{ flex: 1, minHeight: 0 }}>
        <MarkdownPreview markdown={markdown} />
      </Scroll>
    </View>
  );
}

mount(FileViews);
