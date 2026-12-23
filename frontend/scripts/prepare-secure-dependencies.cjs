// Temporary compatibility adapters for Expo SDK 54's legacy transitive APIs.
// Fail loudly if a future package release changes the expected source.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const rootRequire = createRequire(path.join(__dirname, '../package.json'));
function patch(file, original, replacement) {
  const content = fs.readFileSync(file, 'utf8');
  if (content.includes(replacement)) return;
  if (content.split(original).length !== 2) throw new Error(`Unexpected dependency source: ${file}`);
  fs.writeFileSync(file, content.replace(original, replacement));
}
const metroDir = path.dirname(rootRequire.resolve('metro/package.json'));
if (JSON.parse(fs.readFileSync(path.join(metroDir, 'package.json'), 'utf8')).version === '0.83.3') {
  patch(path.join(metroDir, 'src/Assets.js'),
    'const isImageInput = assetInfo.files[0].includes(".zip/")\n    ? _fs.default.readFileSync(assetInfo.files[0])\n    : assetInfo.files[0];',
    'const isImageInput = isImage ? _fs.default.readFileSync(assetInfo.files[0]) : null;');
}
// query-string@7's CJS decoder now resolves the ESM-only repaired 0.5.1.
const expoRouterRequire = createRequire(rootRequire.resolve('expo-router/package.json'));
const navigationRequire = createRequire(expoRouterRequire.resolve('@react-navigation/core/package.json'));
for (const queryPath of new Set([expoRouterRequire.resolve('query-string'), navigationRequire.resolve('query-string')])) {
  const queryDir = path.dirname(queryPath);
  if (JSON.parse(fs.readFileSync(path.join(queryDir, 'package.json'), 'utf8')).version === '7.1.3') {
    patch(queryPath, "const decodeComponent = require('decode-uri-component');",
      "const decodeModule = require('decode-uri-component');\nconst decodeComponent = decodeModule.default ?? decodeModule;");
  }
}
