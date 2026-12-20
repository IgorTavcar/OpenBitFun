import { expect, test } from "nsh/test";
import {
  computeClampedScrollX,
  computeRevealScrollX,
  computeWorkbenchTabMetrics,
  computeWorkbenchTabSpan,
} from "../src/ui/workbenchTabLayout";

const BASE = {
  tabHeight: 30,
  dividerStride: 5,
  contentPaddingX: 4,
};

test("workbench tabs use full default width when the strip has plenty of space", () => {
  const two = computeWorkbenchTabMetrics({ ...BASE, count: 2, availableWidth: 600 });
  expect(two).toEqual({ tabWidth: 180, contentWidth: 373, overflows: false });

  const four = computeWorkbenchTabMetrics({ ...BASE, count: 4, availableWidth: 800 });
  expect(four).toEqual({ tabWidth: 180, contentWidth: 743, overflows: false });

  const empty = computeWorkbenchTabMetrics({ ...BASE, count: 0, availableWidth: 600 });
  expect(empty).toEqual({ tabWidth: 180, contentWidth: 0, overflows: false });
});

test("workbench tabs compress evenly down to the readable floor before entering scroll mode", () => {
  // Narrow 360px split conversation pane leaves ~242px for the tab scroll area:
  // two tabs compress smoothly to 114px and fit completely without overflowing.
  const narrowTwo = computeWorkbenchTabMetrics({ ...BASE, count: 2, availableWidth: 242 });
  expect(narrowTwo.tabWidth).toBe(114);
  expect(narrowTwo.contentWidth).toBe(241);
  expect(narrowTwo.overflows).toBe(false);

  // Below the 2-tab compression floor (229px), tabs lock at 108px and switch to scroll.
  const overflowingTwo = computeWorkbenchTabMetrics({ ...BASE, count: 2, availableWidth: 200 });
  expect(overflowingTwo.tabWidth).toBe(108);
  expect(overflowingTwo.contentWidth).toBe(229);
  expect(overflowingTwo.overflows).toBe(true);

  // A lone tab compresses further before overflowing so a single tab avoids useless scroll arrows.
  const loneNarrow = computeWorkbenchTabMetrics({ ...BASE, count: 1, availableWidth: 96 });
  expect(loneNarrow.tabWidth).toBe(88);
  expect(loneNarrow.contentWidth).toBe(96);
  expect(loneNarrow.overflows).toBe(false);
});

test("tab span and reveal scroll never push an active tab's leading edge out of an ultra-narrow viewport", () => {
  const metrics = computeWorkbenchTabMetrics({ ...BASE, count: 2, availableWidth: 100 });
  expect(metrics).toEqual({ tabWidth: 108, contentWidth: 229, overflows: true });

  const firstSpan = computeWorkbenchTabSpan({ index: 0, tabWidth: metrics.tabWidth, dividerStride: 5, contentPaddingX: 4 });
  expect(firstSpan).toEqual({ revealLeft: 0, revealRight: 116 });

  const secondSpan = computeWorkbenchTabSpan({ index: 1, tabWidth: metrics.tabWidth, dividerStride: 5, contentPaddingX: 4 });
  expect(secondSpan).toEqual({ revealLeft: 113, revealRight: 229 });

  // Viewport (64px) is narrower than a single tab (116px): active tab 0 MUST stay pinned at x=0,
  // never scrolled right to chase its trailing edge.
  expect(computeRevealScrollX({
    ...firstSpan,
    viewportWidth: 64,
    currentX: 0,
    maxScrollX: metrics.contentWidth - 64,
  })).toBe(0);

  // When tab 1 is active in a 64px viewport, pin its leading edge instead of clipping its icon/title start.
  expect(computeRevealScrollX({
    ...secondSpan,
    viewportWidth: 64,
    currentX: 0,
    maxScrollX: metrics.contentWidth - 64,
  })).toBe(113);

  // Normal overflowing viewport (160px > 116px): tab 1 aligns its trailing edge cleanly.
  expect(computeRevealScrollX({
    ...secondSpan,
    viewportWidth: 160,
    currentX: 0,
    maxScrollX: metrics.contentWidth - 160,
  })).toBe(69);
});

test("clamped scroll resets to zero when widening past overflow and pulls back as maxScroll shrinks", () => {
  expect(computeClampedScrollX(120, 0)).toBe(0);
  expect(computeClampedScrollX(120, 48)).toBe(48);
  expect(computeClampedScrollX(32, 48)).toBe(32);
  expect(computeClampedScrollX(-10, 48)).toBe(0);
});
