import { defineConfig } from 'electron-vite'

// Три части приложения: основной процесс (запускает агентов), preload (безопасный мост) и окно (интерфейс)
export default defineConfig({
  main: {},
  preload: {},
  renderer: {}
})
