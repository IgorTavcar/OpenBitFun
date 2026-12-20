import { DataTable as LibraryDataTable } from "../../../../design-system/packages/nsh-ui/src/dataTable";
import { textStyle } from "../theme";

export function DataTable(props: { columns: readonly string[]; rows: readonly (readonly string[])[] }) {
  return <LibraryDataTable {...props} cellStyle={textStyle("body")} />;
}
