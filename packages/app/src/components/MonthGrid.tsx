/**
 * The month view.
 *
 * A conventional calendar grid: seven columns, whole weeks, with the neighbouring
 * months' days dimmed in the padding cells. Tasks appear as compact pills, and a
 * day with more than fits shows a "+N more" affordance rather than growing the
 * cell — which keeps every row the same height, so the grid stays readable.
 *
 * Drag and drop works here as it does in the week view, through the same
 * controller, so a task can be moved between days from either view.
 */

import { useMemo } from 'react';

import { weekdayHeadings } from '@minecal/shared';

import { METRICS, TYPE } from '../design/tokens.ts';
import type { MonthView as MonthViewModel, TaskRow as TaskRowModel } from '../view/view-model.ts';
import type { DragController } from './WeekGrid.tsx';
import { MonthCell } from './MonthCell.tsx';

export interface MonthGridProps {
  view: MonthViewModel;
  weekStartsOn: number;
  onOpen(row: TaskRowModel, anchor: DOMRect): void;
  onToggle(row: TaskRowModel, next: boolean): void;
  /** Switch to the week view on this day. */
  onOpenDay(date: string): void;
  drag: DragController;
  /** Cap on task pills per cell before summarising. */
  maxRowsPerCell?: number;
}

export function MonthGrid({
  view,
  weekStartsOn,
  onOpen,
  onToggle,
  onOpenDay,
  drag,
  maxRowsPerCell = 3,
}: MonthGridProps) {
  const { drag: dragState, begin, registerBody, shouldSuppressClick } = drag;

  // Column headings, rotated to start on the configured weekday.
  // From the shared helper, so the headings cannot disagree with the column
  // contents — computing them separately is how they came to be shifted by a day.
  const headings = useMemo(() => weekdayHeadings(weekStartsOn), [weekStartsOn]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      {/* Weekday headings, aligned with the grid below. */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
          columnGap: METRICS.columnGap / 2,
          paddingBottom: 6,
        }}
      >
        {headings.map((label, i) => (
          <span
            key={`${label}-${i}`}
            style={{
              fontSize: TYPE.xs.size,
              lineHeight: `${TYPE.xs.lineHeight}px`,
              color: 'var(--text-muted)',
              textTransform: 'uppercase',
              letterSpacing: 0.6,
              textAlign: 'center',
            }}
          >
            {label}
          </span>
        ))}
      </div>

      <div
        className="minecal-month"
        style={{
          display: 'flex',
          flexDirection: 'column',
          flex: 1,
          minHeight: 0,
        }}
      >
        {view.weeks.map((week, weekIndex) => (
          <div
            key={week[0]?.date ?? weekIndex}
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(7, minmax(0, 1fr))',
              columnGap: METRICS.columnGap / 2,
              flex: 1,
              minHeight: 96,
            }}
          >
            {week.map((cell) => (
              <MonthCell
                key={cell.date}
                cell={cell}
                maxRows={maxRowsPerCell}
                onOpen={(row, anchor) => {
                  // A click that is the tail of a drag must not open the card.
                  if (shouldSuppressClick()) return;
                  onOpen(row, anchor);
                }}
                onToggle={onToggle}
                onOpenDay={onOpenDay}
                onDragStart={begin}
                draggingKey={dragState?.row.key ?? null}
                isDropTarget={dragState?.target?.date === cell.date}
                onRegisterCell={registerBody}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
