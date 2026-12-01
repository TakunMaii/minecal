/**
 * The tick — Tweek's most recognisable detail.
 *
 * A circular outline containing a checkmark, drawn as an inline SVG so it can be
 * one file rather than an icon dependency. Two behaviours are deliberate and
 * define the feel of the app:
 *
 *  • It is **invisible at rest** and fades in when the row is hovered or the
 *    control is focused. A day therefore reads as plain text until you reach for
 *    it, which is what makes the week view feel like paper rather than a form.
 *  • It scales slightly as it appears, so the row acknowledges the pointer
 *    without any colour change or layout shift.
 *
 * The path is a ring plus a check, matching the reference glyph's proportions.
 */

import { METRICS, MOTION, OPACITY } from '../design/tokens.ts';

export interface TickProps {
  checked: boolean;
  onChange?: (next: boolean) => void;
  /** Force the tick visible regardless of hover, e.g. when it is checked. */
  alwaysVisible?: boolean;
  size?: number;
  /** Describes the control for assistive technology. */
  label: string;
  disabled?: boolean;
}

export function Tick({
  checked,
  onChange,
  alwaysVisible = false,
  size = METRICS.tickSize,
  label,
  disabled = false,
}: TickProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="minecal-tick"
      data-checked={checked ? 'true' : 'false'}
      data-always={alwaysVisible ? 'true' : 'false'}
      onClick={(event) => {
        event.stopPropagation();
        onChange?.(!checked);
      }}
      style={{
        width: size,
        height: size,
        flex: `0 0 ${size}px`,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 0,
        border: 'none',
        background: 'none',
        cursor: disabled ? 'default' : 'pointer',
        color: 'currentColor',
        // Hidden until the row is hovered, unless it is already checked.
        opacity: alwaysVisible || checked ? 1 : 0,
        transition: `opacity ${MOTION.tickFadeMs}ms ${MOTION.easeOut}, transform ${MOTION.tickScaleMs}ms ${MOTION.easeOut}`,
        transform: 'scale(1)',
      }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 18 18"
        fill="none"
        aria-hidden="true"
        style={{ display: 'block' }}
      >
        {/* The ring. */}
        <circle
          cx="9"
          cy="9"
          r="7.25"
          stroke="currentColor"
          strokeWidth="1.5"
          opacity={checked ? 0.9 : 0.45}
        />
        {/* The check, drawn only once the task is done. */}
        {checked ? (
          <path
            d="M5.5 9.2 7.9 11.6 12.6 6.6"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
      </svg>
    </button>
  );
}

/** Opacity applied to a completed row's text and controls. */
export const COMPLETED_OPACITY = OPACITY.completed;
