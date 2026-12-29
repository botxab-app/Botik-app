import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, type Plugin } from 'vite';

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

