// Osobne okno z samą konfiguracją połączeń (Connections… w menu traya). Zmiana połączeń wysyła `connections-changed`,
// żeby główne okno wczytało je od nowa; zamknięcie (Escape) zamyka okno.
import { emit } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { errorText } from './api';
import { openConnectionsDialog } from './dialogs';
import { toast } from './dom';

openConnectionsDialog(() => void emit('connections-changed'), () => void getCurrentWindow().close())
  .catch((error: unknown) => toast(errorText(error)));
