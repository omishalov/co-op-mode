import { startTheme } from '../ui/theme.ts';

/*
  Where the watch page starts. Its script is loaded in the page's <head>, so the theme is set before
  anything is drawn and a dark page never shows light first; the rest waits for the page's body.
*/
startTheme();
const run = (): void => void import('./app.ts');
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
else run();
