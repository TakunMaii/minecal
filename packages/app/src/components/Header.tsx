/**
 * The sticky header.
 *
 * Layout follows the reference design: the month and year sit on the left with
 * back/forward arrows and a faded week number beside them; the right side holds
 * the actions. The whole bar is sticky and fades into the page with a gradient,
 * so content scrolls *under* it rather than being clipped by a hard edge.
 *
 * The month label is a button that returns to today, which is the behaviour the
 * reference's clickable heading implies.
 */

import { OPACITY, RADIUS, TYPE } from '../design/tokens.ts';
import type { SyncState } from '../data/sync-client.ts';

/** Which grid the app is showing. */
export type CalendarViewMode = 'week' | 'month' | 'year';

/** The order the switcher cycles through. */
export const VIEW_ORDER: CalendarViewMode[] = ['week', 'month', 'year'];

export interface HeaderProps {
  /**
   * False when no token has been entered yet. Without this the indicator cannot
   * tell "not set up" apart from "up to date", and an unconfigured app cheerfully
   * reported "Synced" — which is the one thing it must never claim.
   */
  configured: boolean;
  /** Any day inside the displayed period. */
  anchorDate: string;
  /** Which view is showing; the heading and arrows change with it. */
  mode: CalendarViewMode;
  /** Heading text, e.g. "December 2026" or "2026". */
  periodLabel: string;
  /** ISO week number, shown only in the week view. */
  weekNumber: number;
  isCurrentWeek: boolean;
  /** Move one period back: a week, a month or a year depending on the view. */
  onPrev(): void;
  /** Move one period forward. */
  onNext(): void;
  onToday(): void;
  /** Switch to a specific view. */
  onSelectView(mode: CalendarViewMode): void;
  onSearch(): void;
  onOpenSettings(): void;
  syncState: SyncState;
}

export function Header({
  anchorDate,
  mode,
  periodLabel,
  weekNumber,
  isCurrentWeek,
  onPrev,
  onNext,
  onToday,
  onSelectView,
  onSearch,
  onOpenSettings,
  syncState,
  configured,
}: HeaderProps) {
  return (
    <header
      /*
       * Tauri drag region.
       *
       * The window is configured with `titleBarStyle: "Overlay"`, which removes
       * the native title bar so the app can draw its own. That also removes the
       * only surface macOS would let you drag the window by, so the app has to
       * declare one — and nothing did, which made the window impossible to move.
       *
       * `data-tauri-drag-region` marks an element as draggable. It is set on the
       * header only, and the interactive children below stop it from propagating
       * so that clicking a button does not also start a window drag. The empty
       * padding of the header is what you grab, which is exactly where the title
       * bar would have been.
       *
       * The attribute is inert in a browser, so the PWA is unaffected.
       */
      data-tauri-drag-region
      style={{
        position: 'sticky',
        top: 0,
        // Above the grid, but below menus and the drag preview.
        zIndex: 500,
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '20px 0 12px',
        // Fade to transparent so rows disappear under the bar rather than
        // hitting a hard edge.
        background:
          'linear-gradient(to bottom, var(--primary-background) 70%, transparent 100%)',
      }}
    >
      {/* Week number, deliberately quiet, and only meaningful in the week view. */}
      <span
        title={mode === 'week' ? `Week ${weekNumber}` : periodLabel}
        style={{
          fontSize: TYPE.sm.size,
          lineHeight: `${TYPE.sm.lineHeight}px`,
          fontVariantNumeric: 'tabular-nums',
          color: 'var(--text-muted)',
          opacity: mode === 'week' ? (isCurrentWeek ? 1 : OPACITY.inactiveWeekNumber) : 0,
          minWidth: 28,
        }}
      >
        {mode === 'week' ? weekNumber : '\u00a0'}
      </span>

      <button
        type="button"
        onClick={onToday}
        onPointerDown={(event) => event.stopPropagation()}
        title="Jump to this week (T)"
        style={{
          fontSize: TYPE.header.size,
          lineHeight: `${TYPE.header.lineHeight}px`,
          fontWeight: 700,
          // Tweek's heading tracking; makes the large size feel tight, not loose.
          letterSpacing: TYPE.header.letterSpacing,
          textTransform: 'capitalize',
          textAlign: 'left',
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.opacity = String(OPACITY.headerHover);
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.opacity = '1';
        }}
      >
        {periodLabel}
      </button>

      <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        <IconButton label={`Previous ${mode} (Left arrow)`} onClick={onPrev}>
          <Chevron direction="left" />
        </IconButton>
        <IconButton label={`Next ${mode} (Right arrow)`} onClick={onNext}>
          <Chevron direction="right" />
        </IconButton>
      </div>

      <div style={{ flex: 1 }} />

      <SyncIndicator state={syncState} configured={configured} />

      <ViewSwitcher mode={mode} onSelect={onSelectView} />

      <IconButton label="Search (Ctrl or Cmd + F)" onClick={onSearch}>
        <SearchGlyph />
      </IconButton>

      <IconButton label="Go to today (T)" onClick={onToday} accent>
        <TodayGlyph />
      </IconButton>

      <IconButton label="Settings" onClick={onOpenSettings}>
        <GearGlyph />
      </IconButton>
    </header>
  );
}

/**
 * Week / month / year switcher.
 *
 * A segmented control rather than a menu: three options is few enough that all of
 * them can be visible, and seeing the alternatives is what makes the control
 * discoverable. It doubles as an indicator of which view you are in, which a
 * single toggling button would not.
 *
 * The keyboard shortcut `M` cycles through them; see the app's key handler.
 */
function ViewSwitcher({
  mode,
  onSelect,
}: {
  mode: CalendarViewMode;
  onSelect(next: CalendarViewMode): void;
}) {
  const labels: Record<CalendarViewMode, string> = {
    week: 'Week',
    month: 'Month',
    year: 'Year',
  };

  return (
    <div
      role="group"
      aria-label="Calendar view"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 2,
        padding: 2,
        borderRadius: RADIUS.toolbar,
        background: 'var(--surface-sunken)',
        marginRight: 4,
      }}
    >
      {VIEW_ORDER.map((option) => {
        const selected = option === mode;
        return (
          <button
            key={option}
            type="button"
            aria-pressed={selected}
            title={`${labels[option]} view`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => onSelect(option)}
            style={{
              padding: '4px 10px',
              borderRadius: RADIUS.toolbar - 2,
              fontSize: TYPE.sm.size,
              lineHeight: `${TYPE.sm.lineHeight}px`,
              fontWeight: selected ? 600 : 400,
              // The selected segment is a filled chip, which reads clearly in
              // both light and dark themes without relying on colour alone.
              background: selected ? 'var(--primary-background)' : 'transparent',
              color: selected ? 'var(--primary-text)' : 'var(--text-muted)',
              boxShadow: selected ? '0 1px 2px rgba(0, 0, 0, 0.08)' : 'none',
              transition: 'background 120ms ease-out, color 120ms ease-out',
            }}
          >
            {labels[option]}
          </button>
        );
      })}
    </div>
  );
}

function IconButton({
  children,
  label,
  onClick,
  accent = false,
}: {
  children: React.ReactNode;
  label: string;
  onClick(): void;
  accent?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      // Keep presses on the control from being read as a window drag.
      data-tauri-drag-region={undefined}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={onClick}
      style={{
        width: 32,
        height: 32,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: RADIUS.s,
        color: accent ? 'var(--primary-accent)' : 'var(--primary-text)',
        transition: 'background 120ms ease-out',
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = 'var(--surface-hover)';
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = 'transparent';
      }}
    >
      {children}
    </button>
  );
}

/**
 * Sync status.
 *
 * A dot plus a word. Offline is not an error state in an offline-first app, so
 * it is reported calmly rather than in red — only a genuine failure turns the
 * indicator red, and even then the app keeps working from local data.
 */
function SyncIndicator({ state, configured }: { state: SyncState; configured: boolean }) {
  const { color, text, title } = describe(state, configured);
  return (
    <span
      title={title}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        marginRight: 4,
        fontSize: TYPE.xs.size,
        lineHeight: `${TYPE.xs.lineHeight}px`,
        color: 'var(--text-muted)',
        maxWidth: 160,
      }}
    >
      <span
        aria-hidden="true"
        style={{
          width: 7,
          height: 7,
          borderRadius: '50%',
          background: color,
          flex: '0 0 7px',
        }}
      />
      <span
        style={{
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {text}
      </span>
    </span>
  );
}

/** How the indicator should read, given the connection and sync state. */
function describe(
  state: SyncState,
  configured: boolean,
): { color: string; text: string; title: string } {
  // Not set up yet. Checked first, because every other branch would describe a
  // connection that is not there — the original code fell through to "Synced".
  if (!configured) {
    return {
      color: 'var(--text-muted)',
      text: 'Not connected',
      title: 'No sync server is configured yet. Open settings and paste your access token.',
    };
  }

  if (state.status === 'error') {
    return {
      color: '#CD2C54',
      text: 'Sync problem',
      title: state.lastError ?? 'The last sync attempt failed',
    };
  }
  if (state.status === 'syncing') {
    return { color: 'var(--primary-accent)', text: 'Syncing…', title: 'Sync in progress' };
  }
  if (state.pendingCount > 0) {
    return {
      color: '#FFAF23',
      text: `${state.pendingCount} pending`,
      title: `${state.pendingCount} change(s) waiting to be sent`,
    };
  }
  if (!state.online || state.status === 'offline') {
    return {
      color: 'var(--text-faint)',
      text: 'Offline',
      title: 'Working offline. Changes are saved locally and will sync when the network returns.',
    };
  }
  return { color: '#21FFA1', text: 'Synced', title: 'Everything is in sync' };
}

// -- glyphs ------------------------------------------------------------------
// Hand-drawn rather than an icon dependency; the set is tiny and this keeps the
// bundle free of a font or a component library.

function Chevron({ direction }: { direction: 'left' | 'right' }) {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
      <path
        d={direction === 'left' ? 'M8.5 3 4.5 7l4 4' : 'M5.5 3l4 4-4 4'}
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * "Today": a calendar outline with a filled current-day dot.
 *
 * Drawn rather than a plus, because the control jumps to today rather than
 * creating anything — a plus promised an action it did not perform.
 */
function TodayGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="3.5" width="12" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.5" />
      <path d="M2 6.5h12" stroke="currentColor" strokeWidth="1.5" />
      <path d="M5.5 2v3M10.5 2v3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="8" cy="10" r="1.6" fill="currentColor" />
    </svg>
  );
}

function SearchGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="7" cy="7" r="4.25" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10.5 10.5 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function GearGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="2.25" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M8 1.75v1.6M8 12.65v1.6M1.75 8h1.6M12.65 8h1.6M3.6 3.6l1.13 1.13M11.27 11.27l1.13 1.13M12.4 3.6l-1.13 1.13M4.73 11.27 3.6 12.4"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}
