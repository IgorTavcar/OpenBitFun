import type { VisualTable } from './document';

export function VisualStackTrace({
  columns,
  rows,
  selected,
  select,
  formatLine,
}: VisualTable & {
  selected: number;
  select: (row: number) => void;
  formatLine: (line: number) => string;
}) {
  const [name, file, line, source] = rows[selected];
  return (
    <>
      <ol className="visual-answer__frames" aria-label={columns[0]}>
        {rows.map(([fn, path, lineNumber], index) => (
          <li key={index}>
            <button type="button" aria-pressed={index === selected} onClick={() => select(index)}>
              {String(fn)} · {String(path)}:{formatLine(Number(lineNumber))}
            </button>
          </li>
        ))}
      </ol>
      <div aria-live="polite">
        <strong>{String(name)}</strong>{' '}
        <code>{String(file)}:{formatLine(Number(line))}</code>
        {typeof source === 'string' && <pre><code>{source}</code></pre>}
      </div>
    </>
  );
}
