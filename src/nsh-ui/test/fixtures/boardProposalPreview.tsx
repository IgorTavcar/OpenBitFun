import { mount, signal, View } from "nsh";
import { BoardProposalPreview } from "../../src/ui/BoardProposalPreview";

const picture = {
  src: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI2NDAiIGhlaWdodD0iNDgwIi8+",
  width: 640,
  height: 480,
};

mount(() => {
  const open = signal(true);
  return (
    <If when={open()} else={<View testID="board-editor-restored" style={{ flex: 1 }} />}>
      <BoardProposalPreview preview={{ id: "proposal", background: "", picture }}
        viewport={{ width: 320, height: 240 }} onError={() => {}} onClose={() => open.set(false)} />
    </If>
  );
});
