// One stylesheet for the package: the wallet control, then the gas dialog.
import { readFileSync, writeFileSync } from 'node:fs';

const parts = ['src/wallet-kit.css', 'src/gas/gas.css'].map((f) => readFileSync(f, 'utf8').trimEnd());
writeFileSync('dist/style.css', `${parts.join('\n\n')}\n`);
