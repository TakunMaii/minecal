/**
 * The application shell.
 *
 * Owns the view state that is genuinely local to this window (which week is
 * showing, which panel is open) and translates user intent into ops. All
 * persistence and merging is delegated to the sync client.
 *
 * Keeping "what am I looking at" separate from "what is true" is what lets the
 * app stay responsive while a sync is in flight: navigating a week never waits
 * for a network round trip.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  addDays,
  addMonths,
  addWeeks,
  addYears,
  describeRecurrence,
  extractSmartTime,
  monthLabel,
  newId,
  startOfWeek,
  todayString,
  weekDays,
  weekNumber as isoWeekNumber,
  type Recurrence,
  type TaskRecord,
} from '@minecal/shared';

import { Header, VIEW_ORDER, type CalendarViewMode } from './components/Header.tsx';
import { MonthGrid } from './components/MonthGrid.tsx';
import { YearGrid } from './components/YearGrid.tsx';
import { DragPreview } from './components/DragPreview.tsx';
import { SearchOverlay } from './components/SearchOverlay.tsx';
import { SettingsPanel } from './components/SettingsPanel.tsx';
import { SomedayPanel } from './components/SomedayPanel.tsx';
import { TaskCard } from './components/TaskCard.tsx';
import { WeekGrid } from './components/WeekGrid.tsx';
import { useDragLayer, type DropTarget } from './components/useDragLayer.ts';
import { useCommit, useMineCal, useReplica, useSettings } from './data/store.tsx';
import {
  isDesktop,
  requestNotificationPermission,
  setRemindersEnabled,
  syncReminders,
} from './data/notifications.ts';
import { applyTheme, watchSystemTheme } from './theme.ts';
import {
  buildMonthView,
  buildWeekView,
  buildYearView,
  monthLabelFromKey,
  shiftMonth,
  resolveRow,
  type TaskRow,
} from './view/view-model.ts';
import type { SearchHit } from './view/view-model.ts';

/** Pseudo-date the hit-tester reports when the pointer is over the Someday area. */
const SOMEDAY_SENTINEL = '__someday__';

/** Where the card is anchored, plus the row it describes. */
interface OpenCard {
  row: TaskRow;
  anchor: DOMRect;
}

export function App() {
  const api = useMineCal();
  const { client } = useReplica();
  const settings = useSettings();
  const commit = useCommit();

  const [today, setToday] = useState(() => todayString());
  const [anchor, setAnchor] = useState(() => todayString());
  /**
   * Which grid is showing. Held here rather than in the header so the keyboard
   * shortcuts and the switcher both drive the same state.
   *
   * Not persisted: opening on the week view is the intended default, and a
   * remembered month view would be a surprise on the next launch.
   */
  const [mode, setMode] = useState<CalendarViewMode>('week');
  const [card, setCard] = useState<OpenCard | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  // Keep "today" honest across midnight without a reload.
  useEffect(() => {
    const id = window.setInterval(() => {
      const now = todayString();
      setToday((prev) => (prev === now ? prev : now));
    }, 60_000);
    return () => window.clearInterval(id);
  }, []);

  // Apply the theme whenever the synced settings change.
  useEffect(() => {
    applyTheme(settings);
  }, [settings]);

  // Follow the system colour scheme while colour mode is "system".
  useEffect(() => {
    if (settings.colorMode !== 'system') return;
    return watchSystemTheme(() => applyTheme(settings));
  }, [settings]);

  // Keep the desktop shell's reminder queue in step with the data. Reminders are
  // a projection of the tasks, so they are recomputed wholesale whenever
  // anything changes; the shell replaces its queue atomically.
  useEffect(() => {
    void syncReminders(client.replica);
  }, [client.replica, api.version]);

  const weekStartsOn = settings.weekStartsOn;
  const days = useMemo(() => weekDays(anchor, weekStartsOn), [anchor, weekStartsOn]);

  const view = useMemo(
    () => buildWeekView(client.replica, days, today, { showSomeday: settings.showSomeday }),
    // `api.version` is the signal that the replica's contents changed.
    [client.replica, days, today, settings.showSomeday, api.version],
  );

  const monthView = useMemo(
    () =>
      buildMonthView(client.replica, anchor.slice(0, 7), today, weekStartsOn, {
        showSomeday: false,
      }),
    [client.replica, anchor, today, weekStartsOn, api.version],
  );

  const yearViewValue = useMemo(
    () => buildYearView(client.replica, Number(anchor.slice(0, 4))),
    [client.replica, anchor, api.version],
  );

  // -- navigation -----------------------------------------------------------

  /**
   * Move one period in the current view.
   *
   * The arrows and the left/right keys mean "the previous unit of whatever I am
   * looking at": a week in the week view, a month in the month view, a year in
   * the year view. A single pair of handlers rather than six, so the two views
   * cannot drift apart in behaviour.
   */
  const shiftPeriod = useCallback(
    (delta: number) => {
      setAnchor((a) => {
        if (mode === 'month') return addMonths(a, delta);
        if (mode === 'year') return addYears(a, delta);
        return addDays(a, delta * 7);
      });
    },
    [mode],
  );

  const goPrev = useCallback(() => shiftPeriod(-1), [shiftPeriod]);
  const goNext = useCallback(() => shiftPeriod(1), [shiftPeriod]);
  const goToday = useCallback(() => setAnchor(todayString()), []);

  const isCurrentWeek = useMemo(
    () => startOfWeek(anchor, weekStartsOn) === startOfWeek(today, weekStartsOn),
    [anchor, today, weekStartsOn],
  );

  /** Heading text for the current view. */
  const periodLabel = useMemo(() => {
    if (mode === 'month') return monthLabel(anchor);
    if (mode === 'year') return anchor.slice(0, 4);
    return monthLabel(anchor);
  }, [mode, anchor]);

  /** Cycle to the next view, used by the `M` shortcut. */
  const cycleView = useCallback(() => {
    setMode((current) => {
      const index = VIEW_ORDER.indexOf(current);
      return VIEW_ORDER[(index + 1) % VIEW_ORDER.length] ?? 'week';
    });
  }, []);

  // -- mutations ------------------------------------------------------------

  /**
   * The override already recorded for a drawn row, if any.
   *
   * An occurrence override is merged as a whole object, so every write has to
   * carry the existing fields forward — otherwise dragging a task you had
   * already ticked would silently un-tick it.
   */
  const overrideFor = useCallback(
    (row: TaskRow) => {
      if (!row.recurring) return undefined;
      return client.replica.tasks.get(row.taskId)?.overrides[row.occurrenceDate];
    },
    [client.replica],
  );

  const createTask = useCallback(
    (date: string | null, rawTitle: string) => {
      // Smart time recognition runs on every new task, so "9:30 Standup" needs
      // no extra step. If it does not match, the title is stored verbatim.
      const parsed = extractSmartTime(rawTitle);
      const title = parsed ? parsed.title : rawTitle;
      const time = parsed ? parsed.time : null;

      // Append after the existing tasks of that day so it does not land on top.
      const siblings = [...client.replica.tasks.values()].filter(
        (t) => t.fields.deletedAt === null && t.fields.date === date,
      );
      let maxOrder: number | undefined;
      for (const t of siblings) {
        if (maxOrder === undefined || t.fields.sortOrder > maxOrder) maxOrder = t.fields.sortOrder;
      }

      const op = client.ops.createTask({
        title,
        date,
        time,
        sortOrder: maxOrder === undefined ? 1024 : maxOrder + 1024,
      });
      void commit(op);
    },
    [client, commit],
  );

  const toggleRow = useCallback(
    (row: TaskRow, next: boolean) => {
      if (row.recurring) {
        // Ticking one occurrence must not tick the whole series.
        void commit(
          client.ops.completeOccurrence(row.taskId, row.occurrenceDate, next, overrideFor(row)),
        );
      } else {
        void commit(client.ops.setCompleted(row.taskId, next));
      }
    },
    [client, commit, overrideFor],
  );

  const commitTitle = useCallback(
    (row: TaskRow, title: string) => {
      // Re-run recognition so a time typed into an existing title is picked up.
      const parsed = extractSmartTime(title);
      if (parsed) {
        void commit(
          client.ops.updateTask(row.taskId, { title: parsed.title, time: parsed.time }),
        );
      } else {
        void commit(client.ops.updateTask(row.taskId, { title }));
      }
    },
    [client, commit],
  );

  /**
   * Move a row to a day, or into Someday when the target has no date.
   *
   * Three cases have to be distinguished, and getting them wrong is what makes
   * recurring tasks feel broken:
   *  • a plain task moves by setting its date;
   *  • one occurrence of a series moves by writing an override, leaving the
   *    series itself untouched;
   *  • a drop into Someday clears the date, and with it any time.
   */
  const moveRow = useCallback(
    (row: TaskRow, target: DropTarget) => {
      if (row.recurring) {
        void commit(
          client.ops.moveOccurrence(row.taskId, row.occurrenceDate, target.date, overrideFor(row)),
        );
        return;
      }

      const existing = client.replica.tasks.get(row.taskId);
      if (!existing) return;

      // Recompute the target day's order from the rows already drawn there.
      const targetColumn = view.days.find((d) => d.date === target.date);
      const siblings = (targetColumn?.rows ?? []).filter(
        (r) => r.taskId !== row.taskId && !r.recurring,
      );
      const orders = siblings.map((r) => r.sortOrder);
      const index = Math.max(0, Math.min(orders.length, target.index));
      const before = index > 0 ? orders[index - 1] : undefined;
      const after = index < orders.length ? orders[index] : undefined;

      let sortOrder: number;
      if (before === undefined && after === undefined) sortOrder = 1024;
      else if (before === undefined) sortOrder = (after as number) - 512;
      else if (after === undefined) sortOrder = before + 512;
      else sortOrder = (before + after) / 2;

      void commit(client.ops.updateTask(row.taskId, { date: target.date, sortOrder }));
    },
    [client, commit, view.days],
  );


  /** Drag a row into the Someday area. */

  const openCard = useCallback((row: TaskRow, anchorRect: DOMRect) => {
    setCard({ row, anchor: anchorRect });
  }, []);

  const closeCard = useCallback(() => setCard(null), []);

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => setToast((t) => (t === message ? null : t)), 2600);
  }, []);

  /** Drag a row into the Someday area. */
  const moveToSomeday = useCallback(
    (row: TaskRow) => {
      if (row.recurring) {
        // An occurrence cannot become undated without leaving its series, so the
        // honest behaviour is to remove that day from the series.
        void commit(client.ops.skipOccurrence(row.taskId, row.occurrenceDate, overrideFor(row)));
        showToast('Removed that day from the repeating task.');
        return;
      }
      void commit(client.ops.updateTask(row.taskId, { date: null, time: null }));
    },
    [client, commit, showToast],
  );

  const deleteRow = useCallback(
    (row: TaskRow) => {
      if (row.recurring) {
        void commit(client.ops.skipOccurrence(row.taskId, row.occurrenceDate, overrideFor(row)));
      }
      else void commit(client.ops.deleteTask(row.taskId));
      setCard(null);
    },
    [client, commit],
  );

  /**
   * The drag layer lives here rather than in the grid because two separate
   * regions need it: the seven day columns, and the Someday list. Sharing one
   * instance is what allows a task to be dragged from a day into Someday and back.
   */
  const dragController = useDragLayer({
    onDrop: (row, target) => {
      if (target.date === SOMEDAY_SENTINEL) moveToSomeday(row);
      else moveRow(row, target);
    },
    onFlipPrev: goPrev,
    onFlipNext: goNext,
  });

  // -- keyboard -------------------------------------------------------------

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      const typing =
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable);

      // Search works even while typing, so it can be summoned from anywhere.
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setSearchOpen(true);
        return;
      }

      // Escape closes the topmost thing, in priority order.
      if (event.key === 'Escape') {
        if (searchOpen) setSearchOpen(false);
        else if (settingsOpen) setSettingsOpen(false);
        else if (card) setCard(null);
        return;
      }

      // Everything below is a bare key, so it must not fire while typing.
      if (typing || card || searchOpen || settingsOpen) return;

      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        goPrev();
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        goNext();
      } else if (event.key.toLowerCase() === 't') {
        event.preventDefault();
        goToday();
      } else if (event.key.toLowerCase() === 'm') {
        // Cycle week -> month -> year, so the header switcher has a keyboard path
        // and the three views are reachable without the mouse.
        event.preventDefault();
        cycleView();
      } else if (event.key.toLowerCase() === 'n') {
        event.preventDefault();
        createTask(today, '');
      }
    };

    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [card, createTask, cycleView, goNext, goPrev, goToday, searchOpen, settingsOpen, today]);

  // -- card wiring ----------------------------------------------------------

  const cardTask: TaskRecord | null = card ? client.replica.tasks.get(card.row.taskId) ?? null : null;
  const cardSubtasks = useMemo(
    () => (card ? client.replica.subtasksOf(card.row.taskId) : []),
    [card, client.replica, api.version],
  );

  /**
   * Jump to whatever week contains a search hit, then open its card. An undated
   * task lives in Someday, which is always on screen.
   */
  const goToHit = useCallback(
    (hit: SearchHit) => {
      setSearchOpen(false);
      if (hit.date) setAnchor(hit.date);
      // Wait a frame for the week to render before measuring the row's position.
      window.setTimeout(() => {
        const row = [...view.days.flatMap((d) => d.rows), ...view.someday].find(
          (r) => r.taskId === hit.taskId,
        );
        const selector = hit.date
          ? `[data-date="${hit.date}"] [data-task-id="${hit.taskId}"]`
          : `[data-task-id="${hit.taskId}"]`;
        const el = document.querySelector<HTMLElement>(selector);
        if (!row || !el) {
          showToast('That task is not visible in this view.');
          return;
        }
        setCard({ row, anchor: el.getBoundingClientRect() });
      }, 60);
    },
    [showToast, view.days, view.someday],
  );

  return (
    <div
      style={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        padding: '0 32px',
        overflow: 'hidden',
      }}
    >
      <Header
        anchorDate={anchor}
        weekNumber={isoWeekNumber(anchor)}
        isCurrentWeek={isCurrentWeek}
        mode={mode}
        periodLabel={periodLabel}
        onPrev={goPrev}
        onNext={goNext}
        onSelectView={setMode}
        onToday={goToday}
        onSearch={() => setSearchOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        syncState={api.syncState}
        configured={api.configured}
      />

      <main
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          paddingBottom: 24,
        }}
      >
        {mode === 'week' ? (
          <WeekGrid
            view={view}
            weekStartsOn={weekStartsOn}
            onToggle={toggleRow}
            onOpen={openCard}
            onCommitTitle={commitTitle}
            onCreate={createTask}
            drag={dragController}
          />
        ) : mode === 'month' ? (
          <MonthGrid
            view={monthView}
            weekStartsOn={weekStartsOn}
            onToggle={toggleRow}
            onOpen={openCard}
            onOpenDay={(date) => {
              // Clicking a day number opens that week, which is where the day's
              // tasks can actually be edited.
              setAnchor(date);
              setMode('week');
            }}
            drag={dragController}
          />
        ) : (
          <YearGrid
            view={yearViewValue}
            weekStartsOn={weekStartsOn}
            onOpenMonth={(month) => {
              setAnchor(`${month}-01`);
              setMode('month');
            }}
            onOpenDay={(date) => {
              setAnchor(date);
              setMode('week');
            }}
          />
        )}

        {settings.showSomeday && mode === 'week' ? (
          <div
            ref={(el) => dragController.registerZone(SOMEDAY_SENTINEL, el)}
          >
            <SomedayPanel
              rows={view.someday}
              onToggle={toggleRow}
              onOpen={openCard}
              onCommitTitle={commitTitle}
              onCreate={(title) => createTask(null, title)}
              onDragStart={dragController.begin}
              shouldSuppressClick={dragController.shouldSuppressClick}
              draggingKey={dragController.drag?.row.key ?? null}
            />
          </div>
        ) : null}
      </main>

      {card && cardTask ? (
        <TaskCard
          task={cardTask}
          row={card.row}
          subtasks={cardSubtasks}
          anchor={card.anchor}
          displayDate={card.row.date || today}
          onClose={closeCard}
          onChange={(changes) => void commit(client.ops.updateTask(card.row.taskId, changes))}
          onMoveOccurrence={(to) => {
            if (card.row.recurring) {
              void commit(
                client.ops.moveOccurrence(
                  card.row.taskId, card.row.occurrenceDate, to, overrideFor(card.row),
                ),
              );
            } else {
              void commit(client.ops.updateTask(card.row.taskId, { date: to }));
            }
            closeCard();
          }}
          onSkipOccurrence={() => {
            void commit(
              client.ops.skipOccurrence(card.row.taskId, card.row.occurrenceDate, overrideFor(card.row)),
            );
            closeCard();
          }}
          onChangeRecurrence={(rule: Recurrence | null) =>
            void commit(client.ops.updateTask(card.row.taskId, { recurrence: rule }))
          }
          onDelete={() => deleteRow(card.row)}
          onAddSubtask={(title) =>
            void commit(
              client.ops.appendSubtask(
                card.row.taskId,
                client.replica.subtasksOf(card.row.taskId),
              ),
            ).then(() => {
              // The append op carries an empty title; set it in a second op so
              // the sort order and the text are both recorded.
              const subs = client.replica.subtasksOf(card.row.taskId);
              const last = subs[subs.length - 1];
              if (last) void commit(client.ops.updateSubtask(last.id, { title }));
            })
          }
          onToggleSubtask={(id, next) => void commit(client.ops.updateSubtask(id, { completed: next }))}
          onCommitSubtaskTitle={(id, title) => void commit(client.ops.updateSubtask(id, { title }))}
          onToggleSubtaskStar={(id) => {
            const sub = client.replica.subtasks.get(id);
            if (sub) void commit(client.ops.updateSubtask(id, { starred: !sub.fields.starred }));
          }}
          onIndentSubtask={(id, delta) => {
            const sub = client.replica.subtasks.get(id);
            if (!sub) return;
            const next = Math.max(0, Math.min(2, sub.fields.indent + delta));
            void commit(client.ops.updateSubtask(id, { indent: next }));
          }}
          onDeleteSubtask={(id) => void commit(client.ops.deleteSubtask(id))}
        />
      ) : null}

      {searchOpen ? (
        <SearchOverlay
          replica={client.replica}
          onClose={() => setSearchOpen(false)}
          onSelect={goToHit}
        />
      ) : null}

      {settingsOpen ? (
        <SettingsPanel
          settings={settings}
          endpoint={api.endpoint}
          token={api.token}
          syncState={api.syncState}
          deviceId={client.deviceId}
          onClose={() => setSettingsOpen(false)}
          onChange={(changes) => void commit(client.ops.updateSettings(changes))}
          onConnectionChange={(endpoint, token) => {
            api.updateConnection(endpoint, token);
            // The connection is now live; the sync indicator in the header reports
            // whether it actually succeeded, so the toast only needs to confirm
            // the save.
            showToast('Saved — connecting…');
          }}
          onResync={() => {
            void api.resync().then(() => showToast('Resynced from the server.'));
          }}
        />
      ) : null}

      {toast ? (
        <div
          role="status"
          style={{
            position: 'fixed',
            bottom: 24,
            left: '50%',
            transform: 'translateX(-50%)',
            zIndex: 1000,
            background: 'var(--surface-raised)',
            backdropFilter: 'blur(6px)',
            border: '1px solid var(--divider)',
            boxShadow: '0 8px 16px rgba(0, 0, 0, 0.1)',
            borderRadius: 12,
            padding: '10px 16px',
            fontSize: 14,
          }}
        >
          {toast}
        </div>
      ) : null}
    </div>
  );
}

export { addWeeks, describeRecurrence, newId, resolveRow };
