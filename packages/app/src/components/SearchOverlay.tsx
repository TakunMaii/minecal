/**
 * Search overlay.
 *
 * A command-palette-style panel: type to filter every task by title and note.
 * Opened with Cmd/Ctrl+F and closed with Escape, and it takes over the keyboard
 * so the week view's single-letter shortcuts cannot fire while typing.
 */

import { useEffect, useMemo, useRef, useState } from 'react';

import { COLOR_HEX, COLOR_TEXT } from '@minecal/shared';

import { RADIUS, SHADOW, TYPE } from '../design/tokens.ts';
import { searchTasks, type SearchHit } from '../view/view-model.ts';
import type { Replica } from '@minecal/shared';

export interface SearchOverlayProps {
  replica: Replica;
  onClose(): void;
  /** Jump to the week containing this task and open it. */
  onSelect(hit: SearchHit): void;
}

export function SearchOverlay({ replica, onClose, onSelect }: SearchOverlayProps) {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  // Recomputing on every keystroke is fine at this scale, but memoising keeps it
  // off the render path when the replica changes for unrelated reasons.
  const results = useMemo(() => searchTasks(replica, query, 40), [replica, query]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    setCursor(0);
  }, [query]);

  return (
    <div
      className="minecal-scrim"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 950,
        background: 'rgba(0, 0, 0, 0.18)',
        display: 'flex',
        justifyContent: 'center',
        alignItems: 'flex-start',
        paddingTop: '12vh',
      }}
    >
      <div
        role="dialog"
        aria-label="Search tasks"
        style={{
          width: 'min(620px, 92vw)',
          maxHeight: '66vh',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--surface-raised)',
          backdropFilter: 'blur(6px)',
          border: '1px solid var(--divider)',
          borderRadius: RADIUS.menu,
          boxShadow: SHADOW.menu,
          overflow: 'hidden',
        }}
      >
        <input
          ref={inputRef}
          value={query}
          placeholder="Search tasks…"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
              return;
            }
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setCursor((c) => Math.min(results.length - 1, c + 1));
              return;
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setCursor((c) => Math.max(0, c - 1));
              return;
            }
            if (e.key === 'Enter') {
              e.preventDefault();
              const hit = results[cursor];
              if (hit) onSelect(hit);
            }
          }}
          style={{
            border: 'none',
            outline: 'none',
            background: 'transparent',
            padding: '16px 18px',
            fontSize: TYPE.md.size,
            lineHeight: `${TYPE.md.lineHeight}px`,
            borderBottom: '1px solid var(--divider)',
          }}
        />

        <div style={{ overflowY: 'auto' }}>
          {query.trim().length === 0 ? (
            <Hint>Type to search every task by title and note.</Hint>
          ) : results.length === 0 ? (
            <Hint>No tasks match “{query}”.</Hint>
          ) : (
            results.map((hit, index) => (
              <button
                key={hit.taskId}
                type="button"
                onMouseEnter={() => setCursor(index)}
                onClick={() => onSelect(hit)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  width: '100%',
                  textAlign: 'left',
                  padding: '10px 18px',
                  background: index === cursor ? 'var(--surface-hover)' : 'transparent',
                  borderBottom: '1px solid var(--divider)',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 10,
                    height: 10,
                    borderRadius: '50%',
                    flex: '0 0 10px',
                    background: hit.color ? COLOR_HEX[hit.color] : 'var(--divider)',
                    color: hit.color ? COLOR_TEXT[hit.color] : 'inherit',
                  }}
                />
                <span style={{ flex: 1, minWidth: 0 }}>
                  <span
                    style={{
                      display: 'block',
                      fontSize: TYPE.task.size,
                      lineHeight: `${TYPE.task.lineHeight}px`,
                      textDecoration: hit.completed ? 'line-through' : 'none',
                      opacity: hit.completed ? 0.5 : 1,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {hit.title || 'Untitled'}
                  </span>
                  {hit.notes.trim().length > 0 ? (
                    <span
                      style={{
                        display: 'block',
                        fontSize: TYPE.xs.size,
                        lineHeight: `${TYPE.xs.lineHeight}px`,
                        color: 'var(--text-muted)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {hit.notes.replace(/\s+/g, ' ').slice(0, 90)}
                    </span>
                  ) : null}
                </span>
                <span
                  style={{
                    fontSize: TYPE.xs.size,
                    color: 'var(--text-muted)',
                    fontVariantNumeric: 'tabular-nums',
                    flex: '0 0 auto',
                  }}
                >
                  {hit.date ?? 'Someday'}
                  {hit.time ? ` ${hit.time}` : ''}
                  {hit.recurring ? ' ↻' : ''}
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function Hint({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        padding: '18px',
        fontSize: TYPE.sm.size,
        lineHeight: `${TYPE.sm.lineHeight}px`,
        color: 'var(--text-muted)',
      }}
    >
      {children}
    </div>
  );
}
