# src - interfejs aplikacji (TypeScript)

## Overview

Interfejs okna aplikacji: zakładki edytora SQL (CodeMirror 6), wykonywanie zaznaczenia albo zapytania pod kursorem,
wyniki w zakładkach z tabelą, stronicowaniem, sortowaniem i zaznaczaniem wierszy, wyniki skalarne pod zapytaniem,
formatowanie SQL, podkreślanie błędów składni oraz okna połączeń, reguł maskowania, kopiowania zamaskowanego,
historii, MCP i instalacji. Cała logika danych, maskowania i bazy jest w backendzie
([../src-tauri/src/EGM.md](../src-tauri/src/EGM.md)); tu są tylko wywołania komend Tauri.

## Interface

- `api` - opakowanie `invoke` na komendy backendu: `list_connections`, `save_connection`, `delete_connection`,
  `test_connection`, `import_option_file`, `start_query`, `query_status`, `cancel_query`, `get_page`,
  `open_table`, `count_table_rows`, `release_result`, `column_states`, `copy_text`, `get_settings`, `save_settings`, `history`, `clear_history`,
  `schema_completion`, `describe_schema` (`schemaTables` - z `estimatedRows` i `sizeBytes`, `describeTable` - klucze
  obce i `referencedBy` z `onUpdate` / `onDelete`), `schema_columns` (`schemaColumns`), `show_create_table`,
  `generation_expression`, `rule_mask_states` (`ruleMaskStates`), `install_status`, `install_app`, `uninstall_app`,
  `mcp_info`, `get_mcp_enabled` / `set_mcp_enabled` (globalny wyłącznik MCP, ten sam co w menu traya), `quit_app`;
  `testConnection(connection, password)` testuje wartości formularza bez zapisu; typy odpowiedzi (`Connection`,
  `QueryStatus`, `Page`, `MaskRule`, `Settings`, `HistoryEntry`, `SchemaColumn`, `SchemaColumnMask`…) i `errorText`
  [api.ts].
- `main.ts:start` - punkt wejścia głównego okna: montuje UI w `#app`, odtwarza zakładki, nasłuchuje zdarzeń Tauri
  `put-in-editor` (`{sql, connectionId, title}`; domyślny tytuł „from MCP N”), `history-changed`,
  `connections-changed` (zapis w oknie połączeń z traya - przeładowanie połączeń), `mcp-enabled-changed` (globalny
  wyłącznik MCP) i `confirm-quit` (Quit z traya: pytanie, że zamknięcie wyłączy MCP, potem `quit_app`) [main.ts:start].
- `connectionsWindow.ts` - punkt wejścia drugiej strony `connections.html` (okno „Connections…” z menu traya): sam
  dialog połączeń na całe okno (`body.standalone`, bez nagłówka); zapis wysyła `connections-changed`, zdarzenie
  `connections-updated` (przełącznik MCP w głównym oknie) woła `refresh`; X okna (`onCloseRequested`) idzie przez
  `requestClose` dialogu, a zamknięty dialog niszczy okno (`destroy`) [connectionsWindow.ts; styles.css:body.standalone;
  vite.config.ts:rolldownOptions.input].
- Skróty: Ctrl+Enter - uruchom, Ctrl+Shift+Enter - uruchom z wynikami w nowych zakładkach, Ctrl+Shift+E -
  EXPLAIN, Ctrl+Shift+F - formatuj [editor.ts:createEditor];
  Ctrl+Shift+C - kopiuj zamaskowany Markdown aktywnego wyniku; Ctrl+Shift+F także poza edytorem; Ctrl+Shift+T - nowa
  zakładka SQL, Ctrl+W - zamknięcie aktywnej (poza oknami dialogowymi) [main.ts:start].
- Środkowy klik zamyka zakładkę SQL i zakładkę wyniku (wyniku - nie w trakcie wykonywania)
  [main.ts:middleClickClose, renderEditorTabs, renderResultTabs].
- Menu zakładki (prawy przycisk): Rename…, Close, Close Others, Close Tabs to the Left/Right, Close All; dwuklik -
  zmiana nazwy [main.ts:openTabMenu]; to samo menu i dwuklik mają zakładki wyników, z zamykaniem zablokowanym
  w trakcie wykonywania [main.ts:openTabsMenu, closeResultTabs, renameResultTab].
- Okna: `openConnectionsDialog`, `openMaskedCopyDialog`, `openRulesDialog`, `openHistoryDialog`,
  `openClearHistoryDialog`, `openColumnMaskingDialog`, `openDefaultRulesDialog`, `openMcpDialog`, `maybeAskInstall`,
  `openCreateTableDialog`, `openGenerationExpressionDialog` (oba przez `openSqlTextDialog`: SQL tylko do odczytu
  z kolorowaniem, Copy z ikonką po lewej, Close po prawej), `confirmTruncate` [dialogs.ts];
  `openConnectionsDialog(onChanged, onClose?)` zwraca `ConnectionsDialog`: `refresh` (po zmianie z zewnątrz - szkic bez
  zmian bierze zapisaną wersję, ze zmianami - tylko nieruszone `mcpEnabled`) i `requestClose` (zamknięcie z pytaniem
  o niezapisane zmiany) [dialogs.ts:openConnectionsDialog, ConnectionsDialog]; `openMcpDialog` ma checkbox
  globalnego wyłącznika MCP („MCP enabled”) [dialogs.ts:openMcpDialog].
- History w górnym pasku to split button: przycisk otwiera okno historii, strzałka - menu z przełącznikiem
  „Save my queries” (`Settings.saveUserHistory`, domyślnie wyłączony) i „Clear…” (okno z wyborem: moje zapytania,
  zapytania MCP) [main.ts:openHistoryMenu; dialogs.ts:openClearHistoryDialog].
- `ResultTab` - jedno wykonane zapytanie: `run`, `cancel`, `loadPage`, `refreshColumnStates`, `release`,
  `rowsForCopy`, `scalar`, `render` [results.ts:ResultTab].
- `createEditor` / `SqlEditor` - `selection`, `text`, `cursor`, `setText`, `setSchema`, `replaceInlineResults`,
  `showErrorMarks`, `showRunning`, `replaceStatementErrors`, `format`; `createSqlViewer` - podgląd SQL tylko do
  odczytu z kolorowaniem (MySQL, oneDark), z zaznaczaniem i Ctrl+A [editor.ts].
- `splitStatements`, `statementAt` [splitter.ts]; `formatSql` [format.ts]; `locateSyntaxError` [sqlError.ts];
  `parsePlan`, `Plan`, `PlanStep`, `Finding`, `ESTIMATE_OFF_FACTOR` (próg rozjazdu wierszy) [plan.ts]; `renderPlan`,
  `renderJson` [planView.ts]; `createSchemaPanel(onOpenTable,
  onTableMenu, onColumnMenu)` (`show`, `refresh`, `reset`, `maskRulesChanged`) [schemaPanel.ts];
  `parseSchemaFilter`, `isEmptyFilter`, `matchesTable`, `matchesColumn`, `matchRanges` [schemaFilter.ts].
- Panel schematu po prawej (przycisk „Schema” w górnym pasku chowa i pokazuje, `localStorage`
  `sql-client.schemaPanel`): tabele połączenia aktywnej zakładki; w wierszu tabeli skrótowo szacowana liczba wierszy
  i rozmiar (dane + indeksy), np. `~12.3K · 5.3 MB`, pełne wartości w podpowiedzi [schemaPanel.ts:tableStats];
  pole pod nagłówkiem filtruje (bez względu na wielkość liter, licznik „znalezione / wszystkie”, Escape czyści,
  filtr zostaje przy odświeżaniu i zmianie połączenia) - składnia: `foo` - tabele z fragmentem w nazwie, `.foo` -
  kolumny, `table.foo` - kolumny w pasujących tabelach, `table.` - wszystkie ich kolumny, `:typ` - typ kolumny
  (fragment, można dokleić: `.id:int`); tokeny oddzielone spacją łączone AND. Z `.` albo `:` panel pokazuje pasujące
  tabele rozwinięte do samych pasujących kolumn, z podświetlonym dopasowaniem, bez indeksów i kluczy (liczba kolumn
  w podpowiedzi licznika); kolumny całej bazy z typami są pobierane jednym zapytaniem przy pierwszym takim
  szukaniu, w pamięci per połączenie, odświeżane ⟳ [schemaFilter.ts; schemaPanel.ts:renderColumnMatches,
  loadAllColumns]; strzałka przy tabeli
  (tylko ona, nie cały wiersz) rozwija, a dwuklik na wierszu tabeli otwiera nową zakładkę wyników z nazwą tabeli
  i ikonką tabeli, na połączeniu bieżącej zakładki, bez zmiany edytora - ze stronicowaniem i sortowaniem po stronie
  serwera; liczba wierszy szacowana („~N rows approx”), klik liczy dokładną z kręciołkiem
  [main.ts:runInNewResultTab; results.ts:openTable, countRows, rowsLabel]; rozwinięcie pokazuje kolumny
  (nazwa, PK/UQ/IDX, GEN dla kolumn generowanych VIRTUAL/STORED/PERSISTENT z `EXTRA`, typ, null; nazwy i typy
  monospace, nazwy kolumn i indeksów do zaznaczania; wiersz kolumny bez podpowiedzi), indeksy, klucze obce
  i „Referenced by” - każda sekcja z liczbą pozycji,
  zwijana kliknięciem w nagłówek (stan per tabela, w pamięci; domyślnie rozwinięte tylko kolumny); opisy wczytywane przy pierwszym
  rozwinięciu i trzymane w pamięci per połączenie; szerokość panelu zmieniana myszką za lewą krawędź (200 px - 70%
  okna, zapamiętana); ⟳ wczytuje od nowa listę i rozwinięte tabele, pokazując stare dane do przyjścia
  nowych (bez zmiany przewinięcia); zmiana połączeń
  w oknie Connections czyści pamięć [schemaPanel.ts; main.ts:renderTopbar, reloadConnections].
- Klucze obce w panelu: wiersz „Foreign keys” i „Referenced by” ma podpowiedź z nazwą ograniczenia, ON UPDATE i ON
  DELETE, a klik przewija do powiązanej tabeli, rozwija ją i na chwilę podświetla (filtr, który ją ukrywa, jest
  czyszczony) [schemaPanel.ts:reveal]; ON DELETE `CASCADE` (czerwonawa) i `SET NULL` (bursztynowa) jako odznaka za
  `→ tabela.kolumna`, RESTRICT / NO ACTION bez odznaki [schemaPanel.ts:onDeleteBadge].
- Maskowanie w panelu: kłódka w lewym marginesie wiersza kolumny - żółta, gdy kolumnę maskuje reguła bez warunku,
  przygaszona przy regule warunkowej; stan z backendu (`rule_mask_states` - ta sama logika reguł co Copy masked
  i MCP, bez wartości, więc bez wykrywania po wartościach), wspólny dla połączeń, liczony od nowa po każdej zmianie
  reguł (`maskRulesChanged` z `refreshAllColumnStates`) [schemaPanel.ts:ensureMaskStates, maskMark].
- Menu tabeli w panelu (prawy przycisk): „Show CREATE TABLE” (okno z kolorowaniem, dla widoku CREATE VIEW);
  ANALYZE / CHECK / OPTIMIZE TABLE - od razu, wynik w nowej zakładce wyników, potem odświeżenie panelu;
  „TRUNCATE TABLE…” - po oknie z nazwą i kolorem połączenia i `~N rows`, przycisk odblokowuje wpisanie nazwy tabeli;
  na połączeniu read-only polecenia serwisowe wyszarzone z „read-only” (reguły read-only bez zmian)
  [main.ts:openSchemaTableMenu; dialogs.ts:confirmTruncate].
- Menu kolumny w panelu (prawy przycisk): na górze (nieaktywna) stan maskowania i wszystkie pasujące reguły
  w kolejności sprawdzania; „Show generated expression” dla kolumn generowanych (`GENERATION_EXPRESSION` pobierane
  po kliknięciu); Mask / Remove rule dla reguły bez warunku `tabela.kolumna` i `*.kolumna` (nazwa monospace; `*`
  i pusta tabela to „dowolna tabela”; nowa reguła na początek listy, bo decyduje pierwsza pasująca)
  [main.ts:openSchemaColumnMenu].
- Pomocnicze DOM: `h`, `append`, `clear`, `toast`, `writeClipboard`, `formatNumber`, `formatDuration`, `formatBytes`,
  `askConfirm`, `askText`, `openContextMenu`, `openMenuBelow`, `openDialog` (`DialogOptions`: `wide`, `onClose`,
  `confirmClose` - Escape, ✕ i klik obok pytają, zanim zamkną; zwracana funkcja zamyka bez pytania),
  `setDialogFocusTarget`, `selectableBlock`, `svgIcon`, `icons` (`copy`, `table`, `lock`, `unlock`, `close`,
  `refresh`, `database`, `trash`, `checkbox`) [dom.ts].

## Invariants

- Wykonanie: z zaznaczeniem - wszystkie zapytania z zaznaczenia po kolei, każde z osobną zakładką wyniku; bez
  zaznaczenia - zapytanie pod kursorem; pierwszy błąd przerywa resztę (`skipped`); Run zastępuje aktywną zakładkę
  wyników (zwalnia jej wynik; kilka zapytań - kilka zakładek w jej miejscu; pozostałe zostają), Ctrl+Shift+Enter
  dopisuje nowe za obecnymi [main.ts:runStatements].
- Połączenie zakładki wybiera się przyciskiem w górnym pasku (kolor, nazwa, ▾) otwierającym wspólne menu połączeń - te
  same pozycje co w strzałce przy Run; wybór tylko zmienia połączenie, bez uruchamiania [main.ts:renderTopbar,
  connectionMenuItems, switchConnection].
- Obok wyboru połączenia małe chipy - najpierw stałe, potem warunkowe (stałe nie przeskakują): przełącznik „MCP”
  (dostęp MCP połączenia, to samo pole co w Connections; zielony - włączony, szary - wyłączony; przy globalnie
  wyłączonym MCP cały chip przygaszony, nadal klikalny; zapis bez przerysowania paska - animacja kółka - i
  `connections-updated` do okna z traya), „limit N s” (limit czasu zapytania), „read-only” (tylko dla połączenia
  tylko do odczytu, w kolorze połączenia); bez banera pod górnym paskiem [main.ts:mcpSwitch, renderTopbar].
- Górny pasek: przycisk „Connections” z ikoną bazy danych; przycisk MCP pokazuje „MCP off”, gdy MCP jest wyłączone
  globalnie [main.ts:renderTopbar].
- Teksty interfejsu nie wspominają Claude - program działa z każdym klientem MCP: „AI agents” / „MCP” (historia:
  „MCP”, „MCP only”; Connections: „MCP access (AI agents)”); wyjątek - przykładowa komenda `claude mcp add` w oknie
  MCP [dialogs.ts; main.ts].
- Run to split button: strzałka otwiera menu połączeń; wybór zmienia połączenie zakładki (jak wybór w górnym pasku)
  i od razu uruchamia [main.ts:renderToolbar, openRunOnMenu].
- Przycisk Run w trakcie wykonywania zamienia się w Cancel (anuluje bieżące zapytanie, kolejne są pomijane); osobnego
  Cancel w pasku nie ma [main.ts:renderToolbar, cancelRunning].
- Wskaźnik wykonywania (kręciołek) jest tylko w edytorze: w osobnej kolumnie o stałej szerokości między numerami
  linii a tekstem, przy pierwszej linii wykonywanego zapytania; poza tym jest tylko na zakładce wyniku, nie w linii statusu
  [editor.ts:runningGutter; main.ts:runStatements; results.ts].
- W tej samej kolumnie zapytanie zakończone błędem (nie anulowane) dostaje czerwone kółko z wykrzyknikiem przy pierwszej
  linii, z treścią błędu w podpowiedzi; ikonka przesuwa się przy edycji, znika przy ponownym uruchomieniu zapytania
  i razem z usuniętym zapytaniem; kręciołek w tej samej linii ma pierwszeństwo [editor.ts:statementErrorsField,
  runningGutter; main.ts:runStatements].
- W trakcie wykonywania stan jest odpytywany co 200 ms, ale linia statusu nie jest przerysowywana - zmieniają się
  tylko czas i liczba wierszy [results.ts:ResultTab.run, updateRunningStatus].
- Linia statusu w trakcie wykonywania: „running”, pasek postępu, czas i „rows fetched” (tylko gdy > 0 - faza
  pobierania) [results.ts:renderStatus, updateRunningRows].
- Zakładka wyniku ma ✕ po prawej: poza wykonywaniem zamyka ją; w trakcie jest tylko na wykonywanym wyniku -
  anuluje zapytanie (KILL QUERY), a zakładka zostaje z informacją o przerwaniu [main.ts:resultCloseButton].
- EXPLAIN dotyczy tylko pierwszego zapytania i nie dostaje wyniku skalarnego ani podkreślenia błędu
  [main.ts:runStatements].
- EXPLAIN to split button: menu EXPLAIN (plan szacowany, Ctrl+Shift+E) / ANALYZE (wykonuje zapytanie); główny
  przycisk pokazuje i uruchamia ostatni wybór (`localStorage` `sql-client.explainMode`); zapytanie idzie jako
  `EXPLAIN|ANALYZE FORMAT=JSON …` [main.ts:openExplainMenu, runStatements].
- Wynik planu (MariaDB JSON z `query_block`) jest drzewem kroków: tabele i operacje (filesort, tabela tymczasowa,
  podzapytania…), typ dostępu (ALL - czerwony, index - bursztynowy, reszta - zielony), klucz, wiersze (przy ANALYZE
  szacowane → rzeczywiste, rozjazd ≥ 5× bursztynowy), filtered albo czas, pasek udziału i panel „Findings”;
  przełącznik Plan / JSON; tekst, który nie jest planem MariaDB, pokazuje się jako JSON
  [plan.ts:parsePlan; planView.ts:renderPlan; results.ts:planResult].
- Podział na zapytania pomija średniki w literałach `'…'`, `"…"`, identyfikatorach `` `…` `` i komentarzach `--`, `#`,
  `/* */`; zapytania puste i same komentarze są pomijane [splitter.ts:splitStatements].
- Wynik skalarny pod zapytaniem tylko dla jednej kolumny i jednego wiersza; NULL jako szare `NULL` kursywą (inaczej
  niż tekst „NULL”); wartość dłuższa niż 120 znaków albo wielowierszowa - zwinięta z „show all”; przycisk „copy”
  kopiuje wartość bez maskowania [results.ts:ResultTab.scalar; editor.ts:InlineResultWidget].
- Uruchomienie usuwa tylko wyniki skalarne uruchamianych zapytań; wyniki pod pozostałymi zostają, przesuwają się
  przy edycji i znikają razem z usuniętym zapytaniem; EXPLAIN ich nie zmienia [main.ts:runStatements;
  editor.ts:inlineResultsField].
- Paski przewijania w całej aplikacji: cienkie (10 px), ciemne, bez strzałek, kciuk jaśniejszy po najechaniu;
  `color-scheme: dark` dla natywnych kontrolek [styles.css:::-webkit-scrollbar].
- Po zamknięciu ostatniego okna dialogowego fokus wraca do edytora aktywnej zakładki; ramka fokusu przycisków tylko
  przy nawigacji klawiaturą (`:focus-visible`) [dom.ts:openDialog; main.ts:start; styles.css:.btn].
- Interfejs (zakładki, przyciski, paski, nagłówki, menu) nie daje się zaznaczać jak tekst; zaznaczać można edytor,
  komórki wyników, pola formularzy, `pre`/`code`, SQL w historii i komunikaty błędów (bez numerów linii edytora
  i selectów) [styles.css:body]; w JSON-ie planu i treści błędu wyniku Ctrl+A zaznacza tylko ten blok
  [dom.ts:selectableBlock].
- Liczby całkowite z separatorami tysięcy, ułamkowe bez zaokrąglania [dom.ts:formatNumber].
- Menu komórki wyniku (prawy klik): „Copy value” (jawnie) i - gdy kolumna należy do klucza obcego swojej oryginalnej
  tabeli (`ColumnInfo.table` + `originalName`, więc działa przy aliasach; klucze z `describe_schema`, w pamięci per
  połączenie) - „Find referenced row”: ``SELECT * FROM `tabela` WHERE `kolumna` = wartość`` w nowej zakładce wyników;
  klucz złożony - warunki dla wszystkich jego kolumn z wiersza (brak którejś w wyniku - pozycji nie ma); NULL -
  pozycja nieaktywna; tekst w apostrofach z escapowaniem; etykieta z kolumnami pokazywanego wyniku, pod nią szarą
  czcionką zapytanie w dwóch liniach (SELECT … / WHERE …) [main.ts:openCellMenu, sqlLiteral; dom.ts:ContextMenuItem.detail].
- Zaznaczanie wierszy (klik, Ctrl, Shift) nie przerysowuje tabeli - zmienia klasy wierszy i linię statusu; Shift+klik
  nie zaznacza przy okazji tekstu; dwuklik w komórce zaznacza całą jej wartość [results.ts:select, selectCellText].
  Każde wczytanie strony (zmiana strony, sortowania, rozmiaru strony, dokładne liczenie) czyści zaznaczenie, więc
  kopiowanie nie bierze niewidocznych wierszy [results.ts:loadPage].
- Tabela wyniku zachowuje przewinięcie (poziom i pion) przy ponownym renderze - zaznaczanie wierszy, maskowanie,
  powrót do zakładki; nowa strona i sortowanie przewijają w pionie na górę [results.ts:scroll, render].
- Sortowanie kolumny: brak → rosnąco → malejąco → brak; Ctrl/Shift - kilka kolumn [results.ts:toggleSort]; znacznik
  w nagłówku - dwa trójkąty (przygaszone bez sortowania, jaśniejszy wskazuje kierunek) i numer kolejności przy kilku
  kolumnach [results.ts:sortIcon].
- Zamknięcie wszystkich zakładek zostawia nową pustą zakładkę - program działa dalej [main.ts:closeEditorTabs].
- Nazwy zakładek (także z `put-in-editor`) skracane do 60 znaków [main.ts:renameEditorTab].
- Kliknięcie znacznika maskowania w nagłówku zastępuje bezwarunkową regułę tej tabeli i kolumny: `mask` dla kolumny
  jawnej, `show` dla maskowanej; nowa reguła trafia na koniec listy, więc wcześniejszy pasujący wzorzec (np.
  `*.*mail*`) nadal wygrywa i `show` wtedy nie działa - znany błąd (SQL-48, z kodu) [main.ts:toggleColumnRule].
- Zakończony wynik (także z błędem albo anulowany) ma na końcu linii statusu „Run again”: to samo zapytanie na tym
  samym połączeniu, nowy wynik w tej samej zakładce; w trakcie poprzednia tabela jest widoczna, wyciszona
  i zablokowana, a jej wynik zwalniany dopiero po końcu wykonania (przy błędzie albo anulowaniu tabela znika);
  sortowanie zostaje, jeśli nowy wynik ma te kolumny; wyniku skalarnego i ikonek w edytorze nie zmienia
  [main.ts:rerunResult; results.ts:ResultTab.run, render].
- Linia statusu wyniku ma stałą wysokość (bez zawijania); treść błędu jest pod nią, w miejscu tabeli
  [results.ts:renderStatus, render; styles.css:.status, .result-error].
- Wynik z kolumnami bez reguły, których wartości wyglądają na dane wrażliwe (stan `candidate`, znacznik „⚠ not
  masked”), ma nad tabelą pasek z ich nazwami i „Configure…” - okno z checkboxem dla każdej kolumny i opisem stanu
  (maskowana regułą, zależna od wiersza, jawna regułą, bez reguły, kandydat, tylko ta zakładka); checkboxy zmieniają
  tylko wybór, zapis przyciskiem: „Apply to this tab” - reguły tylko tej zakładki wyników (`ResultTab.maskOverrides`,
  wysyłane jako `tabRules` do `column_states` i `copy_text` przed regułami użytkownika; nie zapisywane, bez MCP),
  „Save as rules” - bezwarunkowe reguły użytkownika [results.ts:render; dialogs.ts:openColumnMaskingDialog].
- Okno Masking rules: „Add default rules…” pokazuje reguły domyślne, których jeszcze nie ma, z checkboxami (domyślnie
  wszystkie) i dopisuje zaznaczone do listy (zapis przyciskiem Save); w tym oknie reguł się nie edytuje
  [dialogs.ts:openDefaultRulesDialog].
- Copy jest w linii statusu wyniku z wierszami (nie w pasku z Run) i kopiuje właśnie ten, pokazany wynik; to split
  button: `🔒 Copy` od razu kopiuje Markdown z maskowaniem (jak Ctrl+Shift+C), ▾ otwiera menu; na przycisku szary
  dopisek zakresu - `(N rows)` przy zaznaczeniu, inaczej `(page N)` [results.ts:renderStatus, rowsForCopy;
  main.ts:host.resultActions, copyButton, updateCopyScope, openCopyMenu]; przy wyniku EXPLAIN/ANALYZE menu ma na górze
  „Copy plan (JSON)” - sformatowany JSON planu [results.ts:planJson].
- Wszystkie menu (zakładek, History, Copy, komórki, panelu schematu) to jedna funkcja: w miejscu kliknięcia albo pod
  przyciskiem; pozycja ma kolumny ikonka (stała szerokość), treść (tekst albo element, np. z fragmentem `.mono`)
  i skrót klawiszowy (mono, po prawej); `null` - separator [dom.ts:openContextMenu, openMenuBelow, ContextMenuItem].
- Okno „Copy masked” zawsze kopiuje zamaskowane; podgląd do 8 wierszy; przy tabeli otwartej z panelu (stronicowanie
  po stronie serwera) nie ma zakresu „whole result”, bo w pamięci jest tylko bieżąca strona
  [dialogs.ts:openMaskedCopyDialog].
- Przyciski Close i Cancel okien dialogowych mają ikonkę X [dom.ts:askConfirm, askText; dialogs.ts].
- Escape zamyka tylko najwyższe okno dialogowe (np. samo potwierdzenie, nie okno pod nim) [dom.ts:openDialog].
- Formatowanie: dialekt MariaDB, słowa kluczowe, funkcje i typy wielkimi literami, wcięcie 2 spacje; bez
  zaznaczenia cała zakładka; tylko skrótem Ctrl+Shift+F - bez przycisku [format.ts:formatSql;
  editor.ts:SqlEditor.format; main.ts:renderToolbar].
- Błąd składni: z komunikatu „near '…' at line N” podkreślany jest pierwszy token fragmentu w linii N zapytania,
  pusty fragment - koniec zapytania, nieznaleziony - cała linia [sqlError.ts:locateSyntaxError].
- Pytanie o instalację tylko w buildzie produkcyjnym, raz na uruchomienie, gdy nie działa zainstalowana kopia
  i nie wybrano „don't ask again” [dialogs.ts:maybeAskInstall].
- Hasło połączenia jest wysyłane do backendu tylko po wpisaniu; puste pole zostawia zapisane hasło - przy zapisie
  i przy teście [dialogs.ts:openConnectionsDialog; api.ts:testConnection].
- Okno Connections: każde połączenie ma szkic (`ConnectionEntry`: zapisana wersja, szkic, wpisane hasło, wynik
  testu) - niezapisane zmiany zostają przy przechodzeniu między połączeniami, na liście „● unsaved” / „● new,
  unsaved”; „+ Add connection” od razu dodaje i wybiera wpis; „Test connection” pod polami testuje wartości
  formularza bez zapisu (wynik obok, zostaje przy połączeniu); „Save” zapisuje wszystkie zmienione połączenia po kolei
  i zamyka okno (przy błędzie wybiera połączenie z błędem i zostawia okno); „Close”, Escape, ✕ i klik obok pytają
  o niezapisane zmiany; kosz na pozycji listy (widoczny po najechaniu) - zapisane po potwierdzeniu, nowe od razu;
  podpis „MCP access” zmienia się od razu po zmianie Read-only [dialogs.ts:openConnectionsDialog, isDirty, syncSaved,
  saveAll, confirmClose; styles.css:.sidebar .item-delete, .unsaved, .test-result].

## Side Effects

- `localStorage`: `sql-client.tabs` (tytuł, połączenie i treść zakładek), `sql-client.pageSize`,
  `sql-client.explainMode`, `sql-client.schemaPanel`, `sql-client.schemaPanelWidth`; błędy pamięci są pomijane
  [main.ts:STORAGE_KEY, PAGE_SIZE_KEY, EXPLAIN_MODE_KEY, SCHEMA_PANEL_KEY; schemaPanel.ts:WIDTH_KEY].
- `sessionStorage`: `sql-client.installAsked` [dialogs.ts:maybeAskInstall].
- Schowek: kopiowanie wyników, wartości skalarnych i komendy MCP [dom.ts:writeClipboard].
- Trwałe zmiany przez backend: `save_settings` (reguły i tryb maskowania, pytanie o instalację, zapisywanie
  historii), `clear_history`, `save_connection`, `delete_connection`, `import_option_file`, `install_app`,
  `uninstall_app`, `set_mcp_enabled` (`mcp.json`); `quit_app` zamyka program [dialogs.ts; main.ts:toggleColumnRule,
  openHistoryMenu, openSchemaColumnMenu, mcpSwitch, start].
- Zdarzenia wysyłane z frontu: `connections-changed` (okno połączeń z traya → główne okno), `connections-updated`
  (`emitTo('connections', …)` z przełącznika MCP w głównym oknie) [connectionsWindow.ts; main.ts:mcpSwitch].
- Zmiany w bazie z menu tabeli panelu schematu: ANALYZE, OPTIMIZE i TRUNCATE TABLE (CHECK tylko sprawdza)
  [main.ts:openSchemaTableMenu].
- Listenery na `document`: skróty klawiszowe, zamykanie menu, okien i menu kontekstowego [main.ts; dom.ts].

## Verification

- Run: `pnpm test` (vitest: `splitter`, `format`, `sqlError`, `editor`, `plan`, `schemaFilter`) i `pnpm build`
  (type-check i build).
