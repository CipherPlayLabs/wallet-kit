import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// The demo runs the kit's own source, so it always shows this checkout.
const src = fileURLToPath(new URL('../../src/', import.meta.url));
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: /^@paralith\/wallet-kit\/style\.css$/, replacement: `${src}wallet-kit.css` },
      { find: /^@paralith\/wallet-kit\/gas-style\.css$/, replacement: `${src}gas/gas.css` },
      { find: /^@paralith\/wallet-kit\/lanes$/, replacement: `${src}lanes.ts` },
      { find: /^@paralith\/wallet-kit$/, replacement: `${src}index.ts` },
    ],
    dedupe: ['react', 'react-dom'],
  },
  server: { port: 5199 },
});
