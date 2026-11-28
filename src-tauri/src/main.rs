#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().any(|argument| argument == "--mcp") {
        sql_client_lib::mcp::run();
        return;
    }
    sql_client_lib::run();
}
