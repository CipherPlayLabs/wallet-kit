/**
 * @paralith/wallet-kit/gas -- the `~gas-ledger@1.0` client, without React.
 *
 * Reads (prices, an account, actions left), the deposit and grant messages
 * (each takes your `send`), and the two window events a transport and the
 * wallet button share: GAS_REQUIRED_EVENT (a write was refused with 402) and
 * GAS_CHANGED_EVENT (a deposit landed).
 */
export * from './gas/client/gas.mjs';
export * from './gas/client/lanes.mjs';
export {
  READ_GRANT_LOW, READ_GRANT_RETRY_MS, READ_GRANT_UNITS, READ_KEY_TTL_MS, createReadSigner, matchesFreeRead, newReadKey, readNeedsSignature, signReadHeaders,
} from './gas/client/read-signer.mjs';
export type { FreeRead, ReadSigner } from './gas/client/read-signer.mjs';
export {
  LOW, formatUnits, meterState, parseUnits, parseWallets, payToken, pusdToken, toPusdUnits, writesFor, writesPerDollar,
} from './gas/client/gas-view.mjs';
