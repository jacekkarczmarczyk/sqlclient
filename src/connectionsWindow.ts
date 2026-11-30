// Osobne okno z samą konfiguracją połączeń (Connections… w menu traya). Zmiana połączeń wysyła `connections-changed`,
// żeby główne okno wczytało je od nowa; `connections-updated` (przełącznik MCP w głównym oknie) odświeża to okno.
// Zamknięcie okna (X Windows) przechodzi przez to samo pytanie o niezapisane zmiany co Close; zamknięty dialog
// niszczy okno (`destroy`, bez ponownego `close-requested`).
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { errorText } from './api';
import { openConnectionsDialog } from './dialogs';
import { toast } from './dom';

const appWindow = getCurrentWindow();

openConnectionsDialog(() => void emit('connections-changed'), () => void appWindow.destroy())
  .then(async (dialog) => {
    await listen('connections-updated', () => void dialog.refresh());
    await appWindow.onCloseRequested((event) => {
      event.preventDefault();
      void dialog.requestClose();
    });
  })
  .catch((error: unknown) => toast(errorText(error)));
