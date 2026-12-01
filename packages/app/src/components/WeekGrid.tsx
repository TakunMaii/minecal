/**
 * The week grid.
 *
 * Seven equal day columns, Monday to Sunday, with a ruled-paper body. There is
 * no hourly time axis — days are lists of lines, which is the defining trait of
 * the reference design and the reason timed tasks are shown as a small label
 * rather than positioned on a track.
 *
 * A deliberate departure from the reference: Tweek merges Saturday and Sunday
 * into a single column, giving six. This app uses seven even columns, which is
 * more conventional and collapses better on narrow screens.
 */

import { useCallback, useEffect, useMemo, useRef } from 'react';

import { METRICS } from '../design/tokens.ts';
import type { TaskRow as TaskRowModel, WeekView } from '../view/view-model.ts';
import { DayColumn } from './DayColumn.tsx';
import { DragPreview } from './DragPreview.tsx';
import type { useDragLayer } from './useDragLayer.ts';

export interface WeekGridProps {
  view: WeekView;
  weekStartsOn: number;
  onToggle(row: TaskRowModel, next: boolean): void;
  onOpen(row: TaskRowModel, anchor: DOMRect): void;
  onCommitTitle(row: TaskRowModel, title: string): void;
  onCreate(date: string, title: string): void;
  /** Drag state and helpers, owned by the app so Someday can share them. */
  drag: DragController;
  readOnly?: boolean;
}

/**
 * The drag gesture's public surface.
 *
 * The gesture is owned by `App` rather than by the grid because two separate
 * regions — the week columns and the Someday list — both need to start a drag and
 * both need to act as drop targets. One shared controller is what lets a task be
 * dragged from a day column into Someday.
 */
export interface DragController {
  drag: ReturnType<typeof useDragLayer>['drag'];
  begin(row: TaskRowModel, event: React.PointerEvent): void;
  registerBody(date: string, el: HTMLElement | null): void;
  shouldSuppressClick(): boolean;
}

export function WeekGrid({
  view,
  weekStartsOn,
  onToggle,
  onOpen,
  onCommitTitle,
  onCreate,
  drag: dragController,
  readOnly = false,
}: WeekGridProps) {
  const { drag, begin, registerBody, shouldSuppressClick } = dragController;

  /** The column currently under the pointer, and where the row would land. */
  const dropTarget = drag?.target ?? null;

  // Only the dragged column shows an insertion line, and only at one index.
  const dropIndexFor = useCallback(
    (date: string): number | null => {
      if (!dropTarget || dropTarget.date !== date) return null;
      return dropTarget.index;
    },
    [dropTarget],
  );

  const gridStyle = useMemo(
    () => ({
      display: 'grid',
      // Seven equal columns that never shrink below a legible minimum. The
      // `minmax(0, 1fr)` lower bound of zero is what normally keeps a long title
      // from widening its column; here the minimum is raised to a real width so
      // the grid scrolls on a phone rather than crushing each day to 26px.
      gridTemplateColumns: 'repeat(7, minmax(var(--min-column-width), 1fr))',
      columnGap: METRICS.columnGap,
      // `stretch`, not `start`. With `start` each column was only as tall as its
      // own content, so an empty week collapsed to the heading height and the
      // day bodies had no height at all — there was nothing to click, and the
      // first task could never be created. Stretching also keeps all seven
      // columns the same height, which is what the ruled-paper look needs.
      alignItems: 'stretch',
      // Height comes from the `.minecal-week` CSS rule, not from here. A
      // percentage height would not resolve: the parent is a scroller sized by
      // `min-height`, and a percentage cannot resolve against a min-height, so
      // the grid silently stayed content-sized and an empty week rendered as a
      // 68px strip. See `styles/animations.css`.
      minWidth: 'min-content',
    }),
    [],
  );

  // On a narrow screen the grid is wider than the viewport, so bring today (or
  // the first day with something on it) into view rather than leaving the user
  // staring at Monday.
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    if (el.scrollWidth <= el.clientWidth) return;
    const interesting =
      view.days.find((d) => d.isToday) ?? view.days.find((d) => d.rows.length > 0);
    if (!interesting) return;
    const index = view.days.indexOf(interesting);
    const columnWidth = el.scrollWidth / Math.max(1, view.days.length);
    // Centre the column, then clamp so the first and last columns stay reachable.
    const target = index * columnWidth - (el.clientWidth - columnWidth) / 2;
    el.scrollLeft = Math.max(0, target);
  }, [view.days]);

  return (
    <>
      <div ref={scrollerRef} className="minecal-week-scroll">
        <div className="minecal-week" style={gridStyle}>
          {view.days.map((column) => (
            <DayColumn
              key={column.date}
              column={column}
              onToggle={onToggle}
              onOpen={onOpen}
              onCommitTitle={onCommitTitle}
              onCreate={onCreate}
              onDragStart={begin}
              shouldSuppressClick={shouldSuppressClick}
              draggingKey={drag?.row.key ?? null}
              dropIndex={dropIndexFor(column.date)}
              onRegisterBody={registerBody}
              readOnly={readOnly}
            />
          ))}
        </div>
      </div>

      {drag ? <DragPreview drag={drag} /> : null}
    </>
  );
}
