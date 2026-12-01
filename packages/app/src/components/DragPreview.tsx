/**
 * The floating preview that follows the pointer while a task is being dragged.
 *
 * Rendered outside the grid in a fixed position so it is never clipped by a
 * column's overflow, and given the raised-surface treatment used by menus so it
 * reads as "lifted" above the page.
 */

import { METRICS } from '../design/tokens.ts';
import type { DragState } from './useDragLayer.ts';

export function DragPreview({ drag }: { drag: DragState }) {
  return (
    <div
      aria-hidden="true"
      style={{
        position: 'fixed',
        left: drag.x - drag.offsetX,
        top: drag.y - drag.offsetY,
        width: 240,
        height: METRICS.rowHeight,
        pointerEvents: 'none',
        zIndex: 1000,
        opacity: 0.9,
        display: 'flex',
        alignItems: 'center',
        paddingLeft: 4,
        paddingRight: 8,
      }}
    >
      <div
        style={{
          flex: 1,
          minWidth: 0,
          padding: '3px 10px',
          borderRadius: 48,
          background: 'var(--surface-raised)',
          backdropFilter: 'blur(6px)',
          boxShadow: '0 8px 16px rgba(0, 0, 0, 0.16)',
          fontSize: 15,
          lineHeight: '20px',
          overflow: 'hidden',
          whiteSpace: 'nowrap',
          textOverflow: 'ellipsis',
        }}
      >
        {drag.row.title || 'Untitled'}
      </div>
    </div>
  );
}
