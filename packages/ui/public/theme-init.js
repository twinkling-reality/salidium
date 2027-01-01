// The chosen look, before anything is drawn. It says the same as `applyTheme` in the store.
(() => {
  try {
    const theme = localStorage.getItem('salidium.theme');
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  } catch (_err) {
    // Without a storage the look of the system counts.
  }
})();
