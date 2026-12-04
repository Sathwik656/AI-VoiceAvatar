import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { liveAvatarDevApi } from './vite.devApi.ts'

// https://vite.dev/config/
export default defineConfig({
  // liveAvatarDevApi only runs in `vite` (dev); Vercel serves /api in production.
  plugins: [react(), tailwindcss(), liveAvatarDevApi()],
  // The SDK is loaded with a dynamic import on "Start Avatar". Pre-bundling it up
  // front stops Vite from re-optimising and reloading the page on that first click.
  optimizeDeps: { include: ['@heygen/liveavatar-web-sdk'] },
})
