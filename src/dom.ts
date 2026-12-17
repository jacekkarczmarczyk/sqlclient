type Child = Node | string | number | null | undefined | false;
/** Obsługa zdarzenia z dowolnym typem zdarzenia (np. `MouseEvent`). */
type Handler = (event: never) => unknown;
type Attributes = Record<string, string | number | boolean | Handler | null | undefined>;

/** Tworzy element: atrybuty `on…` jako obsługa zdarzeń, `class` i pozostałe jako atrybuty. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attributes: Attributes = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value === null || value === undefined || value === false) {
      continue;
    }
    if (name.startsWith('on') && typeof value === 'function') {
      element.addEventListener(name.slice(2).toLowerCase(), value as EventListener);
    } else if (name === 'value' && 'value' in element) {
      (element as HTMLInputElement).value = String(value);
    } else if (name === 'checked' && 'checked' in element) {
      (element as HTMLInputElement).checked = Boolean(value);
    } else {
      element.setAttribute(name, value === true ? '' : String(value));
    }
  }
  append(element, ...children);
  return element;
}

export function append(parent: Element, ...children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) {
      continue;
    }
    parent.append(child instanceof Node ? child : String(child));
  }
}

export function clear(element: Element): void {
  element.replaceChildren();
}

export function toast(text: string): void {
  const element = h('div', { class: 'toast' }, text);
  document.body.append(element);
  setTimeout(() => element.remove(), 2600);
}

export async function writeClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = h('textarea', { value: text, style: 'position:fixed;opacity:0' });
    document.body.append(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
}

/** Liczba całkowita z separatorami tysięcy; ułamkowa bez zaokrąglania. */
export function formatNumber(value: number): string {
  return Number.isInteger(value) ? value.toLocaleString('en-US') : String(value);
}

export function formatDuration(milliseconds: number): string {
  return milliseconds < 1000 ? `${milliseconds} ms` : `${(milliseconds / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} s`;
}

/** Rozmiar w B / KB / MB / GB / TB (po 1024); poniżej 10 jednostek z jednym miejscem po przecinku. */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toLocaleString('en-US', { maximumFractionDigits: unit > 0 && value < 10 ? 1 : 0 })} ${units[unit]}`;
}

/** Potwierdzenie w oknie aplikacji (zamiast `confirm()`). */
export function askConfirm(title: string, text: string, confirmLabel: string): Promise<boolean> {
  return new Promise((resolve) => {
    let answered = false;
    const answer = (value: boolean): void => {
      answered = true;
      resolve(value);
      close();
    };
    const close = openDialog(title, h('div', { class: 'body' }, text), h('div', { class: 'foot' },
      h('button', { class: 'btn icon-btn', onclick: () => answer(false) }, icons.close(), 'Cancel'),
      h('button', { class: 'btn danger', onclick: () => answer(true) }, confirmLabel)), { onClose: () => { if (!answered) resolve(false); } });
  });
}

/** Pytanie o tekst w oknie aplikacji (zamiast `prompt()`). */
export function askText(title: string, label: string, initial = ''): Promise<string | null> {
  return new Promise((resolve) => {
    let answered = false;
    const input = h('input', { type: 'text', style: 'width:100%', value: initial });
    const answer = (value: string | null): void => {
      answered = true;
      resolve(value);
      close();
    };
    input.addEventListener('keydown', (event) => { if (event.key === 'Enter') answer(input.value.trim() || null); });
    const close = openDialog(title, h('div', { class: 'body' }, h('div', {}, label), input), h('div', { class: 'foot' },
      h('button', { class: 'btn icon-btn', onclick: () => answer(null) }, icons.close(), 'Cancel'),
      h('button', { class: 'btn primary', onclick: () => answer(input.value.trim() || null) }, 'OK')), { onClose: () => { if (!answered) resolve(null); } });
    input.focus();
    input.select();
  });
}

/** Pozycja menu: ikonka (kolumna stałej szerokości), treść i skrót klawiszowy wyrównany do prawej. */
export interface ContextMenuItem {
  /** Tekst albo element (np. z fragmentem `.mono` dla nazwy tabeli i kolumny). */
  label: string | Node;
  action: () => void;
  disabled?: boolean;
  icon?: Node | string;
  shortcut?: string;
  /** Druga linia pod treścią, szarą czcionką monospace (np. zapytanie, które pozycja uruchomi). */
  detail?: string;
}

/** Ikonka z kodu SVG (stały tekst w kodzie, nie dane z zewnątrz), w kolorze tekstu. */
export function svgIcon(markup: string): HTMLElement {
  const icon = h('span', { class: 'svg-icon' });
  icon.innerHTML = markup;
  return icon;
}

const SVG_START = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';

export const icons = {
  copy: () => svgIcon(`${SVG_START}<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>`),
  table: () => svgIcon(`${SVG_START}<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 10v10"/></svg>`),
  lock: () => svgIcon(`${SVG_START}<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`),
  unlock: () => svgIcon(`${SVG_START}<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.75-1.4"/></svg>`),
  close: () => svgIcon(`${SVG_START}<path d="M6 6l12 12M18 6L6 18"/></svg>`),
  refresh: () => svgIcon(`${SVG_START}<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>`),
  database: () => svgIcon(`${SVG_START}<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"/></svg>`),
  agent: () => svgIcon(`${SVG_START}<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13v1M15 13v1M2 13v3M22 13v3"/><circle cx="12" cy="3" r="1"/></svg>`),
  /** Panel po prawej: wypełniony - otwarty, pusty - schowany. */
  sidePanel: (open: boolean) => svgIcon(open
    ? `${SVG_START}<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/><rect x="15" y="4" width="6" height="16" rx="1" fill="currentColor" stroke="none"/></svg>`
    : `${SVG_START}<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>`),
  history: () => svgIcon(`${SVG_START}<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/></svg>`),
  gear: () => svgIcon(`${SVG_START}<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`),
  folder: () => svgIcon(`${SVG_START}<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`),
  trash: () => svgIcon(`${SVG_START}<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-13M9 7V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3"/></svg>`),
  checkbox: (checked: boolean) => svgIcon(checked
    ? `${SVG_START}<rect x="3" y="3" width="18" height="18" rx="3"/><path d="M7 12l3.5 3.5L17 9"/></svg>`
    : `${SVG_START}<rect x="3" y="3" width="18" height="18" rx="3"/></svg>`),
};

/**
 * Menu kontekstowe w miejscu kliknięcia; `null` w liście to separator. Zamyka się po wyborze, kliknięciu obok albo
 * Escape. Zwraca funkcję podmieniającą pozycje otwartego menu (np. po doładowaniu danych); po zamknięciu nic nie robi.
 */
export function openContextMenu(event: MouseEvent, items: (ContextMenuItem | null)[]): (items: (ContextMenuItem | null)[]) => void {
  event.preventDefault();
  return openMenuAt(event.clientX, event.clientY, items);
}

/** Otwarte menu i element, pod którym je otwarto (null - menu kontekstowe w miejscu kliknięcia). */
let openedMenu: { anchor: HTMLElement | null; close: () => void } | null = null;

/**
 * To samo menu pod elementem (np. strzałką split buttona), wyrównane do jego lewej krawędzi (przy prawym brzegu okna -
 * przesunięte). Ponowny klik w ten sam element zamyka otwarte menu.
 */
export function openMenuBelow(anchor: HTMLElement, items: (ContextMenuItem | null)[]): void {
  if (openedMenu?.anchor === anchor) {
    openedMenu.close();
    return;
  }
  const rect = anchor.getBoundingClientRect();
  openMenuAt(rect.left, rect.bottom + 2, items, anchor);
}

function openMenuAt(x: number, y: number, initialItems: (ContextMenuItem | null)[], anchor: HTMLElement | null = null): (items: (ContextMenuItem | null)[]) => void {
  openedMenu?.close();
  document.querySelectorAll('.context-menu').forEach((menu) => menu.remove());
  const menu = h('div', { class: 'context-menu', style: `left:${x}px;top:${y}px` });
  const close = (): void => {
    menu.remove();
    document.removeEventListener('mousedown', onOutside);
    document.removeEventListener('keydown', onKey);
    if (openedMenu?.close === close) {
      openedMenu = null;
    }
  };
  openedMenu = { anchor, close };
  // Wciśnięcie na elemencie, pod którym jest menu, go nie zamyka - zamknie je klik (openMenuBelow), inaczej menu
  // zamknięte przy wciśnięciu otworzyłoby się od nowa po puszczeniu.
  const onOutside = (outside: MouseEvent): void => {
    const target = outside.target as Node;
    if (!menu.contains(target) && !anchor?.contains(target)) {
      close();
    }
  };
  const onKey = (key: KeyboardEvent): void => {
    if (key.key === 'Escape') {
      close();
    }
  };
  const fill = (items: (ContextMenuItem | null)[]): void => {
    menu.replaceChildren(...items.map((item) => item === null
      ? h('div', { class: 'sep' })
      : h('div', {
        class: item.disabled ? 'item disabled' : 'item',
        onclick: () => {
          if (!item.disabled) {
            close();
            item.action();
          }
        },
      }, h('span', { class: 'icon' }, item.icon ?? null),
        h('span', { class: 'label' }, item.label, item.detail ? h('span', { class: 'detail', title: item.detail }, item.detail) : null),
        h('span', { class: 'shortcut' }, item.shortcut ?? null))));
    // Przy prawym i dolnym brzegu okna menu jest przesuwane, żeby się mieściło.
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    const rect = menu.getBoundingClientRect();
    if (rect.right > window.innerWidth) {
      menu.style.left = `${window.innerWidth - rect.width - 4}px`;
    }
    if (rect.bottom > window.innerHeight) {
      menu.style.top = `${window.innerHeight - rect.height - 4}px`;
    }
  };
  document.body.append(menu);
  fill(initialItems);
  setTimeout(() => {
    document.addEventListener('mousedown', onOutside);
    document.addEventListener('keydown', onKey);
  });
  return (items) => {
    if (menu.isConnected) {
      fill(items);
    }
  };
}

/**
 * Blok tekstu do zaznaczania (np. JSON, treść błędu): klik daje mu fokus, a Ctrl+A zaznacza tylko jego treść, nie
 * całą stronę (numery linii edytora, przyciski, selecty).
 */
export function selectableBlock<T extends HTMLElement>(element: T): T {
  element.tabIndex = 0;
  element.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.code === 'KeyA') {
      event.preventDefault();
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  });
  return element;
}

let restoreFocus: () => void = () => {};

/** Gdzie wraca fokus po zamknięciu ostatniego okna dialogowego (np. do edytora). */
export function setDialogFocusTarget(focus: () => void): void {
  restoreFocus = focus;
}

export interface DialogOptions {
  wide?: boolean;
  onClose?: () => void;
  /** Przed zamknięciem przez Escape, ✕ albo klik obok: `false` zostawia okno (np. pytanie o niezapisane zmiany). */
  confirmClose?: () => boolean | Promise<boolean>;
}

/**
 * Okno dialogowe; zwraca funkcję zamykającą (bez `confirmClose`). Escape dotyczy tylko najwyższego okna. Po zamknięciu
 * ostatniego okna fokus wraca do celu z `setDialogFocusTarget` - nie zostaje na przycisku, który okno otworzył.
 */
export function openDialog(title: Child, body: HTMLElement, footer: HTMLElement | null, options: DialogOptions = {}): () => void {
  const close = (): void => {
    overlay.remove();
    document.removeEventListener('keydown', onKey);
    options.onClose?.();
    if (!document.querySelector('.overlay')) {
      restoreFocus();
    }
  };
  const requestClose = async (): Promise<void> => {
    if (!options.confirmClose || await options.confirmClose()) {
      close();
    }
  };
  const onKey = (event: KeyboardEvent): void => {
    const overlays = document.querySelectorAll('.overlay');
    if (event.key === 'Escape' && overlays[overlays.length - 1] === overlay) {
      void requestClose();
    }
  };
  const overlay = h('div', { class: 'overlay', onmousedown: (event: Event) => { if (event.target === overlay) void requestClose(); } },
    h('div', { class: options.wide ? 'dialog wide' : 'dialog' },
      h('h3', {}, title, h('span', { class: 'spacer' }), h('button', { class: 'btn link', onclick: () => void requestClose() }, '✕')),
      body,
      footer));
  document.body.append(overlay);
  document.addEventListener('keydown', onKey);
  return close;
}
