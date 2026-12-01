//! Window and tray behaviour.
//!
//! The important decision here is that **closing the window hides it to the tray
//! instead of quitting**. Reminders are only useful if the app is still running,
//! so the close button must not exit the process. Tray → Quit is the way out.
//!
//! The subtlety is that the same `CloseRequested` event fires for a genuine quit.
//! Without the `quitting` flag below, choosing Quit from the tray would be
//! swallowed by the same handler that hides the window, and the app would become
//! impossible to exit.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Runtime, Window,
};

/// Shared flag set just before a real exit, so the close handler stands aside.
#[derive(Clone, Default)]
pub struct QuitState(Arc<AtomicBool>);

impl QuitState {
    pub fn is_quitting(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }

    pub fn begin_quit(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// Show and focus the main window.
pub fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Hide the main window, leaving the process (and the scheduler) running.
pub fn hide_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

/// Toggle the main window's visibility.
pub fn toggle_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        match window.is_visible() {
            Ok(true) => hide_main(app),
            _ => show_main(app),
        }
    }
}

/// Install the tray icon and its menu.
pub fn install_tray<R: Runtime>(app: &AppHandle<R>, quitting: QuitState) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show MineCal", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "Hide", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &quit])?;

    let handle = app.clone();
    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        // The menu should only appear on right-click; left-click toggles the
        // window, which is the convention on both macOS and Linux.
        .show_menu_on_left_click(false)
        .tooltip("MineCal")
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => show_main(app),
            "hide" => hide_main(app),
            "quit" => {
                // Set the flag first, or the window's close handler would
                // intercept the exit and hide the window instead.
                quitting.begin_quit();
                handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main(tray.app_handle());
            }
        });

    // Reuse the app icon so there is one piece of artwork to maintain.
    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

/// Intercept a window close request, hiding instead of quitting.
///
/// Returns `true` when the event was consumed, which the caller uses to decide
/// whether to call `api.prevent_close()`.
pub fn should_hide_instead_of_close<R: Runtime>(window: &Window<R>, quitting: &QuitState) -> bool {
    if quitting.is_quitting() {
        return false;
    }
    // Only the main window hides; any auxiliary window may close normally.
    window.label() == "main"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quit_state_starts_clear_and_latches() {
        let state = QuitState::default();
        assert!(!state.is_quitting());
        state.begin_quit();
        assert!(state.is_quitting());
        // Latched: once quitting, it must never go back.
        state.begin_quit();
        assert!(state.is_quitting());
    }

    #[test]
    fn quit_state_is_shared_between_clones() {
        // The tray menu event and the window event handler receive separate
        // clones; they must observe the same flag or Quit would be swallowed.
        let state = QuitState::default();
        let clone = state.clone();
        clone.begin_quit();
        assert!(state.is_quitting());
    }
}
