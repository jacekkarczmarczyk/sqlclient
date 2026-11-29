# Klient SQL

Program dla Windows do zapytań SQL na MySQL/MariaDB (z wymuszanym trybem tylko do odczytu) z maskowaniem danych
wrażliwych przy kopiowaniu i serwerem MCP dla Claude. Tauri 2: backend w Ruście (`src-tauri/`), interfejs
w TypeScript z CodeMirror 6 (`src/`).

## Budowanie

```
pnpm install
pnpm tauri dev                    # praca: okno aplikacji z frontem z Vite, Rust w trybie debug
pnpm tauri build --no-bundle      # jeden plik: src-tauri/target/release/sql-client.exe
pnpm test                         # testy interfejsu (vitest)
cargo test --manifest-path src-tauri/Cargo.toml
```

Do pracy służy `pnpm tauri dev`. Zmiana w `src/` przeładowuje okno bez kompilowania Rusta, a zmiana w `src-tauri/`
przebudowuje i restartuje program przyrostowo. Wersja deweloperska nie pyta o instalację i ma okno konsoli. Build
debug (`tauri dev`, `cargo test`) ma osobne dane: katalog `.dev-data/` w katalogu projektu (w `.gitignore`;
połączenia, ustawienia, historia, `bridge.json`) i osobną usługę haseł `sql-client-dev` w Menedżerze poświadczeń -
nie rusza danych zainstalowanej kopii, a MCP zainstalowanej kopii dalej rozmawia z nią.

## Baza testowa

MariaDB w Dockerze z fikcyjnymi danymi prostego sklepu (`test-db/seed.sql`, ładowany przy pierwszym starcie
kontenera): klienci, pracownicy, zamówienia, ustawienia z sekretami, klucze API i wiersz z wartościami różnych typów.

```
docker compose -f test-db/docker-compose.yml up -d     # 127.0.0.1:3399, baza sql_client_test, użytkownik root
docker compose -f test-db/docker-compose.yml down -v   # usunięcie razem z danymi
```

Hasło jest w `test-db/docker-compose.yml` (dotyczy tylko tej lokalnej bazy).

## Działanie

- **Połączenia** w `%APPDATA%\sql-client\connections.json` (bez haseł); hasła w Menedżerze poświadczeń Windows.
  Import z pliku opcji klienta mysql: każda grupa `[client…]` z hostem i użytkownikiem daje połączenie nazwane jak
  grupa, domyślnie tylko do odczytu (nazwę, tryb, limit i kolor ustawiasz w aplikacji); plik czyta program.
- **Tylko do odczytu**: sesja `READ ONLY`, limit czasu zapytania w bazie i sprawdzenie zapytania przed wysłaniem -
  jedno zapytanie zaczynające się od SELECT, WITH, SHOW, DESCRIBE albo EXPLAIN, bez słów zmieniających dane
  (ANALYZE tylko przed takim SELECT/WITH).
- **Schemat** (panel po prawej, przycisk „Schema”): tabele bieżącego połączenia, po rozwinięciu kolumny, indeksy,
  klucze obce i tabele, które się do danej odwołują; ⟳ odświeża.
- **EXPLAIN / ANALYZE** (MariaDB): plan jako drzewo kroków z wnioskami; ANALYZE wykonuje zapytanie i pokazuje
  rzeczywiste wiersze i czas.
- **Wykonywanie**: zaznaczony fragment albo zapytanie pod kursorem; kilka zapytań w zaznaczeniu wykonuje się po
  kolei, każde z własną zakładką wyniku (błąd przerywa kolejne).
- **Wyniki**: do 100 000 wierszy w pamięci, stronicowanie, sortowanie po kolumnach (Ctrl - kilka), zaznaczanie
  wierszy.
- **Maskowanie** przy „Copy masked” i w MCP - tylko z reguł (tabela, kolumna - z `*` jako dowolnym tekstem,
  np. `*mail*` - opcjonalny warunek „kolumna = wartość”, maskuj / jawnie, opcja „Skip numbers / dates” - reguła
  pomija kolumny liczbowe i daty, np. `mail_count`, `mail_sent_on`) definiowanych przez użytkownika w aplikacji
  i zapisywanych w `%APPDATA%\sql-client\settings.json`. Nowa instalacja dostaje reguły domyślne; w istniejącej
  dodaje je „Add default rules…” w oknie Masking rules (z wyborem). Kolumny bez reguły, których wartości wyglądają
  na e-mail, IP, PESEL albo NIP, nie są maskowane - wynik pokazuje pasek z ostrzeżeniem i „Configure…”. W MCP
  dodatkowo maskowany jest tekst wolny.
- **Historia** w `%APPDATA%\sql-client\history.jsonl`: zapytania Claude zawsze, Twoje tylko po włączeniu
  „Save my queries” (strzałka przy History; domyślnie wyłączone). Tam też „Clear…” - czyszczenie wybranych wpisów,
  tylko z aplikacji.
- **Instalacja**: uruchomiony spoza `%LOCALAPPDATA%\Programs\sql-client` pyta „Uruchom / Zainstaluj”.

## MCP

Ten sam plik z argumentem `--mcp` działa jako serwer MCP na stdio i łączy się z uruchomioną aplikacją przez lokalny
port (`%APPDATA%\sql-client\bridge.json`). Dodanie do Claude Code:

```
claude mcp add --scope user sql-client -- "<ścieżka>\sql-client.exe" --mcp
```

Narzędzia: `list_connections`, `run_query`, `explain`, `query_status`, `cancel_query`, `describe_schema`,
`put_in_editor`. Zapytania Claude są w historii aplikacji, wyniki wracają zamaskowane (do 200 wierszy), a ustawień
maskowania i połączeń MCP nie zmienia. Połączenie z wyłączonym „MCP access” jest dla Claude niedostępne we wszystkich
narzędziach (także `put_in_editor`), a `query_status` i `cancel_query` działają tylko na zapytaniach Claude.
