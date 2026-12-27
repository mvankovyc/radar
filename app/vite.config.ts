import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { defineConfig, type Plugin } from 'vitest/config';

/**
 * Content-Security-Policy for the built app only (the dev server injects inline scripts). Scripts
 * only from the app itself; network only to the GitHub API; inline styles allowed for the table
 * alignment the report renderer writes (all report text is escaped before it becomes markup).
 */
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src https://api.github.com",
  "manifest-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function csp(): Plugin {
  return {
    name: 'radar-csp',
    apply: 'build',
    transformIndexHtml: (html) => html.replace('<meta charset="utf-8">', `<meta charset="utf-8">\n    <meta http-equiv="Content-Security-Policy" content="${CSP}">`),
  };
}

export default defineConfig({
  // GitHub Pages serves the app from /<repository>/.
  base: process.env['RADAR_APP_BASE'] ?? '/radar/',
  resolve: { dedupe: ['zod'] },
  server: { fs: { allow: ['..'] } },
  plugins: [
    react(),
    csp(),
    VitePWA({
      registerType: 'autoUpdate',
      manifest: {
        name: 'Research Radar',
        short_name: 'Radar',
        description: 'AI engineering research reports, offline',
        lang: 'en',
        display: 'standalone',
        background_color: '#f7f7f5',
        theme_color: '#f7f7f5',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: { globPatterns: ['**/*.{js,css,html,svg,png}'] },
    }),
  ],
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
});
