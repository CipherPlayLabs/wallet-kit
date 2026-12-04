import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import '@paralith/wallet-kit/style.css';
import '@paralith/wallet-kit/gas-style.css';
import './demo.css';

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
