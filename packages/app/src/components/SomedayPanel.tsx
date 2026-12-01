/**
 * The Someday area.
 *
 * Below the week, undated tasks live in their own columns. The reference design
 * offers three or six; this app shows them in a single panel that scrolls, which
 * is simpler and behaves better on a phone while keeping the same idea: a place
 * for things that have no day yet.
 *
 * Tasks can be dragged out of Someday onto a day column, and into it from the
 * week, which is the main way the two areas interact.
 */

import { useState } from 'react';

import { METRICS, RADIUS, TYPE } from '../design/tokens.ts';
import type { TaskRow as TaskRowModel } from '../view/view-model.ts';
import { TaskRow } from './TaskRow.tsx';

export interface SomedayPanelProps {
  rows: TaskRowModel[];
  onToggle(row: TaskRowModel, next: boolean): void;
  onOpen(row: TaskRowModel, anchor: DOMRect): void;
  onCommitTitle(row: TaskRowModel, title: string): void;
  onCreate(title: string): void;
  onDragStart(row: TaskRowModel, event: React.PointerEvent): void;
  shouldSuppressClick?: () => boolean;
  draggingKey: string | null;
  readOnly?: boolean;
}

export function SomedayPanel({
  rows,
  onToggle,
  onOpen,
  onCommitTitle,
  onCreate,
  onDragStart,
  shouldSuppressClick,
  draggingKey,
  readOnly = false,
}: SomedayPanelProps) {
  const [draft, setDraft] = useState('');

  const submit = (): void => {
    const title = draft.trim();
    if (title.length > 0) onCreate(title);
    setDraft('');
  };

  return (
    <section
      className="minecal-someday"
      data-drop-zone="someday"
      style={{ marginTop: 40, paddingBottom: 64 }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          marginBottom: 10,
        }}
      >
        <h2
          style={{
            margin: 0,
            fontSize: TYPE.sm.size,
            lineHeight: `${TYPE.sm.lineHeight}px`,
            fontWeight: 500,
            color: 'var(--text-muted)',
            textTransform: 'uppercase',
            letterSpacing: 0.6,
          }}
        >
          Someday
        </h2>
        <span
          aria-hidden="true"
          style={{ flex: 1, height: 1, background: 'var(--rules-line, var(--ruled-line))' }}
        />
        <span
          style={{
            fontSize: TYPE.xs.size,
            lineHeight: `${TYPE.xs.lineHeight}px`,
            color: 'var(--text-faint)',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {rows.length}
        </span>
      </div>

      {/*
        A horizontal flow rather than one task per line.
        *
        * Undated tasks have no day column to align to, so a full-width row was
        * mostly empty space — a two-word task drew a band the width of the page.
        * Chips sized to their content pack several to a line and only wrap when
        * the line is full, which reads as a pool of things rather than a list with
        * a lot of blank paper beside it.
        *
        * `flexWrap: 'wrap'` is what does the packing; `gap` keeps the chips from
        * touching without needing margins that would collapse.
        */}
      <div
        className="minecal-someday-flow"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'flex-start',
          gap: '4px 8px',
          minHeight: METRICS.rowHeight,
          paddingTop: 4,
        }}
      >
        {rows.map((row) => (
          <TaskRow
            key={row.key}
            row={row}
            variant="chip"
            isFirst
            isDragging={draggingKey === row.key}
            onToggle={onToggle}
            onOpen={onOpen}
            onCommitTitle={onCommitTitle}
            onDragStart={onDragStart}
            shouldSuppressClick={shouldSuppressClick}
            readOnly={readOnly}
          />
        ))}
      </div>

      <div
        style={{
          height: METRICS.rowHeight,
          display: 'flex',
          alignItems: 'center',
          paddingLeft: 4,
          paddingRight: 8,
          marginTop: 2,
        }}
      >
        <input
          value={draft}
          placeholder="Add to Someday"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setDraft('');
              e.currentTarget.blur();
            }
          }}
          disabled={readOnly}
          style={{
            flex: 1,
            minWidth: 0,
            border: 'none',
            outline: 'none',
            background: 'transparent',
            padding: '4px 12px',
            fontSize: TYPE.task.size,
            lineHeight: `${TYPE.task.lineHeight}px`,
            minHeight: 28,
            borderRadius: RADIUS.task,
          }}
        />
      </div>
    </section>
  );
}
