# SQL Client Blueprint

## System Overview

Desktopowy klient SQL dla Windows (Tauri 2): interfejs w TypeScript z edytorem CodeMirror i backend w Ruście.
Program łączy się z MySQL/MariaDB, wykonuje zaznaczenie albo zapytanie pod kursorem (kilka zapytań po kolei, każde
z własnym wynikiem), pokazuje wyniki w tabeli albo - dla skalarów - pod zapytaniem, wymusza tryb tylko do odczytu na
wybranych połączeniach i maskuje dane wrażliwe przy kopiowaniu oraz w odpowiedziach dla asystenta AI. Ten sam plik
`.exe` uruchomiony z `--mcp` jest serwerem MCP, który przekazuje wywołania do działającej aplikacji przez lokalny
most TCP; zapytania asystenta są widoczne w historii aplikacji.

```
Claude (klient MCP) --stdio--> sql-client.exe --mcp --TCP 127.0.0.1 + token--> aplikacja (Engine) --> MySQL/MariaDB
                                                                                 ^
                                              interfejs (src) --komendy Tauri----+
```

## Local Interface & Invariants

- Skrypty: `dev` (Vite), `build` (`tsc --noEmit` i `vite build`), `test` (`vitest run`), `tauri` [package.json:scripts].
- Serwer deweloperski na porcie 1420 (`strictPort`), build do `dist` (`es2022`) [vite.config.ts].
- Wejście interfejsu: `index.html` → `/src/main.ts` w `#app` [index.html].
- Wersje narzędzi przypięte dokładnie: `vite` 8.3.8, `vitest` 5.1.0, `sql-formatter` 15.9.1 [package.json].
- TypeScript w trybie `strict` z `noUnusedLocals` i `noUnusedParameters` [tsconfig.json].

## Subdirectories & System Boundaries

- src: [./src/EGM.md](./src/EGM.md) - interfejs okna: zakładki edytora, wyniki, okna połączeń, reguł maskowania,
  kopiowania, historii, MCP i instalacji; wyłącznie wywołania komend Tauri.
- src-tauri: [./src-tauri/EGM.md](./src-tauri/EGM.md) - pakiet Tauri (manifest, okno, CSP, uprawnienia); backend
  w [./src-tauri/src/EGM.md](./src-tauri/src/EGM.md).
- test-db: [./test-db/EGM.md](./test-db/EGM.md) - baza MariaDB w Dockerze z fikcyjnymi danymi do testów.

## Global Invariants

- Hasła połączeń są tylko w Menedżerze poświadczeń Windows - nigdy w plikach JSON, w odpowiedziach dla interfejsu ani
  dla MCP [src-tauri/src/config.rs].
- Połączenie tylko do odczytu jest chronione podwójnie: sprawdzenie zapytania przed wysłaniem (`check_read_only`)
  i sesja `READ ONLY` w bazie; dotyczy zapytań z interfejsu i z MCP [src-tauri/src/engine.rs].
- Reguły i tryb maskowania zmienia tylko użytkownik w aplikacji (`save_settings`); maskowane jest tylko to, co
  wskazują reguły - w kodzie nie ma maskowania bez reguły, a reguły domyślne trafiają do nowej instalacji i okna
  „Add default rules”, gdzie użytkownik je wybiera; MCP nie ma do nich dostępu,
  a jego wyniki są zawsze maskowane w trybie ścisłym (z wyjątkiem planu `explain`) [src-tauri/src/bridge.rs,
  masking.rs].
- Dostęp MCP włącza i wyłącza się osobno dla każdego połączenia (`mcp_enabled`) [src-tauri/src/config.rs]; sprawdza
  go jedna bramka w aplikacji przed każdym narzędziem MCP, nie proces `--mcp` [src-tauri/src/bridge.rs:check_access].
- Kopiowanie bez maskowania jest dostępne tylko w interfejsie (zwykłe „Copy” i „copy” przy wyniku skalarnym)
  [src/main.ts; src/editor.ts].

## Global Side Effects

- `%APPDATA%\sql-client`: `connections.json`, `settings.json`, `history.jsonl`, `bridge.json`.
- Menedżer poświadczeń Windows (serwis `sql-client`).
- Połączenia z bazami MySQL/MariaDB skonfigurowanymi przez użytkownika.
- Lokalny port TCP mostu MCP na `127.0.0.1`.
- Instalacja: `%LOCALAPPDATA%\Programs\sql-client` i skrót w menu Start.
- `localStorage` okna: zakładki i liczba wierszy na stronę.

## System Verification

- Run: `pnpm test`, `pnpm build` i `cargo test --manifest-path src-tauri/Cargo.toml --lib`
