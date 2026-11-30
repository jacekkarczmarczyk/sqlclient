pub mod bridge;
pub mod cell;
pub mod commands;
pub mod config;
pub mod engine;
pub mod files;
pub mod install;
pub mod masking;
pub mod mcp;
pub mod sql_guard;
pub mod tray;
pub mod update;

use engine::Engine;
use std::sync::{Arc, Mutex};
use tauri::{Manager, WindowEvent};

/// Nazwa w tytułach okien i podpowiedzi ikony w trayu; build debug - z „(dev)”, żeby nie mylić z zainstalowaną wersją.
pub const APP_TITLE: &str = if cfg!(debug_assertions) { "SQL Client (dev)" } else { "SQL Client" };

/// Pliki `.sql` z argumentów startu, czekające, aż strona je odbierze (`take_open_files`).
pub struct PendingFiles(pub Mutex<Vec<files::OpenedFile>>);

pub fn run() {
    let engine = Arc::new(Engine::new());
    let builder = tauri::Builder::default();
    // Jedna instancja: ponowne uruchomienie pokazuje działające okno, a podane w nim pliki .sql otwiera w zakładkach.
    // Tylko w buildzie produkcyjnym - blokada idzie po identyfikatorze aplikacji, więc `tauri dev` nie mógłby
    // wystartować obok zainstalowanej wersji.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
        // Pierwszy argument - program.
        let opened = files::from_arguments(args.into_iter().skip(1), std::path::Path::new(&cwd));
        if !opened.is_empty() {
            let _ = tauri::Emitter::emit_to(app, "main", "open-files", opened);
        }
        bridge::bring_to_front(app);
    }));
    builder
        .manage(Arc::clone(&engine))
        .manage(tray::McpState::load())
        .manage(PendingFiles(Mutex::new(files::from_arguments(
            std::env::args().skip(1),
            &std::env::current_dir().unwrap_or_default(),
        ))))
        .setup(move |app| {
            if cfg!(debug_assertions) {
                if let Some(window) = app.get_webview_window("main") {
                    window.set_title(APP_TITLE)?;
                }
            }
            tray::create(app)?;
            let handle = app.handle().clone();
            let engine = Arc::clone(&engine);
            tauri::async_runtime::spawn(async move {
                if let Err(error) = bridge::start(engine, handle).await {
                    eprintln!("MCP bridge failed to start: {error}");
                }
            });
            Ok(())
        })
        // Zamknięcie głównego okna chowa je do traya; program kończy Quit z menu traya.
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_connections,
            commands::save_connection,
            commands::delete_connection,
            commands::test_connection,
            commands::import_option_file,
            commands::start_query,
            commands::query_status,
            commands::cancel_query,
            commands::get_page,
            commands::open_table,
            commands::count_table_rows,
            commands::release_result,
            commands::column_states,
            commands::rule_mask_states,
            commands::copy_text,
            commands::get_settings,
            commands::default_mask_rules,
            commands::save_settings,
            commands::get_mcp_enabled,
            commands::set_mcp_enabled,
            commands::quit_app,
            commands::history,
            commands::clear_history,
            commands::schema_completion,
            commands::describe_schema,
            commands::schema_columns,
            commands::show_create_table,
            commands::generation_expression,
            commands::install_status,
            commands::install_app,
            commands::uninstall_app,
            commands::take_open_files,
            commands::error_beep,
            commands::mcp_info,
            commands::update_check,
            commands::update_dismiss,
            commands::app_version,
            commands::update_get_auto_check,
            commands::update_set_auto_check,
            commands::update_install,
            commands::update_notes,
        ])
        .run(tauri::generate_context!())
        .expect("Cannot start the application");
}
