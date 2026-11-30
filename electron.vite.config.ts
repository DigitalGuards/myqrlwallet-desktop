import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import { defineConfig } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { networkBuildDefines, rendererServerOrigin } from './src/main/config';

// The network is fixed when the app is built: QRL_NETWORK_PROFILE (testnet by
// default) selects a row of the network table in src/main/config.ts. A profile
// without both identity pins (mainnet before launch) throws here, which stops
// `build`, `build:shell`, `dev` and every `dist*` script.
const networkDefines = networkBuildDefines(process.env['QRL_NETWORK_PROFILE']);

/**
 * electron-vite builds three targets into `out/`:
 *   - main    -> out/main/index.js  + out/main/signer.js  (the utilityProcess)
 *   - preload -> out/preload/index.js  (CJS, sandbox-compatible)
 *   - renderer-> native app surfaces with assets inside each surface directory
 *
 * `build.externalizeDeps` keeps node/native deps (argon2, @theqrl/*, zod) out
 * of the main/preload bundles so they load from node_modules at runtime
 * (and so the native .node files can be asarUnpacked by electron-builder).
 * The renderer is bundled normally (no Node access).
 */
export default defineConfig({
  main: {
    // Keep the image host fixed to the bundled renderer's backend, including
    // staging builds. Launch-time environment changes cannot widen this list.
    define: {
      __QRL_RENDERER_SERVER_ORIGIN__: JSON.stringify(rendererServerOrigin()),
      ...networkDefines,
    },
    build: {
      externalizeDeps: true,
      outDir: 'out/main',
      rollupOptions: {
        // Two main-side entries: the broker and the isolated signer.
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          signer: resolve(__dirname, 'src/signer/index.ts'),
        },
        output: {
          entryFileNames: '[name].js',
        },
      },
    },
  },
  preload: {
    // The wallet preload advertises the build's network (window.qrlWallet.network).
    define: networkDefines,
    build: {
      externalizeDeps: true,
      outDir: 'out/preload',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          // Dedicated preloads for the native unlock + settings windows.
          unlock: resolve(__dirname, 'src/unlock/preload.ts'),
          settings: resolve(__dirname, 'src/settings/preload.ts'),
          storageMigration: resolve(__dirname, 'src/preload/storageMigration.ts'),
        },
        output: {
          // Sandboxed preloads must be CommonJS.
          format: 'cjs',
          entryFileNames: '[name].js',
        },
      },
    },
  },
  // The MAIN wallet renderer is the real myqrlwallet-frontend, built by its own
  // toolchain via scripts/build-renderer.sh into out/renderer (run by
  // `npm run build`). The only renderers electron-vite builds here are the two
  // small, app-owned native windows: unlock (out/unlock) and settings
  // (out/settings). Multi-page build rooted at src/ so each page keeps its
  // directory. Copy the common assets into each surface so every served file
  // stays inside that origin's directory, including realpath containment.
  renderer: {
    root: 'src',
    plugins: [
      react(),
      {
        name: 'native-surface-assets',
        apply: 'build',
        async closeBundle() {
          // A failed renderer build leaves no out/assets: keep the existing
          // surface assets and let the build report its own error.
          if (!existsSync(resolve(__dirname, 'out/assets'))) return;
          for (const surface of ['unlock', 'settings']) {
            const directory = resolve(__dirname, 'out', surface);
            const assetsTarget = resolve(directory, 'assets');
            await rm(assetsTarget, { recursive: true, force: true });
            await cp(resolve(__dirname, 'out/assets'), assetsTarget, {
              recursive: true,
            });
            const html = resolve(directory, 'index.html');
            await writeFile(
              html,
              (await readFile(html, 'utf8')).replaceAll('../assets/', './assets/'),
            );
          }
          await rm(resolve(__dirname, 'out/assets'), { recursive: true, force: true });
        },
      },
    ],
    // Relative base resolves within each app origin.
    base: './',
    build: {
      // This output only ever runs in Electron 44's bundled Chromium 152, so pin
      // the target there: vite 7 changed the default build target (from 'modules'
      // to a broad browser baseline) and the explicit pin avoids that drift.
      target: 'chrome152',
      // Emit every asset as a file. Vite's default inlines assets under 4 kB as
      // `data:` URLs, and these windows run under `default-src 'self'` with no
      // `data:` source for fonts, so an inlined woff2 subset is blocked at load
      // time and the face silently falls back. Keeping assets as files keeps
      // them inside 'self' and leaves the CSP untouched.
      assetsInlineLimit: 0,
      outDir: resolve(__dirname, 'out'),
      // out/ also holds the main + preload bundles built earlier in the same
      // electron-vite run; NEVER let the renderer build empty it.
      emptyOutDir: false,
      rollupOptions: {
        input: {
          unlock: resolve(__dirname, 'src/unlock/index.html'),
          settings: resolve(__dirname, 'src/settings/index.html'),
        },
      },
    },
  },
});
