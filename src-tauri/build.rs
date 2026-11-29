fn main() {
    // Ikony trafiają do programu przy kompilacji (zasób .exe i ikona okna) - bez tego sama podmiana plików ikon
    // nie przebudowywała programu.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
