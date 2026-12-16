export interface WorkbenchTabLayoutInput {
  count: number;
  availableWidth: number;
  tabHeight: number;
  dividerStride: number;
  contentPaddingX: number;
  /** Maximum / default width of each tab (defaults to `tabHeight * 6`). */
  maxTabWidth?: number;
  /** Minimum readable width when compressing 2+ tabs before entering horizontal scroll. */
  minTabWidth?: number;
  /** Minimum width when only a single tab is open so it shrinks without scroll arrows. */
  singleTabMinWidth?: number;
}

export interface WorkbenchTabMetrics {
  tabWidth: number;
  contentWidth: number;
  overflows: boolean;
}

export interface WorkbenchTabSpan {
  /** Left scroll target in scroll-content coordinates (0 for the first tab). */
  revealLeft: number;
  /** Right edge in scroll-content coordinates including trailing padding. */
  revealRight: number;
}

/**
 * Computes deterministic equal-width tab sizing and overflow state from the outer
 * strip width (independent of inline scroll buttons, preventing layout oscillation).
 *
 * Tabs compress evenly down to a readable floor before entering horizontal scroll.
 */
export function computeWorkbenchTabMetrics(input: WorkbenchTabLayoutInput): WorkbenchTabMetrics {
  const count = Math.max(0, Math.floor(input.count));
  const maxWidth = input.maxTabWidth ?? input.tabHeight * 6;
  if (count === 0) {
    return { tabWidth: maxWidth, contentWidth: 0, overflows: false };
  }
  const minWidth = Math.min(maxWidth, input.minTabWidth ?? Math.round(input.tabHeight * 3.6));
  const singleMinWidth = Math.min(minWidth, input.singleTabMinWidth ?? Math.round(input.tabHeight * 2.2));
  const overhead = input.contentPaddingX * 2 + Math.max(0, count - 1) * input.dividerStride;
  if (input.availableWidth <= 0) {
    return {
      tabWidth: maxWidth,
      contentWidth: overhead + count * maxWidth,
      overflows: false,
    };
  }
  const floor = count === 1 ? singleMinWidth : minWidth;
  const share = Math.floor((input.availableWidth - overhead) / count);
  const tabWidth = Math.max(floor, Math.min(maxWidth, share));
  const contentWidth = overhead + count * tabWidth;
  return {
    tabWidth,
    contentWidth,
    overflows: contentWidth > input.availableWidth + 1,
  };
}

/**
 * Returns the exact horizontal span of the tab at `index` inside the `<Scroll>` content.
 */
export function computeWorkbenchTabSpan(params: {
  index: number;
  tabWidth: number;
  dividerStride: number;
  contentPaddingX: number;
}): WorkbenchTabSpan {
  const index = Math.max(0, Math.floor(params.index));
  const rawLeft = params.contentPaddingX + index * (params.tabWidth + params.dividerStride);
  return {
    revealLeft: index === 0 ? 0 : Math.max(0, rawLeft - params.contentPaddingX),
    revealRight: rawLeft + params.tabWidth + params.contentPaddingX,
  };
}

/**
 * Computes the scroll offset required to keep an active tab visible without
 * fighting valid manual scroll positions or pushing the active tab's leading
 * edge off-screen when the viewport is narrower than a single tab.
 */
export function computeRevealScrollX(params: {
  revealLeft: number;
  revealRight: number;
  viewportWidth: number;
  currentX: number;
  maxScrollX: number;
}): number {
  const { revealLeft, revealRight, viewportWidth, currentX, maxScrollX } = params;
  if (maxScrollX <= 0 || viewportWidth <= 0) return 0;
  const clampedCurrent = Math.max(0, Math.min(maxScrollX, currentX));
  if (revealRight - revealLeft >= viewportWidth) {
    return Math.max(0, Math.min(maxScrollX, revealLeft));
  }
  if (revealLeft < clampedCurrent) {
    return Math.max(0, Math.min(maxScrollX, revealLeft));
  }
  if (revealRight > clampedCurrent + viewportWidth) {
    return Math.max(0, Math.min(maxScrollX, revealRight - viewportWidth));
  }
  return clampedCurrent;
}

/**
 * Clamps a scroll offset to the valid `[0, maxScrollX]` range (returning `0`
 * whenever the strip no longer overflows).
 */
export function computeClampedScrollX(currentX: number, maxScrollX: number): number {
  if (maxScrollX <= 0) return 0;
  return Math.max(0, Math.min(maxScrollX, currentX));
}
