import { Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { VisualTable } from './document';
import { VisualStackTrace } from './VisualStackTrace';

declare const FIGURE_WIDGET_STYLE: string;

class WidgetErrorBoundary extends Component<{ message: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  render() {
    return this.state.failed ? <p role="alert">{this.props.message}</p> : this.props.children;
  }
}

function figureRoot(root: HTMLElement, unavailable: string) {
  if (!document.getElementById('openbitfun-figure-widget-style')) {
    const style = document.createElement('style');
    style.id = 'openbitfun-figure-widget-style';
    style.textContent = FIGURE_WIDGET_STYLE;
    document.head.append(style);
  }
  root.classList.add('figure-widget');
  const mounted = createRoot(root);
  return {
    render: (children: ReactNode) => mounted.render(
      <WidgetErrorBoundary message={unavailable}>{children}</WidgetErrorBoundary>,
    ),
    dispose: () => mounted.unmount(),
  };
}

export function mountLegacyView(root: HTMLElement, props: {
  table: VisualTable;
  unavailable: string;
  selected: number;
  select: (row: number) => void;
  formatLine: (line: number) => string;
}) {
  const { table, unavailable, selected, select, formatLine } = props;
  const { render, dispose } = figureRoot(root, unavailable);
  const setSelected = (row: number) => render(
    <div className="visual-answer">
      <VisualStackTrace {...table} selected={row} select={select} formatLine={formatLine} />
    </div>,
  );
  setSelected(selected);
  return { dispose, setSelected };
}
