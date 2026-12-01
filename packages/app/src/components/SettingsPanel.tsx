/**
 * Settings.
 *
 * Split into two halves that behave differently, which is worth understanding:
 *
 *  • **Appearance and week start sync.** They are stored as ops so the choice
 *    follows the user to their other devices.
 *  • **The server endpoint and token are per device.** They are deliberately
 *    *not* synced and never leave the machine except as an Authorization header.
 *    Syncing a credential through the data channel it protects would be a
 *    circular dependency and a security mistake.
 */

import { useEffect, useState } from 'react';

import type { SyncedSettings } from '@minecal/shared';

import { RADIUS, SHADOW, TYPE } from '../design/tokens.ts';
import type { SyncState } from '../data/sync-client.ts';
import {
  getNotificationStatus,
  isDesktop,
  type NotificationStatus,
} from '../data/notifications.ts';
import { DEFAULT_ENDPOINT } from '../data/sync-client.ts';

export interface SettingsPanelProps {
  settings: SyncedSettings;
  endpoint: string;
  token: string;
  syncState: SyncState;
  deviceId: string;
  onClose(): void;
  onChange(changes: Partial<SyncedSettings>): void;
  onConnectionChange(endpoint: string, token: string): void;
  onResync(): void;
}

const PRESET_THEMES: { name: string; accent: string; background: string; dark: boolean }[] = [
  { name: 'Tweek', accent: '#5167F4', background: '#FFFFFF', dark: false },
  { name: 'Ruff', accent: '#000000', background: '#FFFFFF', dark: false },
  { name: 'Jay', accent: '#185856', background: '#E4EAFF', dark: false },
  { name: 'Tody', accent: '#001A9D', background: '#FFE5E2', dark: false },
  { name: 'Finch', accent: '#FF0601', background: '#ECEAE3', dark: false },
  { name: 'Sora', accent: '#0F5F5B', background: '#FFEEC2', dark: false },
  { name: 'Weka', accent: '#714E1D', background: '#E8E2D1', dark: false },
];

export function SettingsPanel({
  settings,
  endpoint,
  token,
  syncState,
  deviceId,
  onClose,
  onChange,
  onConnectionChange,
  onResync,
}: SettingsPanelProps) {
  const [draftEndpoint, setDraftEndpoint] = useState(endpoint);
  const [draftToken, setDraftToken] = useState(token);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    // Show the effective address, so a desktop user sees the server that will
    // actually be used rather than an empty box that silently means something
    // unreachable.
    setDraftEndpoint(endpoint || DEFAULT_ENDPOINT);
    setDraftToken(token);
  }, [endpoint, token]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const dirty = draftEndpoint !== endpoint || draftToken !== token;

  return (
    <div
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 950,
        background: 'rgba(0, 0, 0, 0.18)',
        display: 'flex',
        justifyContent: 'flex-end',
      }}
    >
      <div
        role="dialog"
        aria-label="Settings"
        style={{
          width: 'min(440px, 96vw)',
          height: '100%',
          overflowY: 'auto',
          background: 'var(--primary-background)',
          borderLeft: '1px solid var(--divider)',
          boxShadow: SHADOW.menu,
          padding: 24,
          display: 'flex',
          flexDirection: 'column',
          gap: 24,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <h2 style={{ margin: 0, fontSize: TYPE.md.size, fontWeight: 700 }}>Settings</h2>
          <div style={{ flex: 1 }} />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            style={{ fontSize: 20, lineHeight: '20px', padding: 4, color: 'var(--text-muted)' }}
          >
            ×
          </button>
        </div>

        {/* -- connection (per device) -- */}
        <Section title="Sync server">
          <label style={labelStyle}>
            <span style={labelTextStyle}>Address</span>
            <input
              value={draftEndpoint}
              placeholder={DEFAULT_ENDPOINT}
              onChange={(e) => setDraftEndpoint(e.target.value)}
              style={inputStyle}
            />
          </label>

          <label style={labelStyle}>
            <span style={labelTextStyle}>Access token</span>
            <input
              type="password"
              value={draftToken}
              placeholder="paste your token"
              onChange={(e) => setDraftToken(e.target.value)}
              style={inputStyle}
            />
          </label>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              disabled={!dirty}
              onClick={() => {
                onConnectionChange(draftEndpoint.trim(), draftToken.trim());
                setSaved(true);
                window.setTimeout(() => setSaved(false), 1800);
              }}
              style={{
                ...primaryButtonStyle,
                opacity: dirty ? 1 : 0.4,
                cursor: dirty ? 'pointer' : 'default',
              }}
            >
              Save
            </button>
            <button
              type="button"
              onClick={onResync}
              style={secondaryButtonStyle}
              title="Discard local data and pull everything from the server again"
            >
              Force full resync
            </button>
            {saved ? (
              <span style={{ fontSize: TYPE.xs.size, color: 'var(--text-muted)' }}>Saved</span>
            ) : null}
          </div>

          <div style={{ fontSize: TYPE.xs.size, color: 'var(--text-muted)', lineHeight: '18px' }}>
            This device: <code>{deviceId}</code>
            <br />
            Status: {syncState.status}
            {syncState.pendingCount > 0 ? ` · ${syncState.pendingCount} pending` : ''}
            {syncState.lastError ? ` · ${syncState.lastError}` : ''}
          </div>
        </Section>

        {/* -- synced appearance -- */}
        <Section title="Appearance">
          <label style={labelStyle}>
            <span style={labelTextStyle}>Colour mode</span>
            <div style={{ display: 'flex', gap: 6 }}>
              {(['light', 'dark', 'system'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => onChange({ colorMode: mode })}
                  style={{
                    ...secondaryButtonStyle,
                    textTransform: 'capitalize',
                    borderColor:
                      settings.colorMode === mode ? 'var(--primary-accent)' : 'var(--divider)',
                    background:
                      settings.colorMode === mode ? 'var(--primary-accent)' : 'transparent',
                    color:
                      settings.colorMode === mode ? 'var(--primary-background)' : 'inherit',
                  }}
                >
                  {mode}
                </button>
              ))}
            </div>
          </label>

          <label style={labelStyle}>
            <span style={labelTextStyle}>Theme</span>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {PRESET_THEMES.map((theme) => {
                const selected =
                  settings.accent.toLowerCase() === theme.accent.toLowerCase() &&
                  settings.background.toLowerCase() === theme.background.toLowerCase();
                return (
                  <button
                    key={theme.name}
                    type="button"
                    title={theme.name}
                    onClick={() =>
                      onChange({ accent: theme.accent, background: theme.background })
                    }
                    style={{
                      width: 34,
                      height: 34,
                      borderRadius: '50%',
                      background: theme.background,
                      border: `2px solid ${selected ? 'var(--primary-text)' : 'var(--divider)'}`,
                      display: 'grid',
                      placeItems: 'center',
                    }}
                  >
                    <span
                      style={{
                        width: 14,
                        height: 14,
                        borderRadius: '50%',
                        background: theme.accent,
                        display: 'block',
                      }}
                    />
                  </button>
                );
              })}
            </div>
          </label>

          <div style={{ display: 'flex', gap: 12 }}>
            <label style={{ ...labelStyle, flex: 1 }}>
              <span style={labelTextStyle}>Accent</span>
              <input
                type="color"
                value={settings.accent}
                onChange={(e) => onChange({ accent: e.target.value })}
                style={{ ...inputStyle, height: 36, padding: 2 }}
              />
            </label>
            <label style={{ ...labelStyle, flex: 1 }}>
              <span style={labelTextStyle}>Background</span>
              <input
                type="color"
                value={settings.background}
                onChange={(e) => onChange({ background: e.target.value })}
                style={{ ...inputStyle, height: 36, padding: 2 }}
              />
            </label>
          </div>

          <label style={labelStyle}>
            <span style={labelTextStyle}>Week starts on</span>
            <div style={{ display: 'flex', gap: 6 }}>
              {[
                { value: 1 as const, label: 'Monday' },
                { value: 0 as const, label: 'Sunday' },
              ].map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onChange({ weekStartsOn: opt.value })}
                  style={{
                    ...secondaryButtonStyle,
                    borderColor:
                      settings.weekStartsOn === opt.value
                        ? 'var(--primary-accent)'
                        : 'var(--divider)',
                    background:
                      settings.weekStartsOn === opt.value ? 'var(--primary-accent)' : 'transparent',
                    color:
                      settings.weekStartsOn === opt.value ? 'var(--primary-background)' : 'inherit',
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </label>

          <Toggle
            label="Show the Someday area"
            checked={settings.showSomeday}
            onChange={(v) => onChange({ showSomeday: v })}
          />
          <Toggle
            label="Group timed tasks at the top of a day"
            checked={settings.highlightTimed}
            onChange={(v) => onChange({ highlightTimed: v })}
          />
        </Section>

        <Section title="Reminders">
          <NotificationHealth />
        </Section>

        <Section title="Keyboard">
          <Shortcut keys="← / →" what="Previous or next week" />
          <Shortcut keys="T" what="Jump to the current week" />
          <Shortcut keys="N" what="New task for today" />
          <Shortcut keys="Ctrl / ⌘ + F" what="Search" />
          <Shortcut keys="Enter" what="Add the next task while composing" />
          <Shortcut keys="Esc" what="Close a panel or the card" />
        </Section>

      </div>
    </div>
  );
}

/**
 * Reminder scheduler health.
 *
 * The desktop shell schedules notifications; the web build cannot. Rather than
 * hiding the difference, this reports it plainly — including the failure reason
 * when the shell could not deliver, which in practice is almost always a denied
 * notification permission. Without this the feature fails silently, which is the
 * worst possible behaviour for something the user is relying on to be reminded.
 */
function NotificationHealth() {
  const [status, setStatus] = useState<NotificationStatus | null>(null);
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void getNotificationStatus().then((s) => {
      if (cancelled) return;
      setStatus(s);
      setChecked(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  if (!isDesktop()) {
    return <Row label="Scheduler" value="desktop app only" />;
  }

  if (!checked) {
    return <p style={{ margin: 0, fontSize: TYPE.sm.size, color: 'var(--text-faint)' }}>Checking…</p>;
  }

  if (!status) {
    return (
      <p style={{ margin: 0, fontSize: TYPE.sm.size, color: '#CD2C54', lineHeight: '20px' }}>
        The desktop shell did not answer. Reminders may not fire.
      </p>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <Row label="Scheduler" value={status.enabled ? 'on' : 'off'} />
      <Row
        label="Armed"
        value={`${status.pending} reminder${status.pending === 1 ? '' : 's'}`}
      />
      <Row label="Checks every" value={`${status.tick_seconds}s`} />
      {status.last_error ? (
        <p
          style={{
            margin: 0,
            fontSize: TYPE.xs.size,
            lineHeight: '17px',
            color: '#CD2C54',
            background: 'var(--surface-sunken)',
            borderRadius: RADIUS.s,
            padding: '7px 9px',
          }}
        >
          {status.last_error}
        </p>
      ) : null}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: TYPE.sm.size }}>
      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
      <span style={{ fontVariantNumeric: 'tabular-nums' }}>{value}</span>
    </div>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div>
        <h3
          style={{
            margin: 0,
            fontSize: TYPE.sm.size,
            fontWeight: 600,
            textTransform: 'uppercase',
            letterSpacing: 0.6,
            color: 'var(--text-muted)',
          }}
        >
          {title}
        </h3>
      </div>
      {children}
    </section>
  );
}

function Toggle({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange(next: boolean): void;
}) {
  return (
    <label
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        fontSize: TYPE.sm.size,
        cursor: 'pointer',
      }}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ width: 16, height: 16, accentColor: 'var(--primary-accent)' }}
      />
      {label}
    </label>
  );
}

function Shortcut({ keys, what }: { keys: string; what: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, fontSize: TYPE.sm.size }}>
      <kbd
        style={{
          fontFamily: 'var(--font-mono)',
          fontSize: TYPE.xs.size,
          background: 'var(--surface-sunken)',
          border: '1px solid var(--divider)',
          borderRadius: 4,
          padding: '2px 6px',
          minWidth: 68,
          textAlign: 'center',
          flex: '0 0 auto',
        }}
      >
        {keys}
      </kbd>
      <span style={{ color: 'var(--text-muted)' }}>{what}</span>
    </div>
  );
}

const labelStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 5,
};

const labelTextStyle: React.CSSProperties = {
  fontSize: TYPE.xs.size,
  color: 'var(--text-muted)',
  textTransform: 'uppercase',
  letterSpacing: 0.5,
};

const inputStyle: React.CSSProperties = {
  width: '100%',
  border: '1px solid var(--divider)',
  borderRadius: RADIUS.s,
  background: 'var(--surface-sunken)',
  padding: '8px 10px',
  fontSize: TYPE.sm.size,
  outline: 'none',
};

const primaryButtonStyle: React.CSSProperties = {
  background: 'var(--primary-accent)',
  color: 'var(--primary-background)',
  borderRadius: RADIUS.menuItem,
  padding: '8px 16px',
  fontSize: TYPE.sm.size,
  fontWeight: 500,
};

const secondaryButtonStyle: React.CSSProperties = {
  border: '1px solid var(--divider)',
  borderRadius: RADIUS.menuItem,
  padding: '8px 14px',
  fontSize: TYPE.sm.size,
};
