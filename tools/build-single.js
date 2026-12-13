#!/usr/bin/env node
/* Inline play.html (MOTE) into one self-contained HTML file.

     node tools/build-single.js out.html                 a standalone page
     node tools/build-single.js out.html --artifact URL  content for a claude.ai
                                                         artifact (the host adds the
                                                         doctype/head/body skeleton);
                                                         URL = the free-explore link

   Every <script src> and the game stylesheet are inlined in page order; the
   Google Fonts link stays external (its CSS falls back to system fonts). */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const args = process.argv.slice(2);
const out = args[0];
const ai = args.indexOf('--artifact');
const artifact = ai >= 0;
const explore = artifact ? args[ai + 1] : null;
if (!out || (artifact && !explore)) {
  console.error('usage: node tools/build-single.js out.html [--artifact EXPLORE_URL]');
  process.exit(1);
}

const html = fs.readFileSync(path.join(root, 'play.html'), 'utf8');
const read = (rel) => {
  const s = fs.readFileSync(path.join(root, rel), 'utf8');
  if (/<\/script|<!--/i.test(s)) throw new Error(rel + ' cannot be inlined (contains </script or <!--)');
  return s;
};
const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'))
  .replace(/<script src="([^"]+)"><\/script>/g, (m, src) => {
    const pre = src === 'js/game.js' && explore ? '<script>window.MOTE_EXPLORE_URL = ' + JSON.stringify(explore) + ';</script>\n' : '';
    return pre + '<script>\n' + read(src) + '\n</script>';
  })
  .trim();
const fonts = (html.match(/<link [^>]*fonts\.(googleapis|gstatic)[^>]*>/g) || []).join('\n');
const css = '<style>\n' + read('css/game.css') + '\n</style>';

let page;
if (artifact) {
  page = [
    '<title>Mote fractal dive</title>',
    '<meta name="claude:search" content="A mobile-friendly arcade flying game inside an infinite raymarched 3D fractal. ' +
      'You steer a glowing mote of light through golden rings; each ring shrinks you deeper while your light slowly fades. ' +
      'It looks like a flight through glowing alien crystal, coral and lattice landscapes that never repeat. ' +
      'Similar to tunnel runners, ring-flying games and endless fractal zoom explorers.">',
    '<meta name="claude:viewport-fit-sides" content="cover">',
    fonts, css, body,
  ].join('\n');
} else {
  const head = html.slice(html.indexOf('<head>') + 6, html.indexOf('</head>'))
    .replace(/<link rel="stylesheet" href="css\/game\.css">/, css);
  page = '<!DOCTYPE html>\n<html lang="en">\n<head>' + head + '</head>\n<body>\n' + body + '\n</body>\n</html>\n';
}
fs.writeFileSync(out, page);
console.log(out + ': ' + (page.length / 1024).toFixed(0) + ' KB' + (artifact ? ' (artifact content)' : ''));
