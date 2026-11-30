import { defineConfig } from 'vite';

export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  // Dwie strony: główne okno i okno połączeń otwierane z traya.
  build: { target: 'es2022', outDir: 'dist', rolldownOptions: { input: { main: 'index.html', connections: 'connections.html' } } },
});
