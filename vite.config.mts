import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import electron from "vite-plugin-electron/simple";
import { thirdPartyNotices } from "./scripts/licenses.mjs";

/** A strict Content-Security-Policy for the packaged page. Dev keeps Vite's inline HMR scripts working. */
function contentSecurityPolicy(): Plugin {
  const policy = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob: vf-viewer:",
    "media-src 'self' data: blob: vf-viewer:",
    "connect-src 'self' vf-viewer:",
    "frame-src 'self' vf-viewer:",
    "object-src 'none'",
    "base-uri 'none'",
  ].join("; ");
  return {
    name: "vibeforge-csp",
    apply: "build",
    transformIndexHtml: () => [{ tag: "meta", attrs: { "http-equiv": "Content-Security-Policy", content: policy }, injectTo: "head-prepend" }],
  };
}

/** The licences of everything bundled, beside the page they ship with (dist/THIRD-PARTY-LICENSES.txt). */
function thirdPartyLicenses(): Plugin {
  return {
    name: "vibeforge-licenses",
    apply: "build",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "THIRD-PARTY-LICENSES.txt", source: thirdPartyNotices(process.cwd()) });
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [
    react(),
    contentSecurityPolicy(),
    thirdPartyLicenses(),
    electron({
      main: {
        entry: "electron/main.ts",
        // VIBEFORGE_PROFILE gives `npm start` its own Electron profile, which holds the one-copy lock, so a
        // dev copy can run beside an installed VibeForge (CONTRIBUTING.md). Unset, Electron starts as before.
        onstart: async ({ startup }) => {
          const profile = process.env.VIBEFORGE_PROFILE;
          await startup([".", "--no-sandbox", ...(profile ? [`--user-data-dir=${profile}`] : [])]);
        },
        // Every `node:` import stays external. The plugin only knows the built-ins of the Node doing
        // the build, and Node 22 doesn't list node:sqlite, so building there would bundle a stub.
        vite: { build: { rolldownOptions: { external: [/^node:/] } } },
      },
      preload: { input: "electron/preload.ts" },
    }),
  ],
  build: {
    emptyOutDir: true,
    chunkSizeWarningLimit: 2500,
  },
});
