import './noEval.ts';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/tokens.css';
import './styles/primitives.css';
import './styles/app.css';
import './styles/timeline.css';
import './styles/modals.css';
import './styles/inspector.css';
import './styles/canvas.css';
// After the styles above, because the pages bring their own, which build on some of them.
import { App } from './App.tsx';

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
