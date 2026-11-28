import { format } from 'sql-formatter';

/** Formatuje SQL (dialekt MariaDB, słowa kluczowe, funkcje i typy wielkimi literami, wcięcie 2 spacje). Rzuca wyjątek przy błędzie składni. */
export function formatSql(sql: string): string {
  return format(sql, { language: 'mariadb', keywordCase: 'upper', functionCase: 'upper', dataTypeCase: 'upper', tabWidth: 2, linesBetweenQueries: 1 });
}
