import { h, selectableBlock } from './dom';
import { ESTIMATE_OFF_FACTOR, Plan, PlanStep } from './plan';

/** Ocena typu dostępu: pełny skan tabeli - zły, pełny skan indeksu - do uwagi, reszta to wyszukiwanie po kluczu. */
function accessLevel(accessType: string): 'bad' | 'warn' | 'good' {
  return accessType === 'ALL' ? 'bad' : accessType === 'index' ? 'warn' : 'good';
}

function count(value: number | null): string {
  return value === null ? '-' : Math.round(value).toLocaleString('en-US');
}

function milliseconds(value: number | null): string {
  return value === null ? '-' : `${value < 10 ? value.toFixed(1) : Math.round(value).toLocaleString('en-US')} ms`;
}

function estimateOff(step: PlanStep): boolean {
  if (!step.rows || step.realRows === null || step.realRows === 0) {
    return false;
  }
  const ratio = step.realRows / step.rows;
  return ratio >= ESTIMATE_OFF_FACTOR || ratio <= 1 / ESTIMATE_OFF_FACTOR;
}

function row(plan: Plan, step: PlanStep, maxRows: number): HTMLElement {
  const name = step.table !== null
    ? h('span', {}, h('b', {}, step.table))
    : h('span', { class: 'plan-operation' }, step.kind, step.detail ? h('span', { class: 'muted' }, ` · ${step.detail}`) : null);
  const level = step.accessType ? accessLevel(step.accessType) : null;
  const rowsCell = plan.analyzed && step.table !== null
    ? h('span', { class: 'n' }, h('span', { class: 'muted' }, count(step.rows)), ' → ', h('span', { class: estimateOff(step) ? 'warn-text' : 'num' }, count(step.realRows)))
    : h('span', { class: 'n num' }, step.table !== null ? count(step.rows) : step.realRows !== null ? count(step.realRows) : '');
  const share = plan.analyzed
    ? (plan.totalMs && step.timeMs !== null ? step.timeMs / plan.totalMs : null)
    : (step.table !== null && step.rows !== null && maxRows > 0 ? step.rows / maxRows : null);
  const barLevel = level ?? 'warn';
  return h('div', { class: level === 'bad' ? 'plan-row bad' : 'plan-row' },
    h('span', { style: `padding-left:${step.depth * 14}px`, title: step.table ?? `${step.kind}${step.detail ? ` · ${step.detail}` : ''}` }, step.depth > 0 ? '└ ' : '', name),
    h('span', {}, step.accessType ? h('span', { class: `plan-badge ${level}` }, step.accessType === 'ALL' ? 'ALL · full scan' : step.accessType) : null),
    h('span', { class: 'mono' }, step.key ?? (step.table !== null ? '-' : '')),
    rowsCell,
    h('span', { class: 'n mono' }, plan.analyzed ? milliseconds(step.timeMs) : step.filtered !== null ? `${Math.round(step.filtered)}%` : ''),
    h('span', { class: 'plan-share' },
      share !== null ? h('span', { class: `plan-bar ${barLevel}`, style: `width:${Math.max(1, Math.round(share * 100))}%` }) : null,
      h('span', { class: 'muted' }, [
        share !== null && plan.analyzed ? `${Math.round(share * 100)}%` : '',
        estimateOff(step) ? `estimate ${Math.round(Math.max(step.realRows! / step.rows!, step.rows! / step.realRows!))}× off` : '',
        step.condition ? `where: ${step.condition}` : '',
      ].filter(Boolean).join(' · '))));
}

const JSON_TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** JSON z kolorowaniem składni: klucze, napisy, liczby, true/false/null; tekst wstawiany jako węzły tekstowe. */
export function renderJson(json: string): HTMLElement {
  const pre = selectableBlock(h('pre', { class: 'plan-json' }));
  let last = 0;
  for (const match of json.matchAll(JSON_TOKEN)) {
    const index = match.index ?? 0;
    pre.append(json.slice(last, index));
    if (match[1] !== undefined) {
      pre.append(h('span', { class: match[2] !== undefined ? 'json-key' : 'json-string' }, match[1]));
      if (match[2] !== undefined) {
        pre.append(match[2]);
      }
    } else {
      pre.append(h('span', { class: match[3] !== undefined ? 'json-literal' : 'json-number' }, match[0]));
    }
    last = index + match[0].length;
  }
  pre.append(json.slice(last));
  return pre;
}

/** Widok planu: drzewo kroków (wiersze, czas, pasek udziału) i panel wniosków. */
export function renderPlan(plan: Plan): HTMLElement {
  const maxRows = Math.max(0, ...plan.steps.map((step) => step.rows ?? 0));
  const header = h('div', { class: 'plan-row plan-head' },
    h('span', {}, 'Step'), h('span', {}, 'Access'), h('span', {}, 'Key'),
    h('span', { class: 'n' }, plan.analyzed ? 'Rows est. → real' : 'Rows (est.)'),
    h('span', { class: 'n' }, plan.analyzed ? 'Time' : 'Filtered'),
    h('span', {}, plan.analyzed ? 'Share of total time' : 'Share of estimated rows'));
  const findings = h('div', { class: 'plan-findings' },
    h('div', { class: 'plan-findings-title' }, 'Findings'),
    ...plan.findings.map((finding) => h('div', { class: `plan-finding ${finding.level}` }, h('b', {}, finding.title), h('span', {}, finding.text))),
    plan.findings.length === 0 ? h('div', { class: 'muted' }, 'Nothing stands out.') : null,
    h('div', { class: 'kbd' }, plan.analyzed ? 'Real rows and time from ANALYZE FORMAT=JSON. An estimate off by 5× or more is amber.' : 'Estimates come from table statistics. ANALYZE runs the query and shows real rows and time.'));
  return h('div', { class: 'plan' },
    h('div', { class: 'plan-steps' }, header, ...plan.steps.map((step) => row(plan, step, maxRows))),
    findings);
}
