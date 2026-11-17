'use strict';
// Main's focus-only audit-token bridge; no install or running-app mutation.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
if (process.platform !== 'darwin') throw Error('Keeper focus requires macOS.');
const root = path.resolve(__dirname, '..');
const include = process.env.PLEXIFORM_NODE_HEADERS || '/opt/homebrew/include/node';
if (!fs.existsSync(path.join(include, 'node_api.h'))) throw Error('Node-API headers are required. Set PLEXIFORM_NODE_HEADERS to their directory.');
const directory = path.join(root, 'native/keeper-focus-build'); fs.mkdirSync(directory, { recursive: true });
const output = path.join(directory, 'keeper-socket.node');
execFileSync('xcrun', ['clang', '-O2', '-bundle', '-undefined', 'dynamic_lookup', '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=13.0', '-I', include, '-I', path.join(root, 'native/keeper/Support/include'), 'apps/terminal/native/keeper-socket/addon.c', 'native/keeper/Support/keeper.c', '-framework', 'Security', '-framework', 'ApplicationServices', '-o', output], { cwd: root, stdio: 'inherit' });
execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', output], { stdio: 'inherit' });
