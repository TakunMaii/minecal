/**
 * Pointer-based drag and drop for task rows.
 *
 * Uses pointer events rather than the HTML5 drag-and-drop API, for three
 * reasons that matter here:
 *
 *  • HTML5 drag shows a ghost image that cannot be styled, and looks wrong
 *    against a paper-like grid.
 *  • It does not work consistently in mobile Safari, and the same frontend ships
 *    as the phone PWA.
 *  • There is no way to auto-scroll or to flip weeks while dragging, both of
 *    which the interaction needs.
 *
 * The hook owns the whole gesture: threshold detection so a click is not
 * misread as a drag, hit-testing against registered column bodies, auto-scroll
 * near the viewport edges, and week flipping when the pointer rests at the
 * left/right edge.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import { METRICS } from '../design/tokens.ts';
import type { TaskRow } from '../view/view-model.ts';

/** Distance the pointer must move before a press becomes a drag. */
const DRAG_THRESHOLD_PX = 4;

/** How close to a horizontal edge the pointer must be to flip weeks. */
const EDGE_FLIP_PX = 64;

/** How long the pointer must rest at an edge before the week flips. */
const EDGE_FLIP_DWELL_MS = 500;

/** How close to the top or bottom edge auto-scroll engages. */
const AUTOSCROLL_PX = 48;
const AUTOSCROLL_SPEED_PX = 12;

/**
 * Pseudo-date reported when the pointer is over a region that is not a day, such
 * as the Someday list. It is not a valid calendar day, so callers cannot mistake
 * it for one; they must check for it explicitly.
 */
export const SOMEDAY_SENTINEL = '__someday__';

export interface DropTarget {
  date: string;
  /** Index within the target column's rows at which the item would land. */
  index: number;
}

export interface DragState {
  row: TaskRow;
  /** Live pointer position, for rendering a floating preview. */
  x: number;
  y: number;
  offsetX: number;
  offsetY: number;
  target: DropTarget | null;
}

export interface UseDragOptions {
  onDrop(row: TaskRow, target: DropTarget): void;
  /** Called when the pointer dwells at the left edge; should go to the prior week. */
  onFlipPrev?(): void;
  /** Called when the pointer dwells at the right edge; should go to the next week. */
  onFlipNext?(): void;
}

export function useDragLayer({ onDrop, onFlipPrev, onFlipNext }: UseDragOptions) {
  const [drag, setDrag] = useState<DragState | null>(null);
  const bodies = useRef(new Map<string, HTMLElement>());
  /** Regions that are not day columns, e.g. the Someday list. */
  const zones = useRef(new Map<string, HTMLElement>());
  const pointer = useRef({ x: 0, y: 0 });
  const startedAt = useRef(0);
  /** Set once the threshold is crossed, so clicks are not treated as drags. */
  const activated = useRef(false);
  const edgeTimer = useRef<number | null>(null);
  const autoScrollTimer = useRef<number | null>(null);
  const capturedId = useRef<number | null>(null);
  /** Timestamp until which a click following a drag should be ignored. */
  const suppressClickUntil = useRef(0);

  const registerBody = useCallback((date: string, el: HTMLElement | null) => {
    if (el) bodies.current.set(date, el);
    else bodies.current.delete(date);
  }, []);

  /** Register a non-day drop region, such as the Someday list. */
  const registerZone = useCallback((name: string, el: HTMLElement | null) => {
    if (el) zones.current.set(name, el);
    else zones.current.delete(name);
  }, []);

  /** Which column and index the pointer is over, or a registered zone. */
  const hitTest = useCallback((x: number, y: number): DropTarget | null => {
    for (const [date, el] of bodies.current) {
      const rect = el.getBoundingClientRect();
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;

      // Where within the target the drop lands.
      //
      // A week column is a vertical list of fixed-height rows, so the offset
      // divided by the row height gives the insertion index. A month cell is not
      // that shape — it is a small box holding a handful of pills — so applying
      // the same arithmetic produced a meaningless index. For those, appending is
      // the only sensible interpretation: the caller clamps the index, so a large
      // value means "at the end".
      const isMonthCell = el.classList.contains('minecal-month-cell');
      const index = isMonthCell
        ? Number.MAX_SAFE_INTEGER
        : Math.max(0, Math.round((y - rect.top) / METRICS.rowHeight));

      return { date, index };
    }
    // Day columns take priority, so a Someday zone overlapping the grid (it does
    // not, but a future layout might) can never steal a drop.
    for (const [name, el] of zones.current) {
      const rect = el.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
        return { date: name, index: 0 };
      }
    }
    return null;
  }, []);

  const stopEdgeTimer = useCallback(() => {
    if (edgeTimer.current !== null) {
      window.clearTimeout(edgeTimer.current);
      edgeTimer.current = null;
    }
  }, []);

  const stopAutoScroll = useCallback(() => {
    if (autoScrollTimer.current !== null) {
      window.clearInterval(autoScrollTimer.current);
      autoScrollTimer.current = null;
    }
  }, []);

  /** Start a gesture. Called from the row's pointerdown. */
  const begin = useCallback((row: TaskRow, event: React.PointerEvent) => {
    if (event.button !== 0) return;

    // The element the pointer landed on is the drag origin; using the row's own
    // box keeps the preview aligned with where the user actually grabbed.
    const element = event.currentTarget as HTMLElement | null;
    const rect = element?.getBoundingClientRect();
    const originX = event.clientX;
    const originY = event.clientY;

    pointer.current = { x: originX, y: originY };
    startedAt.current = Date.now();
    activated.current = false;

    const pending: DragState = {
      row,
      x: originX,
      y: originY,
      offsetX: rect ? originX - rect.left : 0,
      offsetY: rect ? originY - rect.top : 0,
      target: null,
    };
    setDrag(pending);

    try {
      // Capture so the gesture survives the pointer leaving the window.
      element?.setPointerCapture?.(event.pointerId);
      capturedId.current = event.pointerId;
    } catch {
      capturedId.current = null;
    }
  }, []);

  // The gesture's move/up listeners are attached to the window so a fast drag
  // that outruns React's synthetic events still tracks correctly.
  useEffect(() => {
    if (!drag) return;

    const onMove = (event: PointerEvent): void => {
      pointer.current = { x: event.clientX, y: event.clientY };

      const dx = Math.abs(event.clientX - (drag.x - drag.offsetX));
      const dy = Math.abs(event.clientY - (drag.y - drag.offsetY));
      if (!activated.current && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) {
        // Still effectively a click; update the preview origin only.
        return;
      }
      if (!activated.current) {
        activated.current = true;
        document.body.classList.add('dragging');
      }

      const target = hitTest(event.clientX, event.clientY);
      setDrag((prev) =>
        prev ? { ...prev, x: event.clientX, y: event.clientY, target } : prev,
      );

      // Auto-scroll the week grid near the vertical edges.
      const scrollLeft = event.clientX;
      const scrollRight = window.innerWidth - event.clientX;
      if (scrollLeft < EDGE_FLIP_PX && onFlipPrev) {
        if (edgeTimer.current === null) {
          edgeTimer.current = window.setTimeout(() => {
            onFlipPrev();
            edgeTimer.current = null;
          }, EDGE_FLIP_DWELL_MS);
        }
      } else if (scrollRight < EDGE_FLIP_PX && onFlipNext) {
        if (edgeTimer.current === null) {
          edgeTimer.current = window.setTimeout(() => {
            onFlipNext();
            edgeTimer.current = null;
          }, EDGE_FLIP_DWELL_MS);
        }
      } else {
        stopEdgeTimer();
      }

      // Auto-scroll the page when the pointer nears the top or bottom.
      const scroller = document.scrollingElement;
      if (scroller) {
        const nearTop = event.clientY < AUTOSCROLL_PX;
        const nearBottom = window.innerHeight - event.clientY < AUTOSCROLL_PX;
        if (nearTop || nearBottom) {
          if (autoScrollTimer.current === null) {
            autoScrollTimer.current = window.setInterval(() => {
              scroller.scrollBy(0, nearTop ? -AUTOSCROLL_SPEED_PX : AUTOSCROLL_SPEED_PX);
            }, 16);
          }
        } else {
          stopAutoScroll();
        }
      }
    };

    const finish = (event: PointerEvent): void => {
      const wasDrag = activated.current;
      const current = drag;

      stopEdgeTimer();
      stopAutoScroll();
      document.body.classList.remove('dragging');

      if (wasDrag && current.target) {
        onDrop(current.row, current.target);
      }

      // A pointerup that ended a drag is followed by a click on the row. Record
      // that so the row's click handler can swallow it instead of opening the
      // task card — otherwise every drop would also open an editor.
      if (wasDrag) {
        suppressClickUntil.current = Date.now() + 300;
      }

      if (capturedId.current !== null) {
        try {
          (event.target as Element).releasePointerCapture?.(capturedId.current);
        } catch {
          /* the element may already be gone */
        }
        capturedId.current = null;
      }

      activated.current = false;
      setDrag(null);
    };

    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      stopEdgeTimer();
      stopAutoScroll();
      document.body.classList.remove('dragging');
      activated.current = false;
      setDrag(null);
    };

    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('keydown', onKey);

    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('keydown', onKey);
      stopEdgeTimer();
      stopAutoScroll();
    };
  }, [drag, hitTest, onDrop, onFlipNext, onFlipPrev, stopAutoScroll, stopEdgeTimer]);

  return {
    drag,
    /** True once the gesture has crossed the drag threshold. */
    isDragging: drag !== null && activated.current,
    begin,
    registerBody,
    registerZone,
    /** True briefly after a drop, so the row can swallow the trailing click. */
    shouldSuppressClick: () => Date.now() < suppressClickUntil.current,
  };
}

export { DRAG_THRESHOLD_PX, EDGE_FLIP_PX, EDGE_FLIP_DWELL_MS };