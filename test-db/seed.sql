-- Fikcyjne dane bazy testowej Klienta SQL (prosty sklep): klienci, pracownicy, zamówienia, ustawienia aplikacji
-- z sekretami, klucze API klientów i jeden wiersz z wartościami różnych typów do wyników skalarnych.
DROP TABLE IF EXISTS orders, api_keys, customer_settings, staff, customers, app_settings, type_samples;

CREATE TABLE customers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  uuid CHAR(36) NOT NULL UNIQUE,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NULL,
  phone VARCHAR(30) NULL,
  country CHAR(2) NOT NULL,
  created_on DATETIME NOT NULL
);

CREATE TABLE staff (
  id INT AUTO_INCREMENT PRIMARY KEY,
  uuid CHAR(36) NOT NULL UNIQUE,
  email VARCHAR(255) NOT NULL,
  fullname VARCHAR(255) NOT NULL,
  last_login_ip VARCHAR(45) NULL,
  created_on DATETIME NOT NULL
);

CREATE TABLE orders (
  id INT AUTO_INCREMENT PRIMARY KEY,
  uuid CHAR(36) NOT NULL UNIQUE,
  customer_id INT NOT NULL,
  handled_by INT NULL,
  status ENUM('NEW', 'PAID', 'SHIPPED', 'CANCELLED') NOT NULL,
  total_amount INT NOT NULL,
  paid_amount DECIMAL(12, 2) NOT NULL,
  order_date DATE NOT NULL,
  note TEXT NULL,
  KEY orders_order_date (order_date),
  CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES customers (id),
  CONSTRAINT orders_staff FOREIGN KEY (handled_by) REFERENCES staff (id)
);

CREATE TABLE app_settings (
  setting_key VARCHAR(100) PRIMARY KEY,
  setting_value TEXT NOT NULL
);

CREATE TABLE customer_settings (
  customer_id INT NOT NULL,
  setting_key VARCHAR(100) NOT NULL,
  setting_value TEXT NOT NULL,
  PRIMARY KEY (customer_id, setting_key),
  CONSTRAINT customer_settings_customer FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE
);

CREATE TABLE api_keys (
  customer_id INT NOT NULL,
  api_key TEXT NOT NULL,
  UNIQUE KEY api_keys_customer (customer_id),
  CONSTRAINT api_keys_customer FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE
);

CREATE TABLE type_samples (
  id INT PRIMARY KEY,
  text_value VARCHAR(100) NOT NULL,
  text_null VARCHAR(100) NULL,
  int_value BIGINT UNSIGNED NOT NULL,
  decimal_value DECIMAL(12, 2) NOT NULL,
  float_value DOUBLE NOT NULL,
  date_value DATE NOT NULL,
  datetime_value DATETIME NOT NULL,
  time_value TIME NOT NULL,
  blob_value BLOB NOT NULL,
  json_value JSON NOT NULL,
  enum_value ENUM('ACTIVE', 'SUSPENDED') NOT NULL,
  bool_value TINYINT(1) NOT NULL,
  string_null_literal VARCHAR(10) NOT NULL,
  long_text TEXT NULL
);

INSERT INTO customers (uuid, name, email, phone, country, created_on)
SELECT UUID(), CONCAT('Example Customer ', seq), CONCAT('customer', seq, '@example.com'), CONCAT('+1 555 01', LPAD(seq, 2, '0')),
  ELT(1 + seq % 4, 'US', 'GB', 'DE', 'FR'), NOW() - INTERVAL seq DAY
FROM seq_1_to_40;

INSERT INTO staff (uuid, email, fullname, last_login_ip, created_on)
SELECT UUID(), CONCAT('john.doe', seq, '@example.org'), CONCAT('John Doe ', seq), CONCAT('203.0.113.', seq), NOW() - INTERVAL seq DAY
FROM seq_1_to_25;

INSERT INTO orders (uuid, customer_id, handled_by, status, total_amount, paid_amount, order_date, note)
SELECT UUID(), 1 + seq % 40, IF(seq % 9 = 0, NULL, 1 + seq % 25),
  ELT(1 + seq % 4, 'NEW', 'PAID', 'SHIPPED', 'CANCELLED'),
  (seq * 4919) % 700000, ROUND(((seq * 4919) % 700000) / 100 * (seq % 2), 2),
  CURDATE() - INTERVAL (seq % 90) DAY,
  IF(seq % 5 = 0, CONCAT('Order note ', seq, ' - call the customer before shipping'), NULL)
FROM seq_1_to_1284;

INSERT INTO app_settings (setting_key, setting_value) VALUES
  ('theme', '"DARK"'),
  ('maintenance_mode', '0'),
  ('smtp_password', 'fake-secret-value-123'),
  ('payment_api_token', 'tok_fake_abcdef0123456789');

INSERT INTO customer_settings (customer_id, setting_key, setting_value)
SELECT seq, 'currency', '"USD"' FROM seq_1_to_5
UNION ALL
SELECT seq, 'webhook_secret', CONCAT('fake-webhook-secret-', seq) FROM seq_1_to_5;

INSERT INTO api_keys (customer_id, api_key)
SELECT seq, CONCAT('fake-api-key-', seq, '-0000') FROM seq_1_to_12;

INSERT INTO type_samples VALUES (
  1, 'Example value', NULL, 1234567, 12345.67, 3.14159, '2026-11-28', '2026-11-28 17:45:12', '08:30:00',
  UNHEX('89504E470D0A1A0A0000000D49484452'), '{"mode": "PRODUCTION", "retries": 3}', 'ACTIVE', 1, 'NULL',
  CONCAT(
    'Sample note for testing collapsing of long values. ', REPEAT('Lorem ipsum dolor sit amet, consectetur adipiscing elit. ', 6),
    '\nSecond line: ', REPEAT('sed do eiusmod tempor incididunt ut labore. ', 4),
    '\nThird line: the end.'
  )
);
