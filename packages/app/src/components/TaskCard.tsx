/**
 * The task card.
 *
 * A popover anchored to the row it belongs to, holding everything that does not
 * fit on a single line: notes, a checklist, the date and time, the colour, and
 * the repeat rule.
 *
 * Two behaviours are worth calling out because they encode product decisions:
 *
 *  • **Repeat rules cannot be edited from a single occurrence's date field.**
 *    Changing the date of a repeating task is not allowed; instead the user can
 *    pull that one occurrence out of the series (see "Skip this day"). This
 *    mirrors the reference, where a repeating task's date is fixed by the rule.
 *  • **A moved occurrence keeps a breadcrumb.** When an occurrence has been
 *    dragged off its original day, the card says so, because otherwise the task
 *    appearing on an unexpected day looks like a bug.
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import {
  COLOR_HEX,
  COLOR_TEXT,
  RECURRENCE_PRESETS,
  TASK_COLORS,
  addDays,
  describeRecurrence,
  isDateString,
  type Recurrence,
  type SubtaskRecord,
  type TaskColor,
  type TaskRecord,
} from '@minecal/shared';

import { MOTION, RADIUS, SHADOW, TYPE } from '../design/tokens.ts';
import type { TaskRow as TaskRowModel } from '../view/view-model.ts';
import { Tick } from './Tick.tsx';

export interface TaskCardProps {
  task: TaskRecord;
  row: TaskRowModel;
  subtasks: SubtaskRecord[];
  anchor: DOMRect;
  onClose(): void;
  onChange(changes: Record<string, unknown>): void;
  /** One occurrence of a repeating task moved to another day. */
  onMoveOccurrence(to: string): void;
  /** Remove this occurrence from the series. */
  onSkipOccurrence(): void;
  /** Edit the rule itself, which affects every future occurrence. */
  onChangeRecurrence(rule: Recurrence | null): void;
  onDelete(): void;
  onAddSubtask(title: string): void;
  onToggleSubtask(id: string, next: boolean): void;
  onCommitSubtaskTitle(id: string, title: string): void;
  onToggleSubtaskStar(id: string): void;
  onIndentSubtask(id: string, delta: number): void;
  onDeleteSubtask(id: string): void;
  /** The day this row is drawn on, for the date field. */
  displayDate: string;
}

/** Card width; also used to keep the popover inside the viewport. */
const CARD_WIDTH = 380;

export function TaskCard(props: TaskCardProps) {
  const {
    task, row, subtasks, anchor, onClose, onChange, onMoveOccurrence,
    onSkipOccurrence, onChangeRecurrence, onDelete, onAddSubtask,
    onToggleSubtask, onCommitSubtaskTitle, onToggleSubtaskStar,
    onIndentSubtask, onDeleteSubtask, displayDate,
  } = props;

  const cardRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLTextAreaElement | null>(null);
  const [title, setTitle] = useState(task.fields.title);
  const [notes, setNotes] = useState(task.fields.notes);
  const [subtaskDraft, setSubtaskDraft] = useState('');
  const [showRepeat, setShowRepeat] = useState(false);

  // Re-sync the local drafts if the underlying task changes from a remote edit
  // while the card is open, so the user does not silently overwrite it.
  useEffect(() => {
    setTitle(task.fields.title);
  }, [task.fields.title]);
  useEffect(() => {
    setNotes(task.fields.notes);
  }, [task.fields.notes]);

  // Position below the row when there is space, above it otherwise.
  const position = useMemo(() => {
    const margin = 8;
    const estimatedHeight = 420;
    const spaceBelow = window.innerHeight - anchor.bottom;
    const top =
      spaceBelow > estimatedHeight + margin
        ? anchor.bottom + margin
        : Math.max(margin, anchor.top - estimatedHeight - margin);
    const left = Math.min(
      Math.max(margin, anchor.left),
      Math.max(margin, window.innerWidth - CARD_WIDTH - margin),
    );
    return { top, left, maxHeight: Math.min(560, window.innerHeight - top - margin) };
  }, [anchor]);

  // Close on an outside press or Escape.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (cardRef.current && !cardRef.current.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    // Deferred so the click that opened the card does not immediately close it.
    const id = window.setTimeout(() => {
      window.addEventListener('pointerdown', onPointerDown);
    }, 0);
    window.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(id);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  useEffect(() => {
    // Focus the title only when it is empty, so opening a populated task does not
    // steal focus from a user who wants the checklist.
    if (task.fields.title.length === 0) titleRef.current?.focus();
  }, [task.fields.title.length]);

  const rule = task.fields.recurrence;
  const starred = subtasks.filter((s) => s.fields.starred);
  const normal = subtasks.filter((s) => !s.fields.starred);

  const commitTitle = (): void => {
    const next = title.trim();
    if (next !== task.fields.title) onChange({ title: next });
  };
  const commitNotes = (): void => {
    if (notes !== task.fields.notes) onChange({ notes });
  };

  return (
    <div
      ref={cardRef}
      role="dialog"
      aria-label={`Task: ${task.fields.title || 'untitled'}`}
      className="minecal-card"
      style={{
        position: 'fixed',
        top: position.top,
        left: position.left,
        width: CARD_WIDTH,
        maxHeight: position.maxHeight,
        overflowY: 'auto',
        zIndex: 900,
        background: 'var(--surface-raised)',
        backdropFilter: 'blur(6px)',
        border: '1px solid var(--divider)',
        borderRadius: RADIUS.menu,
        boxShadow: SHADOW.menu,
        padding: 16,
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        animation: `minecal-card-in ${MOTION.panelMs}ms ${MOTION.easeOut}`,
      }}
    >
      {/* Title */}
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        <div style={{ paddingTop: 3 }}>
          <Tick
            checked={row.completed}
            alwaysVisible
            label={row.completed ? 'Mark as not done' : 'Mark as done'}
            onChange={(next) => onChange({ completed: next })}
          />
        </div>
        <textarea
          ref={titleRef}
          value={title}
          rows={1}
          placeholder="Task"
          onChange={(e) => setTitle(e.target.value)}
          onBlur={commitTitle}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              commitTitle();
              e.currentTarget.blur();
            }
          }}
          style={{
            flex: 1,
            minWidth: 0,
            resize: 'none',
            border: 'none',
            outline: 'none',
            background: 'transparent',
            fontSize: TYPE.body.size,
            lineHeight: `${TYPE.body.lineHeight}px`,
            fontWeight: 500,
            fontFamily: 'inherit',
            padding: 0,
          }}
        />
      </div>

      {/* Notice when a repeating occurrence was moved or ticked individually. */}
      {rule && row.occurrenceDate !== displayDate ? (
        <Notice>
          Moved here from {row.occurrenceDate}. Undo by dragging it back, or
          {' '}
          <button
            type="button"
            onClick={() => onMoveOccurrence(row.occurrenceDate)}
            style={{ textDecoration: 'underline', color: 'inherit' }}
          >
            return it to its day
          </button>
          .
        </Notice>
      ) : null}

      {rule ? (
        <Notice>
          Repeats: {describeRecurrence(rule)}
          {' · '}
          <button
            type="button"
            onClick={onSkipOccurrence}
            style={{ textDecoration: 'underline', color: 'inherit' }}
          >
            skip this day
          </button>
          {' · '}
          <button
            type="button"
            onClick={() => setShowRepeat((v) => !v)}
            style={{ textDecoration: 'underline', color: 'inherit' }}
          >
            {showRepeat ? 'hide rule' : 'edit rule'}
          </button>
        </Notice>
      ) : null}

      {/* Date and time */}
      <div style={{ display: 'flex', gap: 8 }}>
        <Field label="Date">
          <input
            type="date"
            value={displayDate}
            disabled={rule !== null}
            title={
              rule
                ? 'A repeating task keeps its schedule. Edit the rule, or skip this day.'
                : 'Change the day'
            }
            onChange={(e) => {
              const next = e.target.value;
              if (!isDateString(next)) return;
              if (rule) onMoveOccurrence(next);
              else onChange({ date: next });
            }}
            style={inputStyle}
          />
        </Field>
        <Field label="Time">
          <input
            type="time"
            value={task.fields.time ?? ''}
            onChange={(e) => onChange({ time: e.target.value === '' ? null : e.target.value })}
            style={inputStyle}
          />
        </Field>
      </div>

      {/* Quick date moves */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <Chip
          onClick={() => {
            if (rule) onMoveOccurrence(addDays(displayDate, 1));
            else onChange({ date: addDays(displayDate, 1) });
          }}
        >
          Tomorrow
        </Chip>
        <Chip
          onClick={() => {
            if (rule) onMoveOccurrence(addDays(displayDate, 7));
            else onChange({ date: addDays(displayDate, 7) });
          }}
        >
          Next week
        </Chip>
        <Chip
          onClick={() => {
            // Moving to Someday clears the time as well: an undated task has no
            // schedule to keep.
            if (rule) onSkipOccurrence();
            else onChange({ date: null, time: null });
          }}
        >
          Someday
        </Chip>
      </div>

      {/* Colour */}
      <Field label="Colour">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <Swatch
            value={null}
            selected={task.fields.color === null}
            onSelect={() => onChange({ color: null })}
          />
          {TASK_COLORS.map((color) => (
            <Swatch
              key={color}
              value={color}
              selected={task.fields.color === color}
              onSelect={() => onChange({ color })}
            />
          ))}
        </div>
      </Field>

      {/* Repeat */}
      <Field label="Repeat">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <Chip selected={rule === null} onClick={() => onChangeRecurrence(null)}>
            Never
          </Chip>
          {RECURRENCE_PRESETS.map((preset) => (
            <Chip
              key={preset.id}
              selected={
                rule !== null &&
                rule.freq === preset.rule.freq &&
                rule.interval === preset.rule.interval &&
                JSON.stringify(rule.byWeekday ?? null) ===
                  JSON.stringify(preset.rule.byWeekday ?? null)
              }
              onClick={() => onChangeRecurrence(preset.rule)}
            >
              {preset.label}
            </Chip>
          ))}
        </div>
      </Field>

      {showRepeat && rule ? <RecurrenceEditor rule={rule} onChange={onChangeRecurrence} /> : null}

      {/* Notes */}
      <Field label="Note">
        <textarea
          value={notes}
          rows={3}
          placeholder="Add a note"
          onChange={(e) => setNotes(e.target.value)}
          onBlur={commitNotes}
          style={{ ...inputStyle, resize: 'vertical', fontFamily: 'inherit', lineHeight: '20px' }}
        />
      </Field>

      {/* Checklist */}
      <Field label={`Subtasks${subtasks.length > 0 ? ` (${subtasks.filter((s) => s.fields.completed).length}/${subtasks.length})` : ''}`}>
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {[...starred, ...normal].map((sub) => (
            <SubtaskLine
              key={sub.id}
              sub={sub}
              onToggle={(next) => onToggleSubtask(sub.id, next)}
              onCommit={(value) => onCommitSubtaskTitle(sub.id, value)}
              onStar={() => onToggleSubtaskStar(sub.id)}
              onIndent={(delta) => onIndentSubtask(sub.id, delta)}
              onDelete={() => onDeleteSubtask(sub.id)}
            />
          ))}
        </div>
        <input
          value={subtaskDraft}
          placeholder="Add a subtask"
          onChange={(e) => setSubtaskDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && subtaskDraft.trim().length > 0) {
              e.preventDefault();
              onAddSubtask(subtaskDraft.trim());
              setSubtaskDraft('');
            }
          }}
          style={{ ...inputStyle, marginTop: subtasks.length > 0 ? 6 : 0 }}
        />
      </Field>

      {/* Actions */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          borderTop: '1px solid var(--divider)',
          paddingTop: 12,
        }}
      >
        <button
          type="button"
          onClick={onDelete}
          style={{
            fontSize: TYPE.sm.size,
            color: '#CD2C54',
            padding: '6px 10px',
            borderRadius: RADIUS.menuItem,
          }}
        >
          Delete
        </button>
        <button
          type="button"
          onClick={onClose}
          style={{
            fontSize: TYPE.sm.size,
            padding: '6px 14px',
            borderRadius: RADIUS.menuItem,
            background: 'var(--primary-accent)',
            color: 'var(--primary-background)',
            fontWeight: 500,
          }}
        >
          Done
        </button>
      </div>
    </div>
  );
}

// -- pieces -------------------------------------------------------------------

const inputStyle: React.CSSProperties = {
  width: '100%',
  minWidth: 0,
  border: '1px solid var(--divider)',
  borderRadius: RADIUS.s,
  background: 'var(--surface-sunken)',
  padding: '6px 8px',
  fontSize: TYPE.sm.size,
  lineHeight: `${TYPE.sm.lineHeight}px`,
  outline: 'none',
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: 5, flex: 1, minWidth: 0 }}>
      <span
        style={{
          fontSize: TYPE.xs.size,
          lineHeight: `${TYPE.xs.lineHeight}px`,
          color: 'var(--text-muted)',
          textTransform: 'uppercase',
          letterSpacing: 0.5,
        }}
      >
        {label}
      </span>
      {children}
    </label>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        fontSize: TYPE.xs.size,
        lineHeight: `${TYPE.xs.lineHeight}px`,
        color: 'var(--text-muted)',
        background: 'var(--surface-sunken)',
        borderRadius: RADIUS.s,
        padding: '7px 9px',
      }}
    >
      {children}
    </div>
  );
}

function Chip({
  children,
  onClick,
  selected = false,
}: {
  children: React.ReactNode;
  onClick(): void;
  selected?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        fontSize: TYPE.xs.size,
        lineHeight: `${TYPE.xs.lineHeight}px`,
        padding: '5px 10px',
        borderRadius: RADIUS.pill,
        border: `1px solid ${selected ? 'var(--primary-accent)' : 'var(--divider)'}`,
        background: selected ? 'var(--primary-accent)' : 'transparent',
        color: selected ? 'var(--primary-background)' : 'inherit',
      }}
    >
      {children}
    </button>
  );
}

function Swatch({
  value,
  selected,
  onSelect,
}: {
  value: TaskColor | null;
  selected: boolean;
  onSelect(): void;
}) {
  const background = value ? COLOR_HEX[value] : 'var(--task-fill)';
  return (
    <button
      type="button"
      aria-label={value ?? 'no colour'}
      title={value ?? 'No colour'}
      onClick={onSelect}
      style={{
        width: 24,
        height: 24,
        borderRadius: '50%',
        background,
        border: `2px solid ${selected ? 'var(--primary-text)' : 'transparent'}`,
        boxShadow: value ? 'none' : 'inset 0 0 0 1px var(--divider)',
        color: value ? COLOR_TEXT[value] : 'inherit',
      }}
    />
  );
}

function SubtaskLine({
  sub,
  onToggle,
  onCommit,
  onStar,
  onIndent,
  onDelete,
}: {
  sub: SubtaskRecord;
  onToggle(next: boolean): void;
  onCommit(title: string): void;
  onStar(): void;
  onIndent(delta: number): void;
  onDelete(): void;
}) {
  const [value, setValue] = useState(sub.fields.title);
  useEffect(() => setValue(sub.fields.title), [sub.fields.title]);

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        paddingLeft: sub.fields.indent * 14,
        minHeight: 30,
      }}
    >
      <Tick
        checked={sub.fields.completed}
        alwaysVisible
        size={14}
        label={sub.fields.completed ? 'Mark subtask as not done' : 'Mark subtask as done'}
        onChange={onToggle}
      />
      <input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => {
          if (value.trim() !== sub.fields.title) onCommit(value.trim());
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
        }}
        style={{
          flex: 1,
          minWidth: 0,
          border: 'none',
          outline: 'none',
          background: 'transparent',
          fontSize: TYPE.sm.size,
          lineHeight: `${TYPE.sm.lineHeight}px`,
          textDecoration: sub.fields.completed ? 'line-through' : 'none',
          opacity: sub.fields.completed ? 0.5 : 1,
          fontFamily: 'inherit',
        }}
      />
      <MiniButton label="Move left" onClick={() => onIndent(-1)} disabled={sub.fields.indent === 0}>
        ←
      </MiniButton>
      <MiniButton label="Move right" onClick={() => onIndent(1)} disabled={sub.fields.indent >= 2}>
        →
      </MiniButton>
      <MiniButton label={sub.fields.starred ? 'Unstar' : 'Star'} onClick={onStar}>
        {sub.fields.starred ? '★' : '☆'}
      </MiniButton>
      <MiniButton label="Delete subtask" onClick={onDelete}>
        ×
      </MiniButton>
    </div>
  );
}

function MiniButton({
  children,
  label,
  onClick,
  disabled = false,
}: {
  children: React.ReactNode;
  label: string;
  onClick(): void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      style={{
        width: 22,
        height: 22,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 4,
        fontSize: 12,
        color: disabled ? 'var(--text-faint)' : 'var(--text-muted)',
        flex: '0 0 22px',
      }}
    >
      {children}
    </button>
  );
}

/** Advanced repeat editing: interval and an end date. */
function RecurrenceEditor({
  rule,
  onChange,
}: {
  rule: Recurrence;
  onChange(next: Recurrence): void;
}) {
  return (
    <div
      style={{
        display: 'flex',
        gap: 8,
        alignItems: 'flex-end',
        background: 'var(--surface-sunken)',
        borderRadius: RADIUS.s,
        padding: 10,
      }}
    >
      <Field label="Every">
        <input
          type="number"
          min={1}
          max={999}
          value={rule.interval}
          onChange={(e) => {
            const n = Math.max(1, Math.min(999, Number(e.target.value) || 1));
            onChange({ ...rule, interval: n });
          }}
          style={inputStyle}
        />
      </Field>
      <Field label="Ends">
        <input
          type="date"
          value={rule.until ?? ''}
          onChange={(e) => {
            const v = e.target.value;
            onChange({ ...rule, until: isDateString(v) ? v : null });
          }}
          style={inputStyle}
        />
      </Field>
      <button
        type="button"
        onClick={() => onChange({ ...rule, until: null })}
        style={{
          fontSize: TYPE.xs.size,
          padding: '7px 10px',
          borderRadius: RADIUS.s,
          border: '1px solid var(--divider)',
          whiteSpace: 'nowrap',
        }}
      >
        Never ends
      </button>
    </div>
  );
}
