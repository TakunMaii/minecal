/**
 * A single day column.
 *
 * The heading carries the date and the "today" marker; below it is an unbounded
 * list of task rows followed by permission to add one. Clicking empty space in
 * the column adds a task on that day, which is the primary way tasks get created.
 *
 * The ruled lines continue into the empty area below the last task, so the column
 * always reads as a page rather than a shrinking list.
 */

import { useCallback, useRef, useState } from 'react';

import { dayOfWeek, toUTC, weekdayLabel } from '@minecal/shared';

import { METRICS, OPACITY } from '../design/tokens.ts';
import type { DayColumn as DayColumnModel, TaskRow as TaskRowModel } from '../view/view-model.ts';
import { TaskRow } from './TaskRow.tsx';

export interface DayColumnProps {
  column: DayColumnModel;
  onToggle(row: TaskRowModel, next: boolean): void;
  onOpen(row: TaskRowModel, anchor: DOMRect): void;
  onCommitTitle(row: TaskRowModel, title: string): void;
  onCreate(date: string, title: string): void;
  onDragStart(row: TaskRowModel, event: React.PointerEvent): void;
  shouldSuppressClick?: () => boolean;
  draggingKey: string | null;
  dropIndex: number | null;
  onRegisterBody(date: string, el: HTMLElement | null): void;
  readOnly?: boolean;
}

export function DayColumn({
  column,
  onToggle,
  onOpen,
  onCommitTitle,
  onCreate,
  onDragStart,
  shouldSuppressClick,
  draggingKey,
  dropIndex,
  onRegisterBody,
  readOnly = false,
}: DayColumnProps) {
  const [composing, setComposing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  const dayNumber = toUTC(column.date).getUTCDate();
  const label = weekdayLabel(column.date);
  const weekend = column.weekend;

  const beginCompose = useCallback(() => {
    if (readOnly) return;
    setComposing(true);
    setDraft('');
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [readOnly]);

  const submit = useCallback(() => {
    const title = draft.trim();
    if (title.length > 0) onCreate(column.date, title);
    setDraft('');
    // Stay in compose mode so Enter can keep adding, exactly like the reference.
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [column.date, draft, onCreate]);

  return (
    <div
      className="minecal-day"
      data-date={column.date}
      data-weekend={weekend ? 'true' : 'false'}
      style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}
    >
      {/* Heading */}
      <div
        style={{
          height: METRICS.dayHeadingHeight,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          paddingBottom: 12,
          opacity: weekend ? OPACITY.weekendLabel : 1,
        }}
      >
        <span
          style={{
            fontSize: 14,
            lineHeight: '18px',
            fontWeight: 400,
            color: 'var(--text-muted)',
            textTransform: 'none',
          }}
        >
          {label}
        </span>

        <span
          style={{
            width: METRICS.todayCircle,
            height: METRICS.todayCircle,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: '50%',
            background: column.isToday ? 'var(--primary-accent)' : 'transparent',
            color: column.isToday ? 'var(--primary-background)' : 'var(--primary-text)',
            fontSize: 14,
            lineHeight: '18px',
            fontWeight: column.isToday ? 700 : 400,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {dayNumber}
        </span>

        {/* The rule under the heading turns accent-coloured for today. */}
        <span
          aria-hidden="true"
          style={{
            flex: 1,
            height: 1,
            background: column.isToday ? 'var(--primary-accent)' : 'var(--ruled-line)',
          }}
        />
      </div>

      {/* Rows plus the ruled continuation into empty space. */}
      <div
        ref={(el) => onRegisterBody(column.date, el)}
        className="minecal-day-body"
        onDoubleClick={(event) => {
          // Only when the click missed a row, so double-clicking a task to rename
          // it does not also spawn a new one.
          if ((event.target as HTMLElement).closest('.minecal-row')) return;
          beginCompose();
        }}
        style={{
          flex: 1,
          // A real floor, not zero. `flex: 1` makes the body fill the column,
          // and the column now stretches to the full grid height; this floor
          // covers the remaining case of a very short window, where the column
          // would otherwise shrink to nothing and leave no area to click into.
          // It cannot be left to CSS, because this inline style would win.
          minHeight: `calc(var(--row-height) * 6)`,
          position: 'relative',
          opacity: weekend ? OPACITY.weekend + 0.3 : 1,
          // The ruled paper continues below the last row.
          backgroundImage: 'linear-gradient(to top, var(--ruled-line) 1px, transparent 1px)',
          backgroundSize: `100% ${METRICS.rowHeight}px`,
          backgroundRepeat: 'repeat-y',
          backgroundPositionY: `${METRICS.rowHeight}px`,
        }}
      >
        {column.rows.map((row, index) => (
          <TaskRow
            key={row.key}
            row={row}
            isFirst={index === 0}
            isDragging={draggingKey === row.key}
            isDropTarget={dropIndex === index && draggingKey !== row.key}
            onToggle={onToggle}
            onOpen={onOpen}
            onCommitTitle={onCommitTitle}
            onDragStart={onDragStart}
            shouldSuppressClick={shouldSuppressClick}
            readOnly={readOnly}
          />
        ))}

        {/* A drop zone after the final row. */}
        {dropIndex === column.rows.length && draggingKey !== null ? (
          <div
            aria-hidden="true"
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top: column.rows.length * METRICS.rowHeight,
              height: 2,
              background: 'var(--primary-accent)',
            }}
          />
        ) : null}

        {composing ? (
          <div
            style={{
              height: METRICS.rowHeight,
              display: 'flex',
              alignItems: 'center',
              paddingLeft: 4,
              paddingRight: 8,
              backgroundImage:
                'linear-gradient(to top, var(--ruled-line) 1px, transparent 1px)',
              backgroundSize: `100% ${METRICS.rowHeight}px`,
            }}
          >
            <input
              ref={inputRef}
              value={draft}
              placeholder="New task"
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => {
                // Commit whatever is typed, then leave compose mode.
                const title = draft.trim();
                if (title.length > 0) onCreate(column.date, title);
                setDraft('');
                setComposing(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submit();
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setDraft('');
                  setComposing(false);
                }
                if (e.key === 'Tab') {
                  // Tab commits and moves on, so a list can be typed quickly.
                  e.preventDefault();
                  submit();
                }
              }}
              style={{
                flex: 1,
                minWidth: 0,
                border: 'none',
                outline: 'none',
                background: 'var(--task-fill)',
                borderRadius: 48,
                padding: '4px 12px',
                fontSize: 15,
                lineHeight: '20px',
                minHeight: 28,
              }}
            />
          </div>
        ) : (
          /*
           * A click target for the empty row immediately after the last task.
           *
           * Deliberately only one row tall and placed *after* the rows, not over
           * the whole column: covering the full body would swallow the
           * double-click that composes a task, and would also sit on top of the
           * rows themselves. The rest of the ruled area is handled by the body's
           * own double-click handler.
           */
          <button
            type="button"
            aria-label={`Add a task on ${column.date}`}
            onClick={beginCompose}
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top: column.rows.length * METRICS.rowHeight,
              height: METRICS.rowHeight,
              padding: 0,
              border: 'none',
              background: 'none',
              cursor: 'text',
            }}
          />
        )}
      </div>
    </div>
  );
}

/** Weekday index of a date, exposed for tests. */
export { dayOfWeek };
