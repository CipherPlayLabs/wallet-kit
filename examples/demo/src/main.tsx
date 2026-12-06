import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { LanesDemo } from './Lanes';
import '@paralith/wallet-kit/style.css';
import '@paralith/wallet-kit/gas-style.css';
import './demo.css';

// `#lanes`: the gas flow on a pretend PUSD federation (federation.ts, which only answers .sim hosts).
const lanes = window.location.hash === '#lanes';
createRoot(document.getElementById('root')!).render(<StrictMode>{lanes ? <LanesDemo /> : <App />}</StrictMode>);
