import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiPort = env.PORT || '3001'

  return {
    plugins: [react()],
    server: {
      watch: {
        ignored: ['**/documents/**'],
      },
      proxy: {
        '/api': `http://127.0.0.1:${apiPort}`,
      },
    },
  }
})
