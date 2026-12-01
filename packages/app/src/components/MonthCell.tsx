/**
 * A day cell in the month grid.
 *
 * Deliberately compact: a month shows 42 cells at once, so a cell gets a date
 * number and a short list of task titles. Anything longer would be unreadable at
 * this density, which is why clicking a cell opens the day rather than trying to
 * show everything in place.
 */

import { COLOR_HEX, COLOR_TEXT, toUTC } from '@minecal/shared';

import { METRICS, MOTION, OPACITY, RADIUS, TYPE } from '../design/tokens.ts';
import type { MonthDayCell, TaskRow as TaskRowModel } from '../view/view-model.ts';

export interface MonthCellProps {
  cell: MonthDayCell;
  /** How many tasks to show before summarising the rest. */
  maxRows: number;
  onOpen(row: TaskRowModel, anchor: DOMRect): void;
  /** Toggle a task straight from the month view. */
  onToggle(row: TaskRowModel, next: boolean): void;
  /** Open this day in the week view. */
  onOpenDay(date: string): void;
  onDragStart(row: TaskRowModel, event: React.PointerEvent): void;
  draggingKey: string | null;
  isDropTarget: boolean;
  onRegisterCell(date: string, el: HTMLElement | null): void;
}

export function MonthCell({
  cell,
  maxRows,
  onOpen,
  onToggle,
  onOpenDay,
  onDragStart,
  draggingKey,
  isDropTarget,
  onRegisterCell,
}: MonthCellProps) {
  const dayNumber = toUTC(cell.date).getUTCDate();
  const shown = cell.rows.slice(0, maxRows);
  const hidden = cell.rows.length - shown.length;

  return (
    <div
      ref={(el) => onRegisterCell(cell.date, el)}
      className="minecal-month-cell"
      data-date={cell.date}
      data-in-month={cell.inMonth ? 'true' : 'false'}
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
        minWidth: 0,
        minHeight: 96,
        padding: '4px 5px 5px',
        // Days outside the month are dimmed rather than hidden, so the grid reads
        // as a continuous calendar.
        opacity: cell.inMonth ? 1 : OPACITY.weekend + 0.25,
        background: isDropTarget ? 'var(--surface-hover)' : 'transparent',
        borderRadius: RADIUS.s,
        borderTop: '1px solid var(--ruled-line)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <button
          type="button"
          onClick={() => onOpenDay(cell.date)}
          title={`Open ${cell.date} in the week view`}
          style={{
            width: METRICS.todayCircle,
            height: METRICS.todayCircle,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: '50%',
            background: cell.isToday ? 'var(--primary-accent)' : 'transparent',
            color: cell.isToday ? 'var(--primary-background)' : 'var(--primary-text)',
            fontSize: TYPE.sm.size,
            fontWeight: cell.isToday ? 700 : 400,
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {dayNumber}
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
        {shown.map((row) => (
          <button
            key={row.key}
            type="button"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              onDragStart(row, event);
            }}
            onClick={(event) => {
              event.stopPropagation();
              const el = event.currentTarget.getBoundingClientRect();
              onOpen(row, el);
            }}
            onDoubleClick={(event) => {
              // Double-click ticks, matching the week view's tick affordance in
              // the one place a tick would be too small to hit.
              event.stopPropagation();
              onToggle(row, !row.completed);
            }}
            data-dragging={draggingKey === row.key ? 'true' : 'false'}
            style={{
              display: 'block',
              width: '100%',
              textAlign: 'left',
              padding: '1px 5px',
              borderRadius: RADIUS.s,
              background: row.color ? COLOR_HEX[row.color] : 'var(--task-fill)',
              color: row.color ? COLOR_TEXT[row.color] : 'var(--primary-text)',
              fontSize: TYPE.micro.size,
              lineHeight: `${TYPE.micro.lineHeight}px`,
              overflow: 'hidden',
              whiteSpace: 'nowrap',
              textOverflow: 'ellipsis',
              textDecoration: row.completed ? 'line-through' : 'none',
              opacity: row.completed ? OPACITY.completed : draggingKey === row.key ? 0.4 : 1,
              transition: `opacity ${MOTION.dropMs}ms ${MOTION.easeOut}`,
              cursor: 'grab',
              userSelect: 'text',
            }}
            title={row.title || 'Untitled'}
          >
            {row.time ? `${row.time} ` : ''}
            {row.title || 'Untitled'}
            {row.recurring ? ' ↻' : ''}
          </button>
        ))}

        {hidden > 0 ? (
          <button
            type="button"
            onClick={() => onOpenDay(cell.date)}
            style={{
              textAlign: 'left',
              padding: '1px 5px',
              fontSize: TYPE.micro.size,
              lineHeight: `${TYPE.micro.lineHeight}px`,
              color: 'var(--text-muted)',
              borderRadius: RADIUS.s,
            }}
          >
            +{hidden} more
          </button>
        ) : null}
      </div>

      {/* A drop line, shown only while a task is being dragged over this day. */}
      {isDropTarget ? (
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: 4,
            right: 4,
            top: 0,
            height: 2,
            background: 'var(--primary-accent)',
            borderRadius: 1,
          }}
        />
      ) : null}
    </div>
  );
}
