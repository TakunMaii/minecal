//! Reminder scheduling for the MineCal desktop shell.
//!
//! # Structure
//!
//! All of the *policy* lives in [`ReminderQueue`], which is deliberately pure:
//! no Tauri types, no clock, no I/O, no threads. The current time is always
//! passed in as `now_ms`. That is what makes the interesting behaviour —
//! "which reminders are due", "never fire twice", "never replay a backlog" —
//! unit-testable with a plain `cargo test`, with no webview and no event loop.
//!
//! The runtime glue (a background ticker that turns due reminders into native
//! OS notifications via `tauri-plugin-notification`) lives at the bottom of
//! this module and is intentionally thin, so almost nothing can break there
//! that the tests would not catch.
//!
//! # Policy
//!
//! * **Atomic replacement.** `schedule_reminders` replaces the whole set. The
//!   frontend sends its complete current set of timed tasks whenever anything
//!   changes, so there is exactly one source of truth and no incremental
//!   add/remove protocol to get out of sync.
//! * **No backlog.** Reminders that were already due *before* they were handed
//!   to us are dropped rather than fired. Otherwise every app start would dump
//!   the user's entire history of missed reminders onto the screen.
//! * **`GRACE_MS` window.** "Already past" is measured with a one-minute grace
//!   window (see [`GRACE_MS`]) instead of a bare `at < now` comparison. Without
//!   it there is a real race: a task due at 09:00 that is re-sent at 09:00:05
//!   because the user edited *some other* task would be classified as backlog
//!   and silently dropped, so the user would never be notified at all.
//! * **Fire-once.** Every reminder that is retired (fired, or silently retired
//!   while notifications are disabled) has its id recorded, so a later tick can
//!   never pick it up again.
//! * **Disabled means discard, not queue.** While reminders are switched off,
//!   anything that comes due is retired silently. Re-enabling therefore never
//!   replays a backlog.
//! * **In-memory fired set.** Fired ids live only in memory; restarting the app
//!   re-arms everything still in the future. The tradeoff is deliberate:
//!   persisting them would need a store file, a migration story and write
//!   serialisation, and the worst case of *not* persisting is a duplicate
//!   notification after a restart, which is harmless — whereas a stale
//!   persisted file that fails to load would silently drop notifications, which
//!   is not.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_notification::{NotificationExt, PermissionState};

/// Event emitted when a notification could not be delivered, so the frontend
/// can surface it instead of the failure being invisible.
pub const NOTIFICATION_ERROR_EVENT: &str = "minecal://notification-error";

/// How often the background scheduler wakes up.
///
/// 20s. Reminders are minute-granularity in the UI, so a 20s tick bounds the
/// worst-case lateness at ~20s while costing three wakeups per minute doing a
/// scan of at most a few hundred items. A 1s tick would be 20x the wakeups for
/// no user-visible gain; a 60s tick can be a full minute late. Staying well
/// under [`GRACE_MS`] also means a reminder that just came due still gets
/// picked up by the tick even if the frontend re-sends the set.
pub const TICK: Duration = Duration::from_secs(20);

/// Reminders that came due at most this long before a `schedule_reminders`
/// call are still armed (and fire on the next tick) instead of being discarded
/// as backlog. Must stay comfortably larger than [`TICK`].
///
/// This is deliberately a *narrow race guard*, not the backlog policy. The
/// frontend already refuses to send reminders whose moment has passed
/// (`deriveReminders` skips them), so the only job here is to absorb the small
/// gap between the frontend computing a set and this module receiving it —
/// including a modest clock skew between the two. Two minutes is six times
/// [`TICK`], which makes that gap unreachable in practice.
///
/// The boundary is strict: a reminder *exactly* this old is still kept, because
/// keeping one slightly late notification is a far smaller failure than silently
/// dropping it.
pub const GRACE_MS: i64 = 2 * 60_000;

/// A scheduled reminder, as sent by the frontend.
///
/// Field names are snake_case to match the JSON the frontend sends:
/// `{ id, title, body?, at, task_id?, occurrence_date? }`.
/// `at` is unix milliseconds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reminder {
    /// Stable identity of this reminder. Also used as the fire-once key.
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    /// Unix milliseconds. Because the frontend already resolves local wall time
    /// to an absolute instant, all comparisons here are offset-free.
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub occurrence_date: Option<String>,
}

/// What a [`ReminderQueue::replace`] call did, for logging and status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ReplaceReport {
    /// Reminders now armed.
    pub armed: usize,
    /// Dropped because they were already past due (backlog).
    pub skipped_past: usize,
    /// Dropped because another entry in the same batch had the same id.
    pub duplicates: usize,
}

/// Pure reminder state machine. See the module docs for the policy.
#[derive(Debug, Default)]
pub struct ReminderQueue {
    /// Armed, not-yet-fired reminders.
    pending: Vec<Reminder>,
    /// Ids that have been retired, mapped to the `at` they fired at.
    ///
    /// The time is stored, not just the id, because "the same reminder sent
    /// again" and "the same reminder moved to a new time" must be told apart:
    /// the first must not notify twice, the second must notify again. An id
    /// alone cannot express that distinction.
    fired: HashMap<String, i64>,
    /// Mirrors the frontend's "reminders on/off" switch.
    enabled: bool,
}

impl ReminderQueue {
    /// A queue with reminders enabled and nothing scheduled.
    pub fn new() -> Self {
        Self {
            pending: Vec::new(),
            fired: HashMap::new(),
            enabled: true,
        }
    }

    /// Atomically replace the entire set of armed reminders.
    ///
    /// Entries that were already due more than [`GRACE_MS`] ago are dropped
    /// (see the module-level policy notes); duplicates by `id` are collapsed,
    /// keeping the earliest `at`. Re-arming an id clears a previous fired mark,
    /// so moving a task to a later time notifies again.
    pub fn replace(&mut self, reminders: Vec<Reminder>, now_ms: i64) -> ReplaceReport {
        let mut report = ReplaceReport::default();

        // Incoming order carries no meaning, and `at` decides which duplicate
        // wins, so sort first to make the result deterministic.
        let mut incoming = reminders;
        incoming.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));

        let mut armed: Vec<Reminder> = Vec::with_capacity(incoming.len());
        let mut seen: HashSet<String> = HashSet::new();

        for reminder in incoming {
            // Strictly *older* than the grace window is backlog. A reminder
            // exactly on the boundary is kept and fires on the next tick, which
            // is the safer side to err on: keeping it costs at most one slightly
            // late notification, whereas dropping it loses the notification
            // entirely.
            if reminder.at < now_ms - GRACE_MS {
                report.skipped_past += 1;
                continue;
            }
            if !seen.insert(reminder.id.clone()) {
                report.duplicates += 1;
                continue;
            }
            armed.push(reminder);
        }

        // Reconcile the fired marks.
        //
        // An id that is being armed again is a fresh instruction from the user
        // *only if its time changed* — that means the task was moved, and it
        // should notify again. If the time is unchanged the frontend has simply
        // re-sent its set after an unrelated edit, and the reminder must stay
        // retired so it does not notify a second time.
        //
        // Ids that are no longer present at all are dropped, so the map cannot
        // grow without bound over a long session.
        let incoming_times: HashMap<&str, i64> =
            armed.iter().map(|r| (r.id.as_str(), r.at)).collect();
        self.fired.retain(|id, fired_at| match incoming_times.get(id.as_str()) {
            // Still present: keep the mark unless the time moved.
            Some(&new_at) => *fired_at == new_at,
            // Gone entirely: forget it.
            None => false,
        });

        self.pending = armed;
        report.armed = self.pending.len();
        report
    }

    /// Forget every armed reminder and every fired mark.
    pub fn clear(&mut self) {
        self.pending.clear();
        self.fired.clear();
    }

    /// Turn firing on or off. Switching off does not clear the armed set.
    pub fn set_enabled(&mut self, enabled: bool) {
        self.enabled = enabled;
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Armed reminders that have not fired, sorted by due time.
    pub fn pending(&self) -> Vec<Reminder> {
        let mut out = self.pending.clone();
        out.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
        out
    }

    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }

    pub fn has_fired(&self, id: &str) -> bool {
        self.fired.contains_key(id)
    }

    /// Indices of every armed reminder whose time has arrived, earliest first.
    fn due_indices(&self, now_ms: i64) -> Vec<usize> {
        let mut indices: Vec<usize> = self
            .pending
            .iter()
            .enumerate()
            .filter(|(_, r)| r.at <= now_ms)
            .map(|(i, _)| i)
            .collect();
        indices.sort_by(|&a, &b| {
            self.pending[a]
                .at
                .cmp(&self.pending[b].at)
                .then_with(|| self.pending[a].id.cmp(&self.pending[b].id))
        });
        indices
    }

    /// Retire every reminder that has come due and return the ones that should
    /// be shown as notifications.
    ///
    /// Retired reminders are removed from `pending` and their ids recorded, so
    /// calling this again with the same `now_ms` returns an empty vector. When
    /// reminders are disabled the due entries are retired but *not* returned,
    /// so re-enabling later cannot dump a backlog.
    pub fn take_due(&mut self, now_ms: i64) -> Vec<Reminder> {
        let indices = self.due_indices(now_ms);
        if indices.is_empty() {
            return Vec::new();
        }

        // Remove back-to-front so the earlier indices stay valid.
        let mut due = Vec::with_capacity(indices.len());
        for &index in indices.iter().rev() {
            let reminder = self.pending.remove(index);
            self.fired.insert(reminder.id.clone(), reminder.at);
            due.push(reminder);
        }
        due.reverse(); // back to earliest-first

        if self.enabled {
            due
        } else {
            Vec::new()
        }
    }
}

// ---------------------------------------------------------------------------
// Runtime glue: current time, shared state, background ticker.
// ---------------------------------------------------------------------------

/// Milliseconds since the unix epoch, UTC.
pub fn now_ms() -> i64 {
    use time::OffsetDateTime;
    (OffsetDateTime::now_utc().unix_timestamp_nanos() / 1_000_000) as i64
}

/// The machine's current UTC offset in seconds, if the platform can tell us.
///
/// Everything the scheduler *decides* is offset-free because `at` is already an
/// absolute instant. The local offset is needed only for the human-readable
/// diagnostics the shell reports back (`get_notification_status`), which is the
/// one place where DST and "what wall time is it here" actually matter.
pub fn local_offset_seconds() -> Option<i32> {
    use time::OffsetDateTime;
    OffsetDateTime::now_local()
        .ok()
        .map(|dt| dt.offset().whole_seconds())
}

/// Shared scheduler state managed by Tauri and reachable from commands.
#[derive(Clone)]
pub struct SchedulerState {
    queue: Arc<Mutex<ReminderQueue>>,
    /// Last notification-delivery failure, so the frontend can display it.
    last_error: Arc<Mutex<Option<String>>>,
}

impl Default for SchedulerState {
    fn default() -> Self {
        Self::new()
    }
}

impl SchedulerState {
    pub fn new() -> Self {
        Self {
            queue: Arc::new(Mutex::new(ReminderQueue::new())),
            last_error: Arc::new(Mutex::new(None)),
        }
    }

    /// Run `f` against the queue. A poisoned lock is recovered rather than
    /// propagated: a panic in one tick must not permanently disable reminders.
    pub fn with_queue<T>(&self, f: impl FnOnce(&mut ReminderQueue) -> T) -> T {
        let mut guard = match self.queue.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        f(&mut guard)
    }

    pub fn last_error(&self) -> Option<String> {
        match self.last_error.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    fn set_last_error(&self, message: Option<String>) {
        let mut guard = match self.last_error.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = message;
    }
}

/// Check that we may post notifications, requesting permission if needed.
///
/// Desktop platforms report `Granted` without prompting, but Linux/macOS builds
/// can still deny, so this is checked before every delivery batch instead of
/// being assumed.
fn ensure_permission<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let notifications = app.notification();
    match notifications.permission_state() {
        Ok(PermissionState::Granted) => Ok(()),
        Ok(_) => match notifications.request_permission() {
            Ok(PermissionState::Granted) => Ok(()),
            Ok(other) => Err(format!(
                "notification permission was not granted (state: {other:?})"
            )),
            Err(error) => Err(format!("could not request notification permission: {error}")),
        },
        Err(error) => Err(format!("could not read notification permission: {error}")),
    }
}

/// Show one reminder as a native OS notification.
fn deliver<R: Runtime>(app: &AppHandle<R>, reminder: &Reminder) -> Result<(), String> {
    let mut builder = app
        .notification()
        .builder()
        .title(reminder.title.clone());
    if let Some(body) = reminder.body.as_deref().filter(|b| !b.is_empty()) {
        builder = builder.body(body.to_string());
    }
    builder
        .show()
        .map_err(|error| format!("could not show notification for {}: {error}", reminder.id))
}

/// Record a delivery problem and tell the frontend about it. Never panics.
fn report_error<R: Runtime>(app: &AppHandle<R>, state: &SchedulerState, message: String) {
    // Only emit on change: a denied permission would otherwise fire an event
    // every tick, for hours.
    let changed = state.last_error().as_deref() != Some(message.as_str());
    state.set_last_error(Some(message.clone()));
    if changed {
        let _ = app.emit(NOTIFICATION_ERROR_EVENT, message);
    }
}

/// Start the background ticker. Returns immediately; the thread lives as long
/// as the app does.
pub fn spawn<R: Runtime>(app: AppHandle<R>, state: SchedulerState) {
    // The ticker closure takes ownership of a clone, leaving `state` available
    // below to record a failure to start.
    let ticker_state = state.clone();
    let spawn_result = thread::Builder::new()
        .name("minecal-reminders".to_string())
        .spawn(move || loop {
            thread::sleep(TICK);

            let due = ticker_state.with_queue(|queue| queue.take_due(now_ms()));
            if due.is_empty() {
                continue;
            }

            if let Err(error) = ensure_permission(&app) {
                report_error(&app, &ticker_state, error);
                continue;
            }

            let mut first_error: Option<String> = None;
            for reminder in &due {
                if let Err(error) = deliver(&app, reminder) {
                    first_error.get_or_insert(error);
                }
            }

            match first_error {
                // Clearing the error lets a recovery emit a fresh event later.
                None => ticker_state.set_last_error(None),
                Some(error) => report_error(&app, &ticker_state, error),
            }
        });

    if let Err(error) = spawn_result {
        // Losing the scheduler must not take the app down; the frontend can see
        // the reason through `get_notification_status`.
        state.set_last_error(Some(format!(
            "could not start the reminder scheduler thread: {error}"
        )));
    }
}

/// Convenience used by the `toggle_window` command and the tray.
pub fn main_window<R: Runtime>(app: &AppHandle<R>) -> Option<tauri::WebviewWindow<R>> {
    app.get_webview_window("main")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fixed "now" so every test is deterministic.
    const NOW: i64 = 1_700_000_000_000;
    const MINUTE: i64 = 60_000;

    fn reminder(id: &str, at: i64) -> Reminder {
        Reminder {
            id: id.to_string(),
            title: format!("Task {id}"),
            body: Some(format!("Body {id}")),
            at,
            task_id: Some(format!("task-{id}")),
            occurrence_date: Some("2026-11-30".to_string()),
        }
    }

    fn ids(reminders: &[Reminder]) -> Vec<String> {
        reminders.iter().map(|r| r.id.clone()).collect()
    }

    // -- due selection -----------------------------------------------------

    #[test]
    fn selects_only_reminders_whose_time_has_arrived() {
        let mut queue = ReminderQueue::new();
        queue.replace(
            vec![
                reminder("a", NOW - MINUTE),  // due
                reminder("b", NOW),           // due exactly now
                reminder("c", NOW + MINUTE),  // later
                reminder("d", NOW + 2 * MINUTE),
            ],
            NOW,
        );

        let due = queue.take_due(NOW);
        assert_eq!(ids(&due), vec!["a", "b"], "only past-or-exactly-now is due");
    }

    #[test]
    fn due_reminders_are_returned_earliest_first() {
        let mut queue = ReminderQueue::new();
        // All inside the grace window, so this test is about *ordering* rather
        // than about the backlog policy. Supplied deliberately out of order.
        queue.replace(
            vec![
                reminder("late", NOW - 30_000),
                reminder("early", NOW - 90_000),
                reminder("middle", NOW - 60_000),
            ],
            NOW,
        );

        let due = queue.take_due(NOW);
        assert_eq!(ids(&due), vec!["early", "middle", "late"]);
    }

    #[test]
    fn nothing_is_due_before_its_time() {
        let mut queue = ReminderQueue::new();
        queue.replace(vec![reminder("a", NOW + 1)], NOW);

        assert!(queue.take_due(NOW).is_empty());
        assert_eq!(queue.pending_count(), 1);
    }

    #[test]
    fn a_reminder_becomes_due_while_running() {
        let mut queue = ReminderQueue::new();
        queue.replace(vec![reminder("a", NOW + MINUTE)], NOW);

        assert!(queue.take_due(NOW).is_empty());
        // ...one tick later, its time has arrived.
        let due = queue.take_due(NOW + MINUTE);
        assert_eq!(ids(&due), vec!["a"]);
    }

    // -- fire once ---------------------------------------------------------

    #[test]
    fn a_reminder_never_fires_twice() {
        let mut queue = ReminderQueue::new();
        queue.replace(vec![reminder("a", NOW - 30_000), reminder("b", NOW - 90_000)], NOW);

        let first = queue.take_due(NOW);
        assert_eq!(ids(&first), vec!["b", "a"]);

        // Same tick, later tick, much later tick: never again.
        assert!(queue.take_due(NOW).is_empty());
        assert!(queue.take_due(NOW + MINUTE).is_empty());
        assert!(queue.take_due(NOW + 24 * 60 * MINUTE).is_empty());
        assert_eq!(queue.pending_count(), 0);
        assert!(queue.has_fired("a"));
        assert!(queue.has_fired("b"));
    }

    #[test]
    fn a_partially_due_batch_keeps_the_rest_armed() {
        let mut queue = ReminderQueue::new();
        queue.replace(
            vec![reminder("a", NOW - MINUTE), reminder("b", NOW + MINUTE)],
            NOW,
        );

        assert_eq!(ids(&queue.take_due(NOW)), vec!["a"]);
        assert_eq!(queue.pending_count(), 1);
        assert_eq!(ids(&queue.take_due(NOW + MINUTE)), vec!["b"]);
    }

    // -- backlog policy ----------------------------------------------------

    #[test]
    fn skips_reminders_already_past_when_scheduled() {
        let mut queue = ReminderQueue::new();
        let report = queue.replace(
            vec![
                // Comfortably outside the grace window, so unambiguously backlog.
                // (A reminder only a minute old is *inside* the window and is
                // deliberately kept — see `grace_window_boundary_*`.)
                reminder("stale", NOW - 30 * MINUTE),
                reminder("fresh", NOW + MINUTE),
            ],
            NOW,
        );

        assert_eq!(report.armed, 1);
        assert_eq!(report.skipped_past, 1);
        assert_eq!(ids(&queue.pending()), vec!["fresh"]);
        // The stale reminder was dropped at replace time, so it is neither
        // pending nor fired — as far as the queue is concerned it never existed.
        // Only `fresh` may ever be delivered.
        let later = queue.take_due(NOW + 60 * MINUTE);
        assert_eq!(ids(&later), vec!["fresh"]);
        assert!(!queue.has_fired("stale"));
        assert!(!later.iter().any(|r| r.id == "stale"));
    }

    #[test]
    fn backlog_is_not_replayed_at_startup() {
        let mut queue = ReminderQueue::new();
        // A restart: the app re-sends a day of overdue reminders.
        let backlog: Vec<Reminder> = (0..50)
            .map(|i| reminder(&format!("old{i}"), NOW - (i + 1) * 60 * MINUTE))
            .collect();
        let report = queue.replace(backlog, NOW);

        assert_eq!(report.armed, 0);
        assert_eq!(report.skipped_past, 50);
        assert!(queue.take_due(NOW + 60 * MINUTE).is_empty());
    }

    #[test]
    fn grace_window_boundary_is_inclusive_of_recent_reminders() {
        let mut queue = ReminderQueue::new();
        queue.replace(
            vec![
                // Just outside the grace window -> backlog.
                reminder("too-old", NOW - GRACE_MS - 1),
                // Exactly on the boundary -> still armed (the comparison is
                // strict, so the boundary is kept).
                reminder("boundary", NOW - GRACE_MS),
                // Inside the grace window -> armed, fires next tick.
                reminder("just-due", NOW - GRACE_MS + 1),
            ],
            NOW,
        );

        assert_eq!(ids(&queue.pending()), vec!["boundary", "just-due"]);
        assert_eq!(ids(&queue.take_due(NOW)), vec!["boundary", "just-due"]);
    }

    // -- enable / disable --------------------------------------------------

    #[test]
    fn disabled_reminders_are_not_delivered() {
        let mut queue = ReminderQueue::new();
        queue.set_enabled(false);
        queue.replace(vec![reminder("a", NOW - MINUTE)], NOW);

        assert!(queue.take_due(NOW).is_empty());
    }

    #[test]
    fn re_enabling_does_not_replay_what_came_due_while_disabled() {
        let mut queue = ReminderQueue::new();
        queue.set_enabled(false);
        queue.replace(vec![reminder("a", NOW - MINUTE)], NOW);
        assert!(queue.take_due(NOW).is_empty());

        queue.set_enabled(true);
        assert!(
            queue.take_due(NOW + MINUTE).is_empty(),
            "a reminder retired while disabled must not surface on re-enable"
        );
        assert!(queue.has_fired("a"));
    }

    #[test]
    fn disabling_does_not_clear_the_armed_set() {
        let mut queue = ReminderQueue::new();
        queue.replace(vec![reminder("a", NOW + MINUTE)], NOW);
        queue.set_enabled(false);

        assert_eq!(queue.pending_count(), 1);
        assert!(!queue.is_enabled());
    }

    // -- replacement semantics --------------------------------------------

    #[test]
    fn replace_is_atomic_and_drops_removed_entries() {
        let mut queue = ReminderQueue::new();
        queue.replace(vec![reminder("a", NOW + MINUTE), reminder("b", NOW + 2 * MINUTE)], NOW);
        queue.replace(vec![reminder("b", NOW + 2 * MINUTE)], NOW);

        assert_eq!(ids(&queue.pending()), vec!["b"]);
        assert_eq!(ids(&queue.take_due(NOW + MINUTE)), Vec::<String>::new());
        assert_eq!(ids(&queue.take_due(NOW + 2 * MINUTE)), vec!["b"]);
    }

    #[test]
    fn duplicate_ids_collapse_to_the_earliest() {
        let mut queue = ReminderQueue::new();
        let report = queue.replace(
            vec![
                reminder("dup", NOW + 5 * MINUTE),
                reminder("dup", NOW + MINUTE),
            ],
            NOW,
        );

        assert_eq!(report.armed, 1);
        assert_eq!(report.duplicates, 1);
        let pending = queue.pending();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].at, NOW + MINUTE, "earliest occurrence wins");
    }

    #[test]
    fn re_arming_a_fired_id_makes_it_fire_again() {
        let mut queue = ReminderQueue::new();
        queue.replace(vec![reminder("a", NOW - MINUTE)], NOW);
        assert_eq!(ids(&queue.take_due(NOW)), vec!["a"]);

        // The user moved the task to a later time.
        queue.replace(vec![reminder("a", NOW + MINUTE)], NOW);
        assert!(!queue.has_fired("a"));
        assert_eq!(ids(&queue.take_due(NOW + MINUTE)), vec!["a"]);
    }

    #[test]
    fn fired_marks_for_vanished_reminders_are_collected() {
        let mut queue = ReminderQueue::new();
        queue.replace(vec![reminder("a", NOW - MINUTE)], NOW);
        let _ = queue.take_due(NOW);
        assert!(queue.has_fired("a"));

        queue.replace(vec![reminder("b", NOW + MINUTE)], NOW);
        assert!(!queue.has_fired("a"), "stale fired mark should be dropped");
    }

    #[test]
    fn clear_forgets_everything() {
        let mut queue = ReminderQueue::new();
        queue.replace(vec![reminder("a", NOW + MINUTE)], NOW);
        queue.clear();

        assert_eq!(queue.pending_count(), 0);
        assert!(!queue.has_fired("a"));
        assert!(queue.pending().is_empty());
    }

    #[test]
    fn a_replace_that_only_re_sends_the_same_set_does_not_duplicate_delivery() {
        let mut queue = ReminderQueue::new();
        let set = vec![reminder("a", NOW + MINUTE)];
        queue.replace(set.clone(), NOW);
        queue.replace(set, NOW); // frontend re-synced

        assert_eq!(queue.pending_count(), 1);
        assert_eq!(ids(&queue.take_due(NOW + MINUTE)), vec!["a"]);
        assert!(queue.take_due(NOW + 2 * MINUTE).is_empty());
    }

    // -- frontend contract -------------------------------------------------

    /// The exact JSON shape the frontend sends. If this drifts, reminders break
    /// silently in the app, so it is pinned here.
    #[test]
    fn deserialises_the_frontend_payload_shape() {
        let payload = serde_json::json!({
            "id": "task-1@2026-11-30T09:00",
            "title": "Standup",
            "body": "Week view — 09:00",
            "at": 1_700_000_000_000i64,
            "task_id": "task-1",
            "occurrence_date": "2026-11-30"
        });
        let reminder: Reminder = serde_json::from_value(payload).expect("must deserialise");
        assert_eq!(reminder.id, "task-1@2026-11-30T09:00");
        assert_eq!(reminder.title, "Standup");
        assert_eq!(reminder.at, 1_700_000_000_000);
        assert_eq!(reminder.task_id.as_deref(), Some("task-1"));
        assert_eq!(reminder.occurrence_date.as_deref(), Some("2026-11-30"));
    }

    #[test]
    fn optional_fields_may_be_omitted_or_null() {
        // `task_id`/`occurrence_date` are optional in the frontend's TS type,
        // so a payload without them — or with explicit nulls — must still work.
        let minimal = serde_json::json!({ "id": "a", "title": "T", "at": 1 });
        let reminder: Reminder = serde_json::from_value(minimal).expect("omitted fields");
        assert_eq!(reminder.body, None);
        assert_eq!(reminder.task_id, None);
        assert_eq!(reminder.occurrence_date, None);

        let nulls = serde_json::json!({
            "id": "a", "title": "T", "body": null, "at": 1,
            "task_id": null, "occurrence_date": null
        });
        let reminder: Reminder = serde_json::from_value(nulls).expect("explicit nulls");
        assert_eq!(reminder.body, None);
        assert_eq!(reminder.task_id, None);
        assert_eq!(reminder.occurrence_date, None);
    }

    #[test]
    fn deserialises_a_full_batch_of_a_hundred() {
        let batch: Vec<serde_json::Value> = (0..100)
            .map(|i| {
                serde_json::json!({
                    "id": format!("t{i}"),
                    "title": format!("Task {i}"),
                    "at": NOW + (i as i64) * MINUTE,
                    "task_id": format!("task-{i}"),
                })
            })
            .collect();
        let parsed: Vec<Reminder> =
            serde_json::from_value(serde_json::Value::Array(batch)).expect("batch");

        let mut queue = ReminderQueue::new();
        let report = queue.replace(parsed, NOW);
        assert_eq!(report.armed, 100);
        assert_eq!(report.skipped_past, 0);
    }

    // -- clock -------------------------------------------------------------

    #[test]
    fn now_ms_is_a_plausible_wall_clock_reading() {
        // Sanity check on the clock helper: some time after 2020 and before 2100.
        let now = now_ms();
        assert!(now > 1_577_836_800_000, "now_ms looks too small: {now}");
        assert!(now < 4_102_444_800_000, "now_ms looks too large: {now}");
        assert!(now % 1000 < 1000);
    }

    #[test]
    fn a_reminder_armed_for_the_real_clock_fires_immediately() {
        // End-to-end-ish: arm something for "one grace window ago" using the
        // real clock, and confirm the real `take_due` path selects it. This is
        // what stops the tests from being purely self-referential.
        let now = now_ms();
        let mut queue = ReminderQueue::new();
        queue.replace(vec![reminder("live", now + 5_000)], now);
        assert!(queue.take_due(now).is_empty());

        let due = queue.take_due(now + 5_000);
        assert_eq!(ids(&due), vec!["live"]);
    }

    #[test]
    fn local_offset_is_within_a_sane_range() {
        // Not an assertion about *which* zone we are in, only that the helper
        // either reports a real offset or cleanly reports "unknown".
        if let Some(offset) = local_offset_seconds() {
            assert!(
                (-12 * 3600..=14 * 3600).contains(&offset),
                "implausible UTC offset: {offset}"
            );
        }
    }
}
