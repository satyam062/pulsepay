import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const api = 'http://localhost:3000';
export default defineConfig({
  plugins: [react()],
  server: { proxy: Object.fromEntries(['/tenants', '/payout-batches', '/webhooks', '/mock-webhook', '/stress', '/system'].map((p) => [p, api])) },
});
