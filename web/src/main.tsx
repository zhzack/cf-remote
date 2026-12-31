import React from 'react';
import ReactDOM from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';
import { ThemeProvider, Toaster, TooltipProvider } from '@b1uegrey/ui';
import './index.css';
import App from './App';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider defaultTheme="dark" storageKey="b1uegrey_remote_theme">
      <TooltipProvider delayDuration={180}>
        <App />
        <Toaster theme="dark" position="top-right" />
      </TooltipProvider>
    </ThemeProvider>
  </React.StrictMode>
);
