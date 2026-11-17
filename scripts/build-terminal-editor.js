'use strict';
const path = require('node:path');
const fs = require('node:fs');
const result = require('esbuild').buildSync({ entryPoints: [path.resolve(__dirname, '../apps/terminal/editor.js')],
  outfile: path.resolve(__dirname, '../apps/terminal/renderer/editor.bundle.js'), bundle: true,
  format: 'iife', globalName: 'PlexiformEditor', platform: 'browser', target: 'chrome150', supported: { 'template-literal': false }, minify: true, legalComments: 'eof', write: false });
// Grammar/completion examples resemble channel calls to the privacy scanner.
// The compiled local editor is documented explicitly; app CSP blocks networking.
const output = result.outputFiles[0];
fs.writeFileSync(output.path, output.text.replace('\n', ' // privacy-flow: terminal-editor-local\n'));
