import { api, errorText, InstallerInfo } from './api';
import { h } from './dom';

/**
 * Strona instalatora: pobrany program uruchomiony spoza katalogu instalacji pokazuje w małym oknie
 * wybory i „Install” albo „Run without installing” (wtedy okno staje się zwykłym oknem programu i startuje `onSkip`).
 */
export function showInstaller(app: HTMLElement, info: InstallerInfo, onSkip: () => void): void {
  const checkbox = (label: string, checked: boolean): [HTMLElement, HTMLInputElement] => {
    const input: HTMLInputElement = h('input', { type: 'checkbox', checked });
    return [h('label', { class: 'installer-check' }, input, h('span', {}, label)), input];
  };
  const [startMenuRow, startMenu] = checkbox('Start menu shortcut', true);
  const [desktopRow, desktop] = checkbox('Desktop shortcut', false);
  const [associateRow, associate] = checkbox('Open .sql files in SQL Client', true);
  const error = h('p', { class: 'installer-error', style: 'display:none' });
  const buttons: HTMLButtonElement[] = [];
  const setBusy = (busy: boolean): void => buttons.forEach((button) => { button.disabled = busy; });
  const install: HTMLButtonElement = h('button', {
    class: 'btn primary',
    onclick: async () => {
      setBusy(true);
      error.style.display = 'none';
      install.replaceChildren(h('span', { class: 'spinner' }), 'Installing…');
      try {
        await api.installApp({ startMenu: startMenu.checked, desktop: desktop.checked, associate: associate.checked });
      } catch (failure) {
        error.textContent = `Installation failed: ${errorText(failure)}`;
        error.style.display = '';
        install.replaceChildren('Install');
        setBusy(false);
        fit();
      }
    },
  }, 'Install');
  const skip: HTMLButtonElement = h('button', {
    class: 'btn',
    onclick: async () => {
      setBusy(true);
      try {
        await api.installerSkip();
        card.remove();
        onSkip();
      } catch (failure) {
        error.textContent = errorText(failure);
        error.style.display = '';
        setBusy(false);
        fit();
      }
    },
  }, 'Run without installing');
  buttons.push(install, skip);
  const card = h('div', { class: 'installer-card' },
    h('h1', {}, 'Install SQL Client'),
    h('p', { class: 'installer-intro' }, `SQL Client will be installed for your account only, in ${info.directory}. Administrator rights are not needed.`),
    startMenuRow,
    desktopRow,
    associateRow,
    h('p', { class: 'installer-hint installer-indent' }, 'After installation Settings → Default apps opens: Windows lets only you choose the default program, not the installer.'),
    h('p', { class: 'installer-hint' }, 'An entry in Settings → Apps lets you uninstall it. Connections, settings and saved passwords are kept on uninstall.'),
    error,
    h('div', { class: 'installer-buttons' }, install, skip));
  // Okno dopasowuje wysokość do strony (przy błędzie strona rośnie).
  const fit = (): void => { requestAnimationFrame(() => void api.installerFit(card.offsetHeight)); };
  app.append(card);
  fit();
}
