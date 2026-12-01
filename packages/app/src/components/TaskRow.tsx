/**
 * A single task row.
 *
 * This is the most important component in the app: the week view is essentially
 * a list of these. Three details carry most of the perceived quality:
 *
 *  • **The ruled line.** It is a background gradient tiled at exactly the row
 *    height, not a border. A border would sit *inside* the box and shift the text
 *    baseline by a pixel; the gradient reads as a ruled page instead.
 *  • **The pill.** A coloured task is a fully rounded fill with automatic
 *    black-or-white text for contrast. An uncoloured task gets a barely visible
 *    tint instead, so columns stay calm.
 *  • **The tick is invisible until hover** (see `Tick`).
 */

import { memo, useCallback, useRef, useState } from 'react';

import { COLOR_HEX, COLOR_TEXT, type TaskColor } from '@minecal/shared';

import { METRICS, MOTION, OPACITY, RADIUS } from '../design/tokens.ts';
import type { TaskRow as TaskRowModel } from '../view/view-model.ts';
import { Tick } from './Tick.tsx';

export interface TaskRowProps {
  row: TaskRowModel;
  onToggle(row: TaskRowModel, next: boolean): void;
  onOpen(row: TaskRowModel, anchor: DOMRect): void;
  onCommitTitle(row: TaskRowModel, title: string): void;
  /** Drag start, used by the week grid's pointer-based drag layer. */
  onDragStart(row: TaskRowModel, event: React.PointerEvent): void;
  /** True when a click should be swallowed because a drag just ended. */
  shouldSuppressClick?: () => boolean;
  /** True while this row is the one being dragged. */
  isDragging?: boolean;
  /** True when a drop would land here, to draw the insertion affordance. */
  isDropTarget?: boolean;
  /** Rendered in the day column's own order, so index 0 gets no top rule. */
  isFirst?: boolean;
  readOnly?: boolean;
  /**
   * `row` fills the width and sits on a ruled line, as in a day column.
   *
   * `chip` shrinks to its content instead, for a horizontal flow of tasks. The
   * Someday area uses it: a full-width row per undated task leaves a very wide
   * empty band for a two-word title, and these tasks have no day column to align
   * to, so there is nothing for that width to line up with.
   */
  variant?: 'row' | 'chip';
}

function hexAlpha(hex: string, alpha: number): string {
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export const TaskRow = memo(function TaskRow({
  row,
  onToggle,
  onOpen,
  onCommitTitle,
  onDragStart,
  shouldSuppressClick,
  isDragging = false,
  isDropTarget = false,
  isFirst = false,
  readOnly = false,
  variant = 'row',
}: TaskRowProps) {
  const isChip = variant === 'chip';
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(row.title);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);

  const background = row.color ? COLOR_HEX[row.color] : 'var(--task-fill)';
  const foreground = row.color ? COLOR_TEXT[row.color] : 'var(--primary-text)';

  const startEditing = useCallback(() => {
    if (readOnly) return;
    setDraft(row.title);
    setEditing(true);
    // Focus after paint so the textarea exists and has its real width.
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, [readOnly, row.title]);

  const commit = useCallback(() => {
    setEditing(false);
    const next = draft.trim();
    if (next.length > 0 && next !== row.title) onCommitTitle(row, next);
  }, [draft, onCommitTitle, row]);

  return (
    <div
      ref={rowRef}
      className="minecal-row"
      data-task-id={row.taskId}
      data-occurrence={row.occurrenceDate}
      data-dragging={isDragging ? 'true' : 'false'}
      data-drop-target={isDropTarget ? 'true' : 'false'}
      style={{
        position: 'relative',
        // A chip is only as tall as its pill and only as wide as its content; a
        // row fills the column and sits on the ruled rhythm.
        height: isChip ? undefined : METRICS.rowHeight,
        minHeight: isChip ? 30 : undefined,
        display: isChip ? 'inline-flex' : 'flex',
        maxWidth: isChip ? '100%' : undefined,
        alignItems: 'center',
        gap: isChip ? 4 : 8,
        paddingLeft: isChip ? 0 : 4,
        paddingRight: isChip ? 0 : 8,
        // The ruled line belongs to the vertical list; a chip flows instead.
        backgroundImage:
          isChip || isFirst
            ? 'none'
            : 'linear-gradient(to top, var(--ruled-line) 1px, transparent 1px)',
        backgroundSize: `100% ${METRICS.rowHeight}px`,
        backgroundRepeat: 'repeat-y',
        opacity: row.completed ? OPACITY.completed : 1,
        cursor: isDragging ? 'grabbing' : 'default',
        transition: `opacity ${MOTION.dropMs}ms ${MOTION.easeOut}`,
        // A dragged row is lifted slightly so the drop target is unmistakable.
        transform: isDragging ? 'scale(0.98)' : 'none',
        zIndex: isDragging ? 2 : 1,
      }}
      onDoubleClick={startEditing}
    >
      {/* Insertion affordance: a hairline where the row would land. */}
      {isDropTarget ? (
        <div
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            top: -1,
            height: 2,
            background: 'var(--primary-accent)',
            borderRadius: 1,
          }}
        />
      ) : null}

      <Tick
        checked={row.completed}
        alwaysVisible={row.completed}
        label={`Mark ${row.title || 'task'} as ${row.completed ? 'not done' : 'done'}`}
        onChange={(next) => onToggle(row, next)}
        disabled={readOnly}
      />

      {editing ? (
        <textarea
          ref={inputRef}
          value={draft}
          rows={1}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              commit();
            }
            if (e.key === 'Escape') {
              e.preventDefault();
              setDraft(row.title);
              setEditing(false);
            }
          }}
          style={{
            flex: 1,
            minWidth: 0,
            resize: 'none',
            border: 'none',
            outline: 'none',
            background: 'var(--surface-hover)',
            color: 'inherit',
            fontSize: 15,
            lineHeight: '20px',
            fontFamily: 'inherit',
            borderRadius: RADIUS.s,
            padding: '2px 6px',
          }}
        />
      ) : (
        <button
          type="button"
          className="minecal-row-label"
          onPointerDown={(event) => {
            // Only the primary button starts a drag, and never while editing.
            if (event.button !== 0) return;
            onDragStart(row, event);
          }}
          onClick={(event) => {
            // A click that is really the tail of a drag must not open the card.
            if (shouldSuppressClick?.()) {
              event.stopPropagation();
              return;
            }
            const rect = rowRef.current?.getBoundingClientRect();
            if (rect) onOpen(row, rect);
            event.stopPropagation();
          }}
          style={{
            // A chip sizes to its text; a row claims the remaining width.
            flex: isChip ? '0 1 auto' : 1,
            minWidth: 0,
            maxWidth: isChip ? '100%' : undefined,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            textAlign: 'left',
            padding: '3px 10px',
            minHeight: 28,
            // Fully rounded, per the reference design.
            borderRadius: RADIUS.task,
            background,
            color: foreground,
            fontSize: 15,
            lineHeight: '20px',
            // Long titles truncate rather than wrapping, which keeps the grid on
            // a strict row rhythm.
            overflow: 'hidden',
            whiteSpace: 'nowrap',
            textOverflow: 'ellipsis',
            cursor: 'grab',
          }}
        >
          <span
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              textDecoration: row.completed ? 'line-through' : 'none',
              // A soft halo keeps coloured pills readable if a title is long.
              textShadow: row.color ? 'none' : undefined,
            }}
          >
            {row.title || <span style={{ opacity: 0.4 }}>Untitled</span>}
          </span>

          {/* Metadata glyphs, kept deliberately quiet. */}
          <span
            style={{
              marginLeft: 'auto',
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              flex: '0 0 auto',
              opacity: 0.55,
              fontSize: 11,
              lineHeight: '14px',
            }}
          >
            {row.time ? <span style={{ fontVariantNumeric: 'tabular-nums' }}>{row.time}</span> : null}
            {row.hasNotes ? <Glyph title="Has a note">≡</Glyph> : null}
            {row.subtaskCount > 0 ? (
              <Glyph title={`${row.subtaskDone} of ${row.subtaskCount} subtasks done`}>
                {row.subtaskDone}/{row.subtaskCount}
              </Glyph>
            ) : null}
            {row.recurring ? <Glyph title="Repeats">↻</Glyph> : null}
            {row.moved ? <Glyph title="Moved from another day">→</Glyph> : null}
          </span>
        </button>
      )}
    </div>
  );
});

function Glyph({ children, title }: { children: React.ReactNode; title: string }) {
  return (
    <span
      title={title}
      aria-label={title}
      style={{
        display: 'inline-block',
        background: hexAlpha('#000000', 0.06),
        borderRadius: 4,
        padding: '1px 3px',
      }}
    >
      {children}
    </span>
  );
}
