/*
  One of Claude's visuals as a page of its own. The HTML was written by Claude, and anything Claude read may
  have shaped it, so it is treated as hostile wherever it is shown: these headers seal the page off from
  whatever serves it, from the network and from the viewer's browser. The app serves visuals this way to the
  people in a room, and a relay serves them the same way to people watching one.
*/

export const VISUAL_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy':
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
};

/** The whole document for one visual: Claude's HTML, and a line that tells the page around it how tall the content is. */
export function visualDocument(code: string): string {
  const fit =
    "<script>(()=>{const tell=()=>parent.postMessage({multiplayerVisual:true,height:Math.ceil(document.documentElement.getBoundingClientRect().height)},'*');" +
    "new ResizeObserver(tell).observe(document.documentElement);addEventListener('load',tell);tell();})()</script>";
  const whole = /^\s*(<!doctype|<html)/i.test(code);
  return whole
    ? `${code}\n${fit}`
    : '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<style>html{font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1d2420;background:#fff}body{margin:0;padding:14px}</style></head>' +
        `<body>\n${code}\n${fit}</body></html>`;
}
