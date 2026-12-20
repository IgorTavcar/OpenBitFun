import { sizeToken, type UiAppearance } from "./appearance";

export function browserCalendarStyles(appearance: UiAppearance): string {
  const gap = sizeToken("space.2", appearance);
  const sectionGap = sizeToken("space.3", appearance);
  return `
  .obf-calendar { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; overflow-wrap: anywhere; gap: ${sectionGap}px; }
  .obf-calendar__controls { display: flex; align-items: center; flex-wrap: wrap; gap: ${gap}px; }
  .obf-calendar__controls :is(button, select) { max-width: 100%; }
  .obf-calendar__days {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 8rem), 1fr));
    gap: ${gap}px;
  }`;
}
