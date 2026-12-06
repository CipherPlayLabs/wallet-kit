import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { index: 'src/index.ts', gas: 'src/gas.ts', lanes: 'src/lanes.ts', 'ao-wallet': 'src/ao-wallet.ts' },
  format: ['esm'],
  dts: true,
  splitting: true,
  sourcemap: true,
  clean: true,
  target: 'es2022',
  external: ['react', 'react-dom', '@dha-team/arbundles'],
});
