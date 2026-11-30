import { listen } from '@tauri-apps/api/event';
import { api, errorText, UpdateCheck } from './api';
import { h, openDialog, toast } from './dom';

/** Automatyczne sprawdzanie co godzinę - backend i tak pyta GitHuba najwyżej raz na dobę (wynik zapisany). */
const CHECK_EVERY_MS = 60 * 60 * 1000;

/** Pasek nowej wersji na dole okna (dodawany w `startUpdates`). */
const bar = h('div', { class: 'update-bar', style: 'display:none' });

/**
 * Sprawdzenie aktualizacji: nowsza wersja - pasek; `manual` („Check for updates” w trayu i w menu Configuration) -
 * zawsze z GitHuba, także wersja ukryta przez Hide, i komunikat, gdy to najnowsza wersja albo sprawdzenie się nie udało.
 */
export async function checkForUpdates(manual: boolean): Promise<void> {
  const showBar = (check: UpdateCheck): void => {
    const version = check.latest ?? '';
    const install: HTMLButtonElement = h('button', {
      class: 'btn primary',
      onclick: async () => {
        install.disabled = true;
        install.textContent = 'Downloading…';
        try {
          await api.installUpdate();
        } catch (error) {
          install.disabled = false;
          install.textContent = 'Install and restart';
          toast(`Update failed: ${errorText(error)}`);
        }
      },
    }, 'Install and restart');
    const hide = h('button', {
      class: 'btn',
      title: 'Do not show this version again (Check for updates shows it anyway)',
      onclick: () => {
        bar.style.display = 'none';
        void api.dismissUpdate(version);
      },
    }, 'Hide');
    bar.replaceChildren(h('span', {}, `SQL Client ${version} is available (you have ${check.current}).`), h('span', { class: 'spacer' }), install, hide);
    bar.style.display = '';
  };

  try {
    const result = await api.checkUpdate(manual);
    if (result.available) {
      showBar(result);
    } else if (manual) {
      toast(`You have the latest version (${result.current}).`);
    }
  } catch (error) {
    // Automatyczne sprawdzenie bez sieci - po cichu; ręczne mówi, co poszło nie tak.
    if (manual) {
      toast(`Cannot check for updates: ${errorText(error)}`);
    }
  }
}

/**
 * Aktualizacje (src-tauri/src/update.rs): pasek na dole okna, automatyczne sprawdzanie (backend pomija je, gdy jest
 * wyłączone w menu Configuration), „Check for updates” z traya; po aktualizacji - notatki wydania w dialogu.
 */
export async function startUpdates(app: HTMLElement): Promise<void> {
  app.append(bar);
  await listen('check-updates', () => void checkForUpdates(true));
  void checkForUpdates(false);
  setInterval(() => void checkForUpdates(false), CHECK_EVERY_MS);

  const notes = await api.updateNotes().catch(() => null);
  if (notes) {
    const body = h('div', { class: 'body' }, h('div', { class: 'release-notes' }, notes.notes || 'No release notes.'));
    openDialog(`SQL Client ${notes.version}: what's new`, body, null);
  }
}
