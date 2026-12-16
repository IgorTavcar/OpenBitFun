import { computed, List, OffscreenCanvas, Scroll, Text, View, type CanvasRenderingContext2D, type TextStyle } from "nsh";
import { DataTable as NativeDataTable, type DataTableProps } from "nsh/base";
import { sizeToken, textRecipe, token, useAppearance, uiFontWeight } from "./appearance";
import { desktopWheelLineHeight } from "./motion";

const rowHeight = 26;
const maxHeight = 384;
const largestColumn = 384;

export function DataGrid<T>(props: DataTableProps<T>) {
  const size = () => sizeToken("type.body.md.fontSize");
  return <NativeDataTable<T> {...props} fontFamily={props.fontFamily ?? useAppearance().fontFamily}
    fontSize={props.fontSize ?? useAppearance().scaleText?.(size()) ?? size()} />;
}

function DataTableRow(props: { values: readonly string[]; tracks: string; header?: boolean; cellStyle: TextStyle }) {
  return (
    <View role="row" style={{
      display: "grid", gridTemplateColumns: props.tracks, minHeight: rowHeight, alignItems: "center",
    }}>
      <Each of={props.values} key={(_, index) => index}>
        {value => (
          <Text role={props.header ? "columnheader" : "cell"}
            style={{ ...props.cellStyle, fontWeight: uiFontWeight(props.header ? "600" : "400"),
              textAlign: props.header ? "center" : "left", paddingHorizontal: 3, userSelect: "text" }}>
            {value()}
          </Text>
        )}
      </Each>
    </View>
  );
}

function measureColumnWidths(columns: readonly string[], rows: readonly (readonly string[])[], text: TextStyle) {
  const { fontFamily } = text;
  const fontSize = typeof text.fontSize === "number" ? text.fontSize : 14;
  let context: CanvasRenderingContext2D | undefined;
  try { context = new OffscreenCanvas(1, 1).getContext("2d"); }
  catch { /* Targets without offscreen canvases use the same layout estimate. */ }
  function width(value: string, weight: number) {
    const line = value.split("\n", 1)[0].slice(0, largestColumn);
    let measured = 0;
    if (context) {
      context.font = `${weight} ${fontSize}px ${fontFamily ?? "system-ui"}`;
      measured = context.measureText(line).width;
    }
    return Math.min(largestColumn, Math.max(24, Math.ceil((measured || line.length * fontSize * 0.58) + 6)));
  }
  const widths = columns.map(column => width(column, 600));
  // Fit the first viewport without laying out the virtual rows below it.
  for (const row of rows.slice(0, Math.floor(maxHeight / rowHeight))) {
    row.forEach((value, index) => {
      if (index < widths.length) widths[index] = Math.max(widths[index], width(value, 400));
    });
  }
  return widths;
}

/** A scrollable data table with a virtualized row viewport. */
export function DataTable(props: { columns: readonly string[]; rows: readonly (readonly string[])[]; cellStyle?: TextStyle }) {
  const style = () => props.cellStyle ?? { ...textRecipe("type.body.md"), color: token("color.content.primary") };
  const widths = computed(() => measureColumnWidths(props.columns, props.rows, style()));
  const tracks = () => widths().map(width => `${width}px`).join(" ");
  const tableWidth = () => widths().reduce((total, width) => total + width, 0);
  return (
    <Scroll wheelLineHeight={desktopWheelLineHeight()} horizontal scrollbar={true} style={{ alignSelf: "stretch", flexShrink: 0 }}>
      <List<readonly string[]> wheelLineHeight={desktopWheelLineHeight()} role="table" each={props.rows} keyExtractor={(_, index) => String(index)}
        estimatedItemSize={rowHeight} header={<DataTableRow values={props.columns} tracks={tracks()} cellStyle={style()} header />}
        style={{ width: tableWidth(), flexShrink: 0, height: Math.min(maxHeight, (props.rows.length + 1) * rowHeight) }}>
        {row => <DataTableRow values={row()} tracks={tracks()} cellStyle={style()} />}
      </List>
    </Scroll>
  );
}
