import { expect, test } from "nsh/test";
import type { ContextMenuEvent, Point } from "nsh";
import { createContextMenuTrigger } from "../src/ui/touchInteraction";

function menu() {
  const positions: Point[] = [];
  const trigger = createContextMenuTrigger(point => positions.push(point));
  const event = (x: number) => ({
    pagePosition: { x, y: 32 },
    position: { x, y: 0 },
    modifiers: { control: false, alt: false, shift: false, platform: false, altGraph: false },
  });
  return {
    positions,
    context: (x: number, pointerType: ContextMenuEvent["pointerType"] = "touch") =>
      trigger.onContextMenu({ ...event(x), pointerType }),
    hold: (x: number) => trigger.onLongPress({ ...event(x), clickCount: 1 }),
  };
}

test("a quick second right click reopens a menu at the same spot", () => {
  const m = menu();
  m.context(20, "mouse");
  m.context(20, "mouse");
  m.context(40, "mouse");
  expect(m.positions.map(p => p.x)).toEqual([20, 20, 40]);
});

test("a touch hold and its context event count once in either order and consume only one pair", () => {
  const m = menu();
  m.hold(20);
  m.context(21);
  m.context(20);
  m.hold(21);
  m.hold(20);
  m.hold(20);
  expect(m.positions.map(p => p.x)).toEqual([20, 20, 20, 20]);
});

test("a different position or a keyboard menu request is a new action", () => {
  const m = menu();
  m.hold(20);
  m.context(80);
  m.hold(140);
  m.context(140, null);
  expect(m.positions.map(p => p.x)).toEqual([20, 80, 140, 140]);
});
