/**
 * Design tokens.
 *
 * These values are transcribed from Tweek's shipped production CSS and theme
 * object, which is why several of them look oddly specific (42px rows, a 48px
 * pill radius, `-1px` letter-spacing). They are what make the result feel like
 * the reference rather than merely similar, so they are kept as named constants
 * instead of being sprinkled through component styles.
 *
 * Deliberate departures from Tweek, per the project brief:
 *   • the week is seven equal columns (Tweek merges the weekend into one)
 *   • the typeface is Inter (Tweek ships the commercial Suisse Intl)
 */

/** The accent used by the default theme. */
export const ACCENT = '#5167F4';

/** Paper-white surface in light mode. */
export const BACKGROUND_LIGHT = '#FFFFFF';
export const BACKGROUND_DARK = '#000000';

// ---------------------------------------------------------------------------
// Type scale — Tweek's own tokens: size / line-height
// ---------------------------------------------------------------------------

export const TYPE = {
  xs: { size: 12, lineHeight: 18 },
  sm: { size: 14, lineHeight: 18 },
  task: { size: 15, lineHeight: 20 },
  body: { size: 17, lineHeight: 22 },
  md: { size: 21, lineHeight: 24 },
  lg: { size: 24, lineHeight: 28 },
  xl: { size: 28, lineHeight: 34 },
  header: { size: 31, lineHeight: 40, letterSpacing: -1 },
  display: { size: 36, lineHeight: 48 },
  micro: { size: 11, lineHeight: 14 },
} as const;

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

export const METRICS = {
  /** Height of one task row. The ruled-line pattern tiles at exactly this. */
  rowHeight: 42,
  rowHeightCompact: 36,
  /** Height of the weekday heading above each column. */
  dayHeadingHeight: 68,
  dayHeadingHeightCompact: 56,
  /** Gaps between week rows and columns. */
  rowGap: 16,
  columnGap: 24,
  /** The circular "today" marker in the day heading. */
  todayCircle: 24,
  /** Checkbox glyph size. */
  tickSize: 18,
  tickSizeCompact: 16,
  scrollbarWidth: 6,
} as const;

// ---------------------------------------------------------------------------
// Shape
// ---------------------------------------------------------------------------

export const RADIUS = {
  s: 6,
  m: 12,
  l: 16,
  xl: 24,
  menu: 16,
  menuItem: 8,
  toolbar: 10,
  pill: 256,
  /** Task rows are fully rounded. */
  task: 48,
} as const;

export const HEIGHTS = {
  controlSmall: 32,
  controlMedium: 40,
  controlLarge: 44,
  controlInline: 36,
} as const;

// ---------------------------------------------------------------------------
// Elevation
// ---------------------------------------------------------------------------

export const SHADOW = {
  /** Popovers, menus and the task card. */
  menu: '0 8px 16px rgba(0, 0, 0, 0.1)',
  /** The ruled-paper sheet used for printing. */
  paper: '0 0 0 1px #0000000a, 0 2px 8px #0000001f',
} as const;

export const BLUR = {
  menu: 'blur(6px)',
} as const;

// ---------------------------------------------------------------------------
// Motion — Tweek's own figures
// ---------------------------------------------------------------------------

export const MOTION = {
  /** The tick fades in over this long when a row is hovered. */
  tickFadeMs: 200,
  /** The tick scales up over this long. */
  tickScaleMs: 90,
  tickScale: 1.15,
  /** Row settle time after a drop. */
  dropMs: 160,
  /** Panel and menu entrance. */
  panelMs: 140,
  easeOut: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
} as const;

// ---------------------------------------------------------------------------
// Opacity
// ---------------------------------------------------------------------------

export const OPACITY = {
  /** Completed task rows. */
  completed: 0.3,
  /** The weekend column's day label. */
  weekendLabel: 0.4,
  /** The weekend column's body. */
  weekend: 0.2,
  /** The week number badge when not the active week. */
  inactiveWeekNumber: 0.3,
  /** Header title on hover. */
  headerHover: 0.75,
} as const;

// ---------------------------------------------------------------------------
// Ruled lines
// ---------------------------------------------------------------------------

/** The 10%-opacity hairline drawn under every task row, as a tiling gradient. */
export const RULED_LINE_LIGHT = 'rgba(0, 0, 0, 0.1)';
export const RULED_LINE_DARK = 'rgba(255, 255, 255, 0.1)';

/** The faint fill behind an uncoloured task row. */
export const TASK_FILL_LIGHT = '#0000000f';
export const TASK_FILL_DARK = '#ffffff0f';
