/**
 * Theme application.
 *
 * Writes the user's colour choices onto the document as CSS custom properties so
 * every component picks them up without a re-render, and sets `color-scheme` plus
 * the browser's `theme-color` so scrollbars, form controls and the mobile status
 * bar all follow.
 *
 * Setting `theme-color` also prevents the white flash a PWA shows while starting
 * up in dark mode, which is otherwise the most visible flaw in an installed
 * mobile app.
 */

import type { SyncedSettings } from '@minecal/shared';

/** The colour the browser chrome should take for a given theme. */
export function resolveColorMode(mode: SyncedSettings['colorMode']): 'light' | 'dark' {
  if (mode === 'light') return 'light';
  if (mode === 'dark') return 'dark';
  if (typeof window === 'undefined' || !window.matchMedia) return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyTheme(settings: SyncedSettings): void {
  const root = document.documentElement;
  const mode = resolveColorMode(settings.colorMode);

  root.dataset.theme = mode;

  // The accent is shared by both modes; only the background differs, because a
  // dark theme needs a dark surface regardless of the light-mode choice.
  root.style.setProperty('--primary-accent', settings.accent);
  if (settings.colorMode !== 'system' || mode === 'light') {
    // In light mode the user's chosen background applies. In dark mode we keep
    // a true black surface, which is what the reference does.
    if (mode === 'light') root.style.setProperty('--primary-background', settings.background);
  }
  if (mode === 'dark') root.style.removeProperty('--primary-background');

  // Keep the mobile status bar in step with the page.
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const background = mode === 'dark' ? '#000000' : settings.background;
  if (meta) meta.content = background;
  else {
    const created = document.createElement('meta');
    created.name = 'theme-color';
    created.content = background;
    document.head.append(created);
  }
}

/**
 * Watch for the system colour scheme changing while the app is open, so
 * "system" mode follows along without a reload.
 */
export function watchSystemTheme(onChange: () => void): () => void {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const query = window.matchMedia('(prefers-color-scheme: dark)');
  const handler = (): void => onChange();
  query.addEventListener('change', handler);
  return () => query.removeEventListener('change', handler);
}
