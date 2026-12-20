import { computed } from "nsh";
import { designControlColors, palette } from "../theme";

export const figurePaint = computed(() => {
  const controls = designControlColors();
  const colors = palette();
  return {
    ...colors,
    canvas: controls?.documentCanvas ?? colors.canvas,
    accent: controls?.accentDefault ?? colors.accent,
    info: controls?.statusInfo ?? colors.accent,
  };
});
