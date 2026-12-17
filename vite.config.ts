import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "path";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      // injectManifest strategy lets us ship a custom service worker (src/sw.ts)
      // that handles POST /share — the Share Target API requires intercepting
      // the incoming form POST in the SW because static hosts can't receive it.
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      registerType: "autoUpdate",
      includeAssets: ["favicon.svg"],
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,ico,png,svg,woff,woff2}"],
      },
      manifest: {
        name: "Butterfly Drop",
        short_name: "Butterfly Drop",
        description: "Let your files fly - Fast, private, peer-to-peer file sharing",
        theme_color: "#3b82f6",
        background_color: "#0a0a0a",
        display: "standalone",
        orientation: "any",
        scope: "/",
        start_url: "/",
        // ── Share Target API ────────────────────────────────────────────────
        // Lets the installed PWA appear in the OS share sheet (iOS/Android).
        // When the user shares files to Butterfly Drop, the browser POSTs them
        // to /share — intercepted by our service worker, stashed in IndexedDB,
        // then App.tsx picks them up on load via /?share=1.
        share_target: {
          action: "/share",
          method: "POST",
          enctype: "multipart/form-data",
          params: {
            title: "title",
            text: "text",
            url: "url",
            files: [
              {
                name: "files",
                // iOS Safari 16.4+ requires explicit MIME types / extensions
                // and silently refuses to show the app in the share sheet if
                // only wildcards are listed. Cover the common file kinds users
                // actually share; Android Chrome treats this as a hint only.
                accept: [
                  "image/*",
                  "video/*",
                  "audio/*",
                  "application/pdf",
                  "application/zip",
                  "application/octet-stream",
                  "text/*",
                  ".jpg",
                  ".jpeg",
                  ".png",
                  ".gif",
                  ".webp",
                  ".heic",
                  ".mp4",
                  ".mov",
                  ".mp3",
                  ".pdf",
                  ".zip",
                  ".txt",
                ],
              },
            ],
          },
        },
        icons: [
          {
            src: "favicon.svg",
            sizes: "any",
            type: "image/svg+xml",
            purpose: "any",
          },
          {
            src: "pwa-192x192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "pwa-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "pwa-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    host: "0.0.0.0", // Listen on all network interfaces
    port: 5173,
    strictPort: false,
    hmr: {
      host: "localhost", // HMR host for better compatibility
    },
  },
});
