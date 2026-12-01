//! MineCal desktop shell.
//!
//! Wraps the same React frontend used by the web and phone builds, adding what a
//! browser cannot provide: a real window, a tray icon that keeps the app resident,
//! and native notifications for timed tasks.
//!
//! The shell deliberately holds **no task data**. It receives a derived reminder
//! set from the frontend and fires notifications; everything else — storage, sync,
//! conflict resolution — happens in the frontend, which is byte-identical on every
//! platform. That keeps behaviour consistent between the desktop app and the
//! phone PWA, and keeps the Rust side small enough to review in one sitting.

pub mod commands;
pub mod scheduler;
pub mod shell;

use tauri::{Manager, WindowEvent};

use scheduler::SchedulerState;
use shell::QuitState;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let quitting = QuitState::default();

            // Shared with the window event handler below, so a tray "Quit" is not
            // mistaken for a window close.
            app.manage(quitting.clone());
            app.manage(SchedulerState::new());

            shell::install_tray(&handle, quitting)?;

            // The ticker owns its own clone of the state, which is why
            // `SchedulerState` is cheap to clone (two `Arc`s).
            let scheduler_state = app.state::<SchedulerState>().inner().clone();
            scheduler::spawn(handle.clone(), scheduler_state);

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let quitting = window.state::<QuitState>();
                if shell::should_hide_instead_of_close(window, &quitting) {
                    // Keep the process alive so reminders still fire. Without the
                    // `quitting` flag check this would also swallow a real exit.
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::schedule_reminders,
            commands::cancel_all_reminders,
            commands::set_reminders_enabled,
            commands::get_pending_reminders,
            commands::get_notification_status,
            commands::hide_window,
            commands::show_window,
            commands::quit_app,
        ])
        .run(tauri::generate_context!())
        .expect("error while running MineCal");
}
