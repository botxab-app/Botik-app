import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { defineConfig, type Plugin } from 'vite';

const ALLOWED_AISTUDIO_ASSETS = new Set([
  'botik_white_28c929b8.png',
  'ico_botik_6d015371.png',
]);

function pruneUnusedAiStudioAssetsPlugin(): Plugin {
  return {
    name: 'prune-unused-aistudio-assets',
    apply: 'build',
    closeBundle() {
      const targetDir = path.resolve(__dirname, 'dist', 'assets', 'aistudio');
      if (!fs.existsSync(targetDir)) return;
      for (const entry of fs.readdirSync(targetDir)) {
        if (!ALLOWED_AISTUDIO_ASSETS.has(entry)) {
          fs.rmSync(path.join(targetDir, entry), { recursive: true, force: true });
        }
      }
    },
  };
}

function disableHmrClientConnectPlugin(): Plugin {
  return {
    name: 'disable-hmr-client-connect',
    enforce: 'post',
    apply: 'serve',
    transform(code, id) {
      if (
        id.endsWith('/vite/dist/client/client.mjs') ||
        id.endsWith('\\vite\\dist\\client\\client.mjs')
      ) {
        return code.replace(
          'transport.connect(createHMRHandler(handleMessage));',
          '/* HMR WebSocket connection disabled via DISABLE_HMR=true */'
        );
      }
    },
  };
}

export default defineConfig(() => {
  const hmrDisabled = process.env.DISABLE_HMR === 'true';

  return {
    plugins: [
      react(),
      tailwindcss(),
      pruneUnusedAiStudioAssetsPlugin(),
      ...(hmrDisabled ? [disableHmrClientConnectPlugin()] : []),
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      allowedHosts: true as const,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      ...(hmrDisabled ? { ws: false as const } : {}),
      hmr: !hmrDisabled,
      watch: hmrDisabled ? null : {},
    },
    build: {
      sourcemap: false,
      chunkSizeWarningLimit: 3000,
    },
  };
});

