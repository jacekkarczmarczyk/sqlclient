#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Pobrana nowa wersja: podmienia zainstalowaną kopię i ją uruchamia (update.rs).
    if std::env::args().any(|argument| argument == "--update") {
        sql_client_lib::update::apply();
        return;
    }
    // Odinstalowanie z „Aplikacje i funkcje” (install.rs).
    if std::env::args().any(|argument| argument == "--uninstall") {
        sql_client_lib::install::uninstall();
        return;
    }
    if std::env::args().any(|argument| argument == "--mcp") {
        sql_client_lib::mcp::run();
        return;
    }
    sql_client_lib::run();
}
