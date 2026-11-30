// Osobne okno z samą konfiguracją połączeń (Connections… w menu traya). Zmiana połączeń wysyła `connections-changed`,
// żeby główne okno wczytało je od nowa; `connections-updated` (przełącznik MCP w głównym oknie) odświeża to okno;
// zamknięcie (Escape) zamyka okno.
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { errorText } from './api';
import { openConnectionsDialog } from './dialogs';
import { toast } from './dom';

openConnectionsDialog(() => void emit('connections-changed'), () => void getCurrentWindow().close())
  .then((refresh) => listen('connections-updated', () => void refresh()))
  .catch((error: unknown) => toast(errorText(error)));
