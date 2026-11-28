# src-tauri - pakiet Tauri

## Overview

Pakiet Rust aplikacji desktopowej (Tauri 2): manifest, konfiguracja okna i bezpieczeństwa, uprawnienia okna, ikony
oraz skrypt budowania. Kod backendu jest w [./src/EGM.md](./src/EGM.md).

## Interface

- Pakiet `sql-client` 0.1.0: biblioteka `sql_client_lib` (`staticlib`, `cdylib`, `rlib`) i program `sql-client`
  (`src/main.rs`) [Cargo.toml:package, lib, bin].
- `build.rs` - wywołuje `tauri_build::build()` [build.rs:main].
- Aplikacja „SQL Client”: okno 1600×960 (minimum 900×600), maksymalizowane przy starcie; frontend z `../dist`,
  w trybie deweloperskim z `http://localhost:1420` (`pnpm dev`), przed buildem `pnpm build` [tauri.conf.json].
- Uprawnienia okna `main`: tylko `core:default` [capabilities/default.json].
- [./src/EGM.md](./src/EGM.md) - backend: zapytania, maskowanie, konfiguracja, most i serwer MCP, instalacja.

## Invariants

- Bez bundla instalatora (`bundle.active: false`) - wynikiem jest jeden plik `sql-client.exe`
  [tauri.conf.json:bundle].
- CSP: `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:` [tauri.conf.json:security.csp].
- Połączenia z bazą przez TLS `rustls` (`mysql_async` bez domyślnych funkcji), hasła przez `keyring`
  z `windows-native` [Cargo.toml:dependencies].
- Profil release: `opt-level = "s"`, `lto = false`, `codegen-units = 16`, `incremental = true`, `strip = true` -
  szybka przebudowa kosztem większego pliku [Cargo.toml:profile.release].
- Profil dev (tauri dev, cargo test): zależności bez informacji do debugowania (`debug = false`), nasz pakiet
  z pełnymi - mniejszy `target/` i szybsze linkowanie [Cargo.toml:profile.dev.package."*"].

## Side Effects

- Build zapisuje do `target/` (ignorowane w git); Tauri generuje schematy w `gen/` (ignorowane)
  [.gitignore; capabilities/default.json:$schema].

## Verification

- Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib`; build: `pnpm tauri build --no-bundle`
