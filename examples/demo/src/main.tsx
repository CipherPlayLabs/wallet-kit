import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { LanesDemo } from './Lanes';
import { NeedDemo } from './Need';
import { setPeerMode } from './federation';
import '@paralith/wallet-kit/style.css';
import '@paralith/wallet-kit/gas-style.css';
import './demo.css';

// `#lanes`: the gas flow on a pretend PUSD federation (federation.ts, which only answers .sim hosts).
// `#need`: declare -> offer -> move on the same federation; `#need-hw` runs it on the high-water peer protocol.
const hash = window.location.hash;
if (hash === '#need-hw') setPeerMode('highwater');
const page = hash === '#lanes' ? <LanesDemo /> : hash === '#need' || hash === '#need-hw' ? <NeedDemo /> : <App />;
createRoot(document.getElementById('root')!).render(<StrictMode>{page}</StrictMode>);
