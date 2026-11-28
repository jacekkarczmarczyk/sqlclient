# test-db

## Overview

Lokalna baza MariaDB w Dockerze z fikcyjnymi danymi do ręcznych testów klienta: zapytań, stronicowania, wyników
skalarnych różnych typów, maskowania przy kopiowaniu i w MCP oraz odrzucania zapisu na połączeniu tylko do odczytu.

## Interface

- Kontener `sql-client-test-db` z obrazu `mariadb:11.8`, port 3306 wystawiony tylko na `127.0.0.1:3399`, baza
  `sql_client_test`, użytkownik `root` [docker-compose.yml:services.sql-client-test-db].
- Hasło roota jest jawnie w `MARIADB_ROOT_PASSWORD` i dotyczy tylko tej lokalnej bazy [docker-compose.yml:environment].
- Tabele prostego sklepu [seed.sql:CREATE TABLE]:
  - `customers` (nazwa, e-mail, telefon, kraj), `staff` (e-mail, imię i nazwisko, IP ostatniego logowania),
    `orders` (FK `orders_customer` → `customers`, `orders_staff` → `staff`, indeks `orders_order_date`, status
    `NEW`/`PAID`/`SHIPPED`/`CANCELLED`);
  - `app_settings` i `customer_settings` (`setting_key`, `setting_value`) oraz `api_keys` (FK do `customers`) -
    z wartościami wyglądającymi na hasła, tokeny i klucze, do testu reguł maskowania;
  - `type_samples` - jeden wiersz z wartościami wielu typów (tekst, NULL, tekst „NULL”, liczby całkowite,
    dziesiętne i zmiennoprzecinkowe, data, data z czasem, czas, BLOB, JSON, ENUM, wartość logiczna, długi tekst
    wielowierszowy) do wyników skalarnych.

## Invariants

- Wszystkie dane są fikcyjne: adresy w domenach `example.com` i `example.org`, telefony `+1 555 01xx`, adresy IP
  z puli dokumentacyjnej `203.0.113.x`, sekrety, tokeny i klucze z prefiksem `fake` [seed.sql:INSERT].
- Liczby wierszy: `customers` 40, `staff` 25, `orders` 1284, `app_settings` 4, `customer_settings` 10, `api_keys` 12,
  `type_samples` 1 [seed.sql:FROM seq_1_to_N].
- Wiersze są generowane tabelami `seq_1_to_N` silnika Sequence MariaDB [seed.sql:FROM seq_1_to_*].
- UUID-y i daty względne (`UUID()`, `NOW()`, `CURDATE()`) różnią się między instancjami; `type_samples` ma wartości
  stałe [seed.sql:type_samples].

## Side Effects

- `seed.sql` jest montowany tylko do odczytu w `/docker-entrypoint-initdb.d/` i wykonywany przez obraz MariaDB przy
  inicjalizacji pustej bazy [docker-compose.yml:volumes].
- Skrypt zaczyna od `DROP TABLE IF EXISTS` dla wszystkich swoich tabel [seed.sql:DROP TABLE].
- Brak nazwanego wolumenu danych; `docker compose … down -v` usuwa bazę razem z danymi
  [docker-compose.yml:komentarz].

## Verification

- Run: `docker compose -f test-db/docker-compose.yml up -d` i w aplikacji połączenie `127.0.0.1:3399`, baza
  `sql_client_test` („Save and test”).
