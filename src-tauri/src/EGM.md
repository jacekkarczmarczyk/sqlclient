# src-tauri/src - backend (Rust)

## Overview

Backend aplikacji Tauri 2: połączenia z MySQL/MariaDB (`mysql_async`), wykonywanie zapytań w tle z postępem
i anulowaniem, przechowywanie wyników ze stronicowaniem i sortowaniem, blokada zapisu na połączeniach tylko do
odczytu, maskowanie danych wrażliwych (kopiowanie i MCP), konfiguracja z hasłami w Menedżerze poświadczeń Windows,
historia, instalacja jednego pliku `.exe` oraz serwer MCP (ten sam program z `--mcp`) połączony z aplikacją lokalnym
mostem TCP.

## Interface

- `main` - z argumentem `--mcp` uruchamia `mcp::run()` (serwer MCP na stdio), w przeciwnym razie okno aplikacji
  `run()` [main.rs:main].
- `run` - stan `Arc<Engine>` i `tray::McpState`, ikona w trayu (`tray::create`), start mostu `bridge::start` i 32
  komendy Tauri: `list_connections`, `save_connection`, `delete_connection`, `test_connection`, `import_option_file`,
  `start_query`, `query_status`, `cancel_query`, `get_page`, `open_table`, `count_table_rows`, `release_result`,
  `column_states`, `rule_mask_states`, `copy_text`, `get_settings`, `default_mask_rules`, `save_settings`,
  `get_mcp_enabled`, `set_mcp_enabled`, `quit_app`, `history`, `clear_history`, `schema_completion`,
  `describe_schema`, `schema_columns`, `show_create_table`, `generation_expression`, `install_status`, `install_app`,
  `uninstall_app`, `mcp_info` [lib.rs:run; commands.rs]. Zamknięcie głównego okna (`CloseRequested`) chowa je
  (`prevent_close` + `hide`) - program kończy Quit z traya; jedna instancja (`tauri-plugin-single-instance`, drugie
  uruchomienie woła `bridge::bring_to_front`) tylko w buildzie produkcyjnym, bo blokada idzie po identyfikatorze
  aplikacji; `APP_TITLE` - „SQL Client (dev)” w debug (tytuł głównego okna ustawiany w `setup`, okno połączeń,
  podpowiedź traya) [lib.rs].
- Tray: `McpState` (`load`, `enabled`) - globalny wyłącznik MCP; `set_mcp_enabled` (zapis `mcp.json`, znaczek w menu,
  zdarzenie `mcp-enabled-changed`); `create` - menu Show, Connections… (okno `connections` z `connections.html`,
  tworzone raz, potem tylko pokazywane), MCP enabled (znaczek), Quit (`bring_to_front` + `confirm-quit` do okna
  `main` - pytanie i `quit_app` po stronie interfejsu); lewy klik w ikonę chowa widoczne, niezminimalizowane okno,
  inaczej `bring_to_front` (bez sprawdzania fokusu - klik w tray zabiera go oknu) [tray.rs:toggle_main].
- `test_connection(connection, password)` - test z wartości formularza (także niezapisanego połączenia): jednorazowe
  `Conn` poza pulą, z tym samym przygotowaniem sesji, potem `disconnect`; puste hasło - zapisane hasło połączenia z id,
  bez id - puste [commands.rs:test_connection; engine.rs:test_connection].
- `describe_schema` (komenda dla panelu schematu i narzędzie MCP, ta sama logika): bez tabeli - tabele bazy z
  szacowaną liczbą wierszy i `sizeBytes` (`DATA_LENGTH + INDEX_LENGTH`, dla widoku null); z tabelą - kolumny,
  indeksy, klucze obce (`foreignKeys`) i klucze obce innych tabel tej bazy wskazujące na nią (`referencedBy`), oba
  z `onUpdate` / `onDelete` z `REFERENTIAL_CONSTRAINTS` (złączenie z `KEY_COLUMN_USAGE` po schemacie, tabeli i nazwie
  ograniczenia); wszystko z `information_schema` [engine.rs:describe_schema].
- `rule_mask_states` - stan maskowania kolumn tabel (`SchemaColumnRef`) z samych reguł użytkownika, bez wartości
  (`MaskPlan` bez wierszy, więc bez stanu `candidate`), i wszystkie pasujące reguły - `SchemaColumnMask` (dla panelu
  schematu) [commands.rs:rule_mask_states].
- `Engine` - `connection`, `start_query`, `status`, `cancel`, `page`, `rows_for`, `release`, `is_table_result`,
  `open_table`, `table_page`, `count_table_rows`, `masked_rows_for_mcp`,
  `column_states`, `schema_completion`, `describe_schema`, `schema_columns` (kolumny całej bazy z typem, NULL,
  kluczem i `extra` jednym zapytaniem), `show_create_table` (druga kolumna `SHOW CREATE TABLE`, dla widoku CREATE
  VIEW), `generation_expression` (`GENERATION_EXPRESSION`, błąd dla kolumny niegenerowanej), `test_connection`,
  `reset_pool`, `history`, `clear_history`, `query_owner`;
  typy `QueryOutcome`, `QueryStatus`, `Page`, `SortKey`, `ColumnInfo` (nazwa w wyniku, oryginalna tabela
  i kolumna, typ), `HistoryEntry`, `Source`, `TableOpened` [engine.rs].
- `format_rows` - tekst do schowka w formacie Markdown, CSV albo TSV, z regułami maskowania albo jawnie
  [engine.rs:format_rows].
- `Cell` - wartość komórki (`Null`, `Int`, `UInt`, `Float`, `Decimal`, `Text`, `Date`, `Bytes`) z `as_text`,
  `compare` i własną serializacją [cell.rs].
- `check_read_only`, `first_word` [sql_guard.rs].
- `MaskMode` (`Prefix3`, `Placeholder`, `Hash`), `MaskRule`, `RuleAction`, `MaskPlan`
  (`is_masked`, `cell_text`, `column_state`, `matching_rules` - wszystkie pasujące reguły w kolejności sprawdzania,
  z działaniem), `ColumnRef`, `ColumnMaskState`, `glob_matches`, `default_rules`, `is_number_or_date_type`,
  `sensitive_value_kind`, `mask_value`, `is_safe_for_mcp` [masking.rs].
- `Connection`, `ConnectionSummary`, `Settings`, `app_dir`, `load/save_connections`, `load/save_settings`,
  `load/save_mcp_enabled` (osobny `mcp.json`, domyślnie włączone - osobno od `settings.json`, bo interfejs zapisuje
  ustawienia w całości i nadpisałby zmianę z traya), `set/get/has/delete_password`, `OptionGroup`,
  `parse_option_file`, `connections_from_option_file` [config.rs].
- Most: `start`, `handle_tool`, `check_access`, `BridgeInfo`, `bridge_file`, `bring_to_front` (`pub(crate)` - też dla
  traya i drugiego uruchomienia); protokół - jedna linia JSON `{token, tool, arguments}` na żądanie i
  `{ok, result | error}` na odpowiedź [bridge.rs].
- MCP (JSON-RPC 2.0 na stdio): `initialize`, `ping`, `tools/list`, `tools/call`; narzędzia `list_connections`,
  `run_query`, `explain`, `query_status`, `cancel_query`, `describe_schema`, `show_create_table`, `put_in_editor`
  [mcp.rs:tools, handle_message].
- Instalacja: `status`, `install`, `uninstall`, `InstallStatus` [install.rs].

## Invariants

- Każde połączenie z puli i połączenie testowe dostaje limit czasu zapytania (`max_statement_time` dla serwera
  w wersji ≥ 10, czyli MariaDB, inaczej `max_execution_time`) i `SET SESSION TRANSACTION READ ONLY` / `READ WRITE`
  zależnie od `read_only`; opcje połączenia z `connection_options` [engine.rs:prepare_session, connection_options,
  prepared_connection, test_connection].
- Na połączeniu tylko do odczytu zapytanie przechodzi przez `check_read_only`: jedno zapytanie, zaczynające się od
  `SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `DESC`, `EXPLAIN` albo nawiasu; poza `SHOW`/`DESCRIBE`/`DESC` żadne słowo
  (poza literałami, komentarzami i `` `…` ``) nie może należeć do `FORBIDDEN_WORDS` (m.in. `INSERT`, `UPDATE`,
  `DELETE`, `SET`, `INTO`, `LOCK`, `ANALYZE`); wyjątek: `ANALYZE [FORMAT=JSON]` na początku jest dozwolone, gdy
  zaraz po nim jest `SELECT` albo `WITH`, a reszta przechodzi to samo sprawdzenie (`ANALYZE TABLE` i MySQL-owe
  `EXPLAIN ANALYZE` są odrzucane); odrzucenie trafia do historii jako `rejected`
  [sql_guard.rs:check_read_only; engine.rs:start_query].
- Globalny wyłącznik MCP (`McpState`, tray i okno MCP) jest sprawdzany pierwszy w `handle_tool`: wyłączony - każde
  narzędzie, także `list_connections`, zwraca `MCP_OFF` („MCP is turned off in the SQL Client application…”); stan
  przetrwa restart (`mcp.json`) [bridge.rs:handle_tool; tray.rs:McpState].
- Dostęp MCP sprawdza potem jedna bramka w `handle_tool`, przed każdym narzędziem: połączenie wywołania
  (argument `connection` - `run_query`, `explain`, `describe_schema`, `show_create_table`, `put_in_editor` - albo -
  dla `query_status`/`cancel_query` - połączenie zapytania z `Engine::query_owner`) musi
  mieć `mcp_enabled`; `queryId` zapytania, którego nie uruchomiło MCP, daje „No such query.”; `put_in_editor` bez
  `connection` przechodzi; narzędzie spoza listy bramki jest odrzucane [bridge.rs:check_access]. Druga linia:
  `start_query` odrzuca zapytanie `Source::Claude` na połączeniu bez dostępu MCP [engine.rs:start_query].
- Historia: zapytania użytkownika (`Source::User`, także odrzucone) trafiają do pliku i listy tylko przy
  `Settings.save_user_history` (domyślnie `false`); zapytania MCP (`Source::Claude`) zawsze
  [engine.rs:add_history; config.rs:Settings].
- Czyszczenie historii (`clear_history`, wybór źródeł) jest tylko komendą interfejsu - most MCP go nie udostępnia;
  nieczytelne linie pliku zostają [engine.rs:clear_history; bridge.rs:handle_tool].
- Tabela otwarta z panelu schematu (`open_table`) jest stronicowana po stronie serwera: przy otwarciu tylko kolumny
  (`SELECT * … LIMIT 0`) i szacunek liczby wierszy (`information_schema.TABLES.TABLE_ROWS`); każda strona to
  `SELECT * FROM … ORDER BY <sortowanie>, <klucz główny> LIMIT … OFFSET …` w bazie (klucz główny daje stałą kolejność
  stron, także bez sortowania); strona z drugiej połowy tabeli o dokładnej liczbie wierszy jest pobierana od końca -
  odwrócone sortowanie, mały `OFFSET`, wiersze odwracane z powrotem - bo duży `OFFSET` czyta wszystkie wcześniejsze
  wiersze [engine.rs:table_order, table_page_plan]; w pamięci tylko bieżąca strona (kopiowanie, maskowanie
  i `column_states` działają na niej); `count_table_rows` (`COUNT(*)`) zastępuje szacunek dokładną liczbą; pełna
  strona przy końcu szacunku dodaje następną; otwarcie trafia do historii jak zapytanie użytkownika
  [engine.rs:open_table, table_page, count_table_rows, rows_for; commands.rs:get_page].
- W pamięci najwyżej `MAX_STORED_ROWS` = 100 000 wierszy wyniku (dalsze tylko liczone, `truncated`), historia
  w pamięci - `HISTORY_LIMIT` = 500 wpisów [engine.rs].
- Anulowanie: `KILL QUERY` na osobnym połączeniu z tej samej puli, tylko w stanie `running` [engine.rs:cancel].
- Sortowanie: NULL najmniejszy, liczby numerycznie (także `Decimal`), reszta tekstowo; kolejne klucze rozstrzygają
  remisy [cell.rs:compare; engine.rs:page].
- Konwersja wartości według typu kolumny: liczby całkowite (`Int`/`UInt` wg flagi UNSIGNED), `DECIMAL` jako tekst,
  daty i czasy jako tekst ISO, kolumny binarne jako tekst UTF-8 albo `Bytes(rozmiar)` [engine.rs:to_cell].
- Maskowanie wyłącznie z reguł: decyduje pierwsza pasująca reguła (tabela - oryginalna nazwa z metadanych, kolumna;
  obie jako wzorzec z `*` = dowolny ciąg, bez rozróżniania wielkości liter, bez `*` - dokładna nazwa); reguły
  z warunkiem „kolumna = wartość” przed regułami bez warunku; reguła `Mask`, której warunku nie da się sprawdzić
  (brak kolumny w wyniku), maskuje, a `Show` jest pomijana; kolumna bez reguły jest jawna - jeśli jej wartości
  w pierwszych 500 wierszach wyglądają na dane wrażliwe (`sensitive_value_kind`: e-mail, IPv4, PESEL/NIP), ma stan
  `candidate`, ale nie jest maskowana [masking.rs:MaskPlan, glob_matches].
- Reguła z `skip_numbers_and_dates` („Skip numbers / dates”) pomija kolumny liczbowe i daty (`is_number_or_date_type`),
  np. `*mail*` przy `mail_count`; w regułach domyślnych włączone poza `DEFAULT_NUMERIC_SENSITIVE` (numery, które
  bywają liczbami) [masking.rs:MaskRule, is_number_or_date_type, default_rules].
- Tryb MCP (`strict`): dodatkowo maskowany jest każdy tekst jawny tylko domyślnie, który nie jest UUID-em, datą,
  wartością enuma ani liczbą, a kolumna-kandydat (bez reguły, wartości wyglądają na wrażliwe) w całości; kolumna
  jawna wprost z reguły `Show` zostaje jawna [masking.rs:cell_text].
- Reguły maskowania definiuje wyłącznie użytkownik (`settings.json`, pole `maskRules`); w kodzie nie ma maskowania
  bez reguły. Reguły domyślne (`default_rules`: `*` w każdej tabeli, kolumny `*mail*`, `*password*`, `*token*`…
  oraz nazwy `name`, `nip`, `username`, `login`…) dostaje nowa instalacja (brak `settings.json`) i proponuje komenda
  `default_mask_rules` - użytkownik może je zmienić albo usunąć [masking.rs:default_rules; config.rs:load_settings].
- MCP nie zmienia ustawień, reguł, trybu maskowania, połączeń ani globalnego wyłącznika MCP - most udostępnia tylko 8 narzędzi, a ich schematy
  nie mają opcji maskowania [bridge.rs:handle_tool; mcp.rs:tools].
- Odpowiedź MCP zawiera najwyżej `MCP_ROW_LIMIT` = 200 wierszy; `run_query` i `query_status` - zamaskowane (także
  `SHOW CREATE TABLE` w `run_query` - jako wolny tekst), `explain` - jawny plan zapytania [bridge.rs:status_response];
  `describe_schema` i `show_create_table` nie przechodzą przez maskowanie - `show_create_table` oddaje DDL z
  wartościami `DEFAULT`, komentarzami i wyrażeniami kolumn generowanych (decyzja użytkownika) [bridge.rs:handle_tool].
- Build debug (`tauri dev`, testy) ma osobne dane: katalog `.dev-data` w katalogu projektu i serwis haseł
  `sql-client-dev` - nie rusza danych wersji produkcyjnej [config.rs:app_dir, KEYRING_SERVICE].
- Hasła tylko w Menedżerze poświadczeń Windows (serwis `sql-client`, konto = id połączenia); `Connection` nie ma pola
  hasła, interfejs dostaje tylko `has_password`, MCP - `ConnectionSummary` bez hosta, użytkownika i bazy
  [config.rs; commands.rs:ConnectionView; bridge.rs:handle_tool].
- Import pliku opcji mysql: każda grupa `client*` z hostem i użytkownikiem daje połączenie nazwane jak grupa;
  brakujące wartości z `[client]`; wszystkie tylko do odczytu, limit 30 s - nazwę, tryb, limit i kolor ustawia
  użytkownik; połączenie o tej samej nazwie jest zastępowane z zachowaniem id; treść pliku nie wraca do interfejsu
  [config.rs:connections_from_option_file; commands.rs:import_option_file].
- Token mostu jest nowym UUID przy każdym starcie aplikacji; żądanie z innym tokenem nie wykonuje narzędzia
  [bridge.rs:start].
- `put_in_editor`: tytuł zakładki skracany do 60 znaków (domyślny w interfejsie: „from MCP N”); okno przywracane
  z minimalizacji albo z traya, a gdy nie dostanie
  fokusu - miga ikona na pasku zadań [bridge.rs:handle_tool, bring_to_front].
- Instalacja do `%LOCALAPPDATA%\Programs\sql-client\sql-client.exe` ze skrótem `SQL Client.lnk` w menu Start, bez
  uprawnień administratora; odinstalowanie nie usuwa konfiguracji [install.rs].

## Side Effects

- Pliki w `%APPDATA%\sql-client`: `connections.json`, `settings.json`, `mcp.json` (globalny wyłącznik MCP),
  `history.jsonl` (dopisywany, nieprzycinany; przepisywany przy `clear_history`),
  `bridge.json` (port i token mostu, nadpisywany przy starcie) [config.rs; engine.rs:add_history; bridge.rs:start].
- Tray: ikona z menu; tworzenie okna `connections`; chowanie głównego okna zamiast zamykania; `quit_app` -
  `app.exit(0)` (kończy też most MCP) [tray.rs; lib.rs; commands.rs:quit_app].
- Menedżer poświadczeń Windows: zapis, odczyt i usuwanie haseł połączeń [config.rs].
- Połączenia z bazą: zapytania użytkownika i MCP w zadaniach w tle, `SELECT VERSION()`, `KILL QUERY`, odczyty
  `information_schema` (schemat do podpowiedzi, `describe_schema` z `REFERENTIAL_CONSTRAINTS`, kolumny całej bazy
  `schema_columns`, `GENERATION_EXPRESSION`) i `SHOW CREATE TABLE` [engine.rs].
- Nasłuch TCP na `127.0.0.1` (port efemeryczny); proces `--mcp` łączy się z nim przy każdym wywołaniu narzędzia
  [bridge.rs:start; mcp.rs:call_bridge].
- Zdarzenia do interfejsu: `history-changed`, `put-in-editor`, `mcp-enabled-changed`, `confirm-quit`; zmiana stanu
  okna (przywrócenie, fokus, miganie) [bridge.rs; tray.rs].
- Instalacja: zmiana nazwy dotychczasowego `.exe` na `sql-client.<czas>.old` (bywa w użyciu przez proces `--mcp`;
  stare `.old` usuwane przy kolejnej aktualizacji), kopia `.exe`, `powershell` tworzący skrót, uruchomienie zainstalowanej kopii i zamknięcie bieżącej;
  odinstalowanie: usunięcie skrótu i `cmd` usuwający katalog po 2 s [install.rs; commands.rs].

## Verification

- Run: `cargo test --manifest-path src-tauri/Cargo.toml --lib`
