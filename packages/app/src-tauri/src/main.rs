// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! The desktop entry point.
//!
//! Kept to a single call: all behaviour lives in the library target so it can be
//! unit tested without spawning a webview. This is the conventional Tauri layout.

fn main() {
    minecal_desktop_lib::run();
}
