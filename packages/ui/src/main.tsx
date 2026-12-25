import './noEval.ts';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import './styles/tokens.css';
import './styles/primitives.css';
import './styles/app.css';
import './styles/timeline.css';
import './styles/modals.css';
import './styles/inspector.css';
import './styles/canvas.css';
// After the styles of today, because its own build on some of them.
import { next } from './components/session/Next.tsx';

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <StrictMode>
      <App next={next} />
    </StrictMode>,
  );
