import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { openRadarDb } from './data/db.ts';
import './styles.css';

const root = document.getElementById('root');
if (root !== null) {
  createRoot(root).render(<StrictMode><App db={openRadarDb()} /></StrictMode>);
}
