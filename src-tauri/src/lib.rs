pub mod bridge;
pub mod cell;
pub mod commands;
pub mod config;
pub mod engine;
pub mod install;
pub mod masking;
pub mod mcp;
pub mod sql_guard;

use engine::Engine;
use std::sync::Arc;

pub fn run() {
    let engine = Arc::new(Engine::new());
    tauri::Builder::default()
        .manage(Arc::clone(&engine))
        .setup(move |app| {
            let handle = app.handle().clone();
            let engine = Arc::clone(&engine);
            tauri::async_runtime::spawn(async move {
                if let Err(error) = bridge::start(engine, handle).await {
                    eprintln!("MCP bridge failed to start: {error}");
                }
            });
            Ok(())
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
            commands::mcp_info,
        ])
        .run(tauri::generate_context!())
        .expect("Cannot start the application");
}
