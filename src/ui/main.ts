import { appLink } from './appLink.ts';
import { useLink } from './link.ts';
import { startTheme } from './theme.ts';

/*
  Where the room's page starts, as the app serves it. Its script is loaded in the page's <head>, so the theme is set
  before anything is drawn and a dark page never shows light first; the rest waits for the page's body.
*/
startTheme();
const run = (): void => {
  useLink(appLink());
  void import('./app.ts');
};
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
else run();
