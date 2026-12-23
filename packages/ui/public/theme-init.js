(() => {
  try {
    const root = document.documentElement;
    const theme = localStorage.getItem('salidium.theme');
    if (theme === 'light' || theme === 'dark') {
      root.dataset.theme = theme;
    } else {
      delete root.dataset.theme;
    }
    const raw = localStorage.getItem('salidium.appearance.v1');
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return;
    if (parsed.surface === 'paper' || parsed.surface === 'slate') {
      root.dataset.surface = parsed.surface;
    } else {
      delete root.dataset.surface;
    }
    if (
      parsed.accent === 'ember' ||
      parsed.accent === 'emerald' ||
      parsed.accent === 'cobalt' ||
      parsed.accent === 'plum' ||
      parsed.accent === 'graphite'
    ) {
      root.dataset.accent = parsed.accent;
    } else {
      delete root.dataset.accent;
    }
    if (parsed.expression === 'minimal' || parsed.expression === 'vivid') {
      root.dataset.expression = parsed.expression;
    } else {
      delete root.dataset.expression;
    }
    if (parsed.density === 'compact' || parsed.density === 'spacious') {
      root.dataset.density = parsed.density;
    } else {
      delete root.dataset.density;
    }
    if (parsed.contrast === 'high') {
      root.dataset.contrast = 'high';
    } else {
      delete root.dataset.contrast;
    }
  } catch (_err) {
    // Ignore storage or JSON errors before first paint.
  }
})();
