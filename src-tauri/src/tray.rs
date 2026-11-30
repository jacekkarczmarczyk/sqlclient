//! Ikona w zasobniku systemowym: zamknięcie głównego okna tylko je chowa (program i most MCP działają dalej), lewy
//! klik w ikonę chowa widoczne okno albo przywraca schowane, prawy - menu: Show, Connections… (osobne okno z samą konfiguracją połączeń),
//! przełącznik „MCP enabled” i Quit (pytanie w oknie programu, potem `quit_app`).
//!
//! Globalny wyłącznik MCP (`McpState`) przetrwa restart (`config::save_mcp_enabled`); przy wyłączonym most odrzuca
//! każde narzędzie [bridge.rs:handle_tool].

use crate::bridge::bring_to_front;
use crate::config;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, Wry};

pub struct McpState {
    enabled: AtomicBool,
    tray_item: Mutex<Option<CheckMenuItem<Wry>>>,
}

impl McpState {
    pub fn load() -> Self {
        Self { enabled: AtomicBool::new(config::load_mcp_enabled()), tray_item: Mutex::new(None) }
    }

    pub fn enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }
}

/// Włącza albo wyłącza MCP: zapis na dysk, znaczek w menu traya i zdarzenie `mcp-enabled-changed` dla okien.
pub fn set_mcp_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    config::save_mcp_enabled(enabled)?;
    let state = app.state::<McpState>();
    state.enabled.store(enabled, Ordering::SeqCst);
    if let Some(item) = state.tray_item.lock().map_err(|error| error.to_string())?.as_ref() {
        let _ = item.set_checked(enabled);
    }
    let _ = app.emit("mcp-enabled-changed", enabled);
    Ok(())
}

/// Okno z samą konfiguracją połączeń; drugie kliknięcie pokazuje już otwarte.
fn open_connections_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("connections") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return;
    }
    if let Err(error) = WebviewWindowBuilder::new(app, "connections", WebviewUrl::App("connections.html".into()))
        .title(format!("Connections - {}", crate::APP_TITLE))
        .inner_size(1100.0, 680.0)
        .min_inner_size(800.0, 500.0)
        .build()
    {
        eprintln!("Cannot open the connections window: {error}");
    }
}

/// Lewy klik w ikonę: okno widoczne (nie zminimalizowane) - chowa je, inaczej przywraca. Bez sprawdzania fokusu -
/// klik w tray zabiera go oknu, zanim przyjdzie zdarzenie.
fn toggle_main(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
        let _ = window.hide();
    } else {
        bring_to_front(app);
    }
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show", true, None::<&str>)?;
    let connections = MenuItem::with_id(app, "connections", "Connections…", true, None::<&str>)?;
    let enabled = app.state::<McpState>().enabled();
    let mcp = CheckMenuItem::with_id(app, "mcp", "MCP enabled", true, enabled, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let check_updates = MenuItem::with_id(app, "check-updates", "Check for updates", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &connections, &mcp, &separator, &check_updates, &quit])?;
    *app.state::<McpState>().tray_item.lock().expect("MCP state lock") = Some(mcp);

    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip(crate::APP_TITLE)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => bring_to_front(app),
            "connections" => open_connections_window(app),
            // Windows sam przełącza znaczek; stan bierzemy z zapisanej wartości, nie z menu.
            "mcp" => {
                let enabled = !app.state::<McpState>().enabled();
                if let Err(error) = set_mcp_enabled(app, enabled) {
                    eprintln!("Cannot change MCP: {error}");
                    if let Some(item) = app.state::<McpState>().tray_item.lock().ok().as_deref().and_then(Option::as_ref) {
                        let _ = item.set_checked(!enabled);
                    }
                }
            }
            // Sprawdzenie i wynik (pasek albo „najnowsza wersja”) w oknie programu.
            "check-updates" => {
                bring_to_front(app);
                let _ = app.emit_to("main", "check-updates", ());
            }
            "quit" => {
                bring_to_front(app);
                let _ = app.emit_to("main", "confirm-quit", ());
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                toggle_main(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}
