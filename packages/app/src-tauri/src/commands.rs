//! Tauri commands the frontend calls.
//!
//! These are the only surface the web client uses to talk to the shell, and they
//! mirror `packages/app/src/data/notifications.ts` exactly.
//!
//! All policy lives in `scheduler::ReminderQueue`; these handlers are thin
//! adapters that validate the shape of what arrived and delegate.

use serde::Deserialize;
use tauri::{AppHandle, Manager, State};

use crate::scheduler::{now_ms, local_offset_seconds, Reminder, SchedulerState, GRACE_MS, TICK};
use crate::shell::{hide_main, show_main, QuitState};

/// Payload for `schedule_reminders`.
///
/// A named struct rather than a bare `Vec` so the argument arrives as
/// `{ reminders: [...] }`, which is what the frontend sends. Using a bare `Vec`
/// would make Tauri expect a positional argument and the call would fail.
#[derive(Debug, Deserialize)]
pub struct SchedulePayload {
    pub reminders: Vec<Reminder>,
}

/// What the shell reports back after a scheduling call. Richer than a count so a
/// settings screen can explain *why* nothing is armed.
#[derive(Debug, serde::Serialize)]
pub struct ScheduleOutcome {
    pub armed: usize,
    pub skipped_past: usize,
    pub duplicates: usize,
    pub enabled: bool,
}

/// Replace the entire pending reminder set.
///
/// Called whenever the frontend's task data changes. Replacing wholesale makes
/// this idempotent, so there is no incremental bookkeeping to get wrong.
#[tauri::command]
pub fn schedule_reminders(
    state: State<'_, SchedulerState>,
    reminders: Vec<Reminder>,
) -> Result<ScheduleOutcome, String> {
    let now = now_ms();
    Ok(state.with_queue(|queue| {
        let report = queue.replace(reminders, now);
        ScheduleOutcome {
            armed: report.armed,
            skipped_past: report.skipped_past,
            duplicates: report.duplicates,
            enabled: queue.is_enabled(),
        }
    }))
}

/// Remove every pending reminder.
#[tauri::command]
pub fn cancel_all_reminders(state: State<'_, SchedulerState>) -> Result<(), String> {
    state.with_queue(|queue| queue.clear());
    Ok(())
}

/// Turn reminders on or off, keeping the armed set intact.
#[tauri::command]
pub fn set_reminders_enabled(
    state: State<'_, SchedulerState>,
    enabled: bool,
) -> Result<(), String> {
    state.with_queue(|queue| queue.set_enabled(enabled));
    Ok(())
}

/// The pending reminders, for diagnostics and for a settings screen.
#[tauri::command]
pub fn get_pending_reminders(state: State<'_, SchedulerState>) -> Result<Vec<Reminder>, String> {
    Ok(state.with_queue(|queue| queue.pending()))
}

/// A snapshot of the scheduler's health, for the settings screen.
#[derive(Debug, serde::Serialize)]
pub struct NotificationStatus {
    pub enabled: bool,
    pub pending: usize,
    /// The last delivery failure, if any. `None` means healthy.
    pub last_error: Option<String>,
    /// How often the scheduler wakes, in seconds.
    pub tick_seconds: u64,
    /// The backlog grace window, in seconds.
    pub grace_seconds: i64,
    /// The machine's UTC offset in seconds, when the platform can report it.
    pub local_offset_seconds: Option<i32>,
}

/// Report whether notifications are working, and why not if they are not.
#[tauri::command]
pub fn get_notification_status(state: State<'_, SchedulerState>) -> Result<NotificationStatus, String> {
    Ok(state.with_queue(|queue| NotificationStatus {
        enabled: queue.is_enabled(),
        pending: queue.pending_count(),
        last_error: state.last_error(),
        tick_seconds: TICK.as_secs(),
        grace_seconds: GRACE_MS / 1000,
        local_offset_seconds: local_offset_seconds(),
    }))
}

/// Hide the main window to the tray.
#[tauri::command]
pub fn hide_window(app: AppHandle) -> Result<(), String> {
    hide_main(&app);
    Ok(())
}

/// Show and focus the main window.
#[tauri::command]
pub fn show_window(app: AppHandle) -> Result<(), String> {
    show_main(&app);
    Ok(())
}

/// Quit the application.
///
/// Sets the quit flag first: otherwise the window's close handler would treat the
/// exit as a user closing the window and hide it instead, making the app
/// impossible to quit.
#[tauri::command]
pub fn quit_app(app: AppHandle) -> Result<(), String> {
    let quitting = app.state::<QuitState>();
    quitting.begin_quit();
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schedule_payload_deserialises_the_frontend_payload() {
        // The exact shape `notifications.ts` sends.
        let payload = r#"{"reminders":[
            {"id":"a:2026-12-01","title":"Standup","body":"notes","at":1796036400000,
             "task_id":"a","occurrence_date":"2026-12-01"},
            {"id":"b","title":"No optionals","at":1796037000000,"task_id":"b"}
        ]}"#;

        let parsed: SchedulePayload =
            serde_json::from_str(payload).expect("the frontend payload must deserialise");

        assert_eq!(parsed.reminders.len(), 2);
        assert_eq!(parsed.reminders[0].id, "a:2026-12-01");
        assert_eq!(parsed.reminders[0].body.as_deref(), Some("notes"));
        assert!(parsed.reminders[1].body.is_none());
        assert!(parsed.reminders[1].occurrence_date.is_none());
    }

    #[test]
    fn schedule_outcome_serialises_with_the_field_names_the_frontend_expects() {
        let outcome = ScheduleOutcome {
            armed: 3,
            skipped_past: 1,
            duplicates: 0,
            enabled: true,
        };
        let json = serde_json::to_string(&outcome).expect("must serialise");
        assert!(json.contains("\"armed\":3"));
        assert!(json.contains("\"skipped_past\":1"));
        assert!(json.contains("\"enabled\":true"));
    }
}
