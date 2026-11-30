import { listen } from '@tauri-apps/api/event';
import { api, errorText, UpdateCheck } from './api';
import { h, openDialog, toast } from './dom';

/** Automatyczne sprawdzanie co godzinę - backend i tak pyta GitHuba najwyżej raz na dobę (wynik zapisany). */
const CHECK_EVERY_MS = 60 * 60 * 1000;

/**
 * Aktualizacje (src-tauri/src/update.rs): pasek na dole okna, gdy jest nowsza wersja; „Check for updates” z traya
 * sprawdza od razu i mówi też, że to najnowsza wersja; po aktualizacji - notatki wydania w dialogu.
 */
export async function startUpdates(app: HTMLElement): Promise<void> {
  const bar = h('div', { class: 'update-bar', style: 'display:none' });
  app.append(bar);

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
      title: 'Do not show this version again (Check for updates in the tray shows it anyway)',
      onclick: () => {
        bar.style.display = 'none';
        void api.dismissUpdate(version);
      },
    }, 'Hide');
    bar.replaceChildren(h('span', {}, `SQL Client ${version} is available (you have ${check.current}).`), h('span', { class: 'spacer' }), install, hide);
    bar.style.display = '';
  };

  const check = async (manual: boolean): Promise<void> => {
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
  };

  await listen('check-updates', () => void check(true));
  void check(false);
  setInterval(() => void check(false), CHECK_EVERY_MS);

  const notes = await api.updateNotes().catch(() => null);
  if (notes) {
    const body = h('div', { class: 'body' }, h('div', { class: 'release-notes' }, notes.notes || 'No release notes.'));
    openDialog(`SQL Client ${notes.version}: what's new`, body, null);
  }
}
