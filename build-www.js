// Builds the folder the Android app loads (www/). Run with: node build-www.js
// Set RC_ANDROID_KEY (RevenueCat public SDK key, starts with goog_) to switch subscriptions on in the app.
// Set REQUIRE_RC_KEY=RC_ANDROID_KEY to make the build stop if that key is missing (used for the Play release).
const fs = require('fs');
const esbuild = require('esbuild');
const path = require('path');
const root = __dirname;
const out = path.join(root, 'www');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const skip = /\.(py|txt|md|yml|yaml|toml|zip|log)$|^(businessbuddies-worker\.js|package(-lock)?\.json|capacitor\.config\.json|native\.src\.js|build-www\.js|patch-native\.js|sw\.js|logo\.jpg)$/;
fs.readdirSync(root, { withFileTypes: true }).forEach((e) => {
  if (!e.isFile() || skip.test(e.name) || e.name.startsWith('.')) return;
  if (/\.(html|js|css|json|png|jpg|jpeg|woff2|svg)$/.test(e.name)) fs.copyFileSync(path.join(root, e.name), path.join(out, e.name));
});
const key = process.env.RC_ANDROID_KEY || '';
if (process.env.REQUIRE_RC_KEY && !/^goog_/.test(process.env[process.env.REQUIRE_RC_KEY] || '')) throw new Error('The RevenueCat key ' + process.env.REQUIRE_RC_KEY + ' is missing or wrong. Add it under Settings, Secrets and variables, Actions.');
esbuild.buildSync({ entryPoints: [path.join(root, 'native.src.js')], bundle: true, minify: true, format: 'iife', target: 'es2019', outfile: path.join(out, 'native.js') });
const idx = path.join(out, 'index.html');
let html = fs.readFileSync(idx, 'utf8');
if (!html.includes("rcPublicKey: ''")) throw new Error("index.html no longer has rcPublicKey: ''");
if (key) html = html.replace("rcPublicKey: ''", 'rcPublicKey: ' + JSON.stringify(key));
if (!html.includes('<script src="./jsqr.min.js"></script>')) throw new Error('index.html no longer has the jsqr script tag');
// The store app loads native.js first so the plugins exist before the app starts. The website version is left alone.
html = html.replace('<script src="./jsqr.min.js"></script>', '<script src="native.js"></script>\n  <script src="./jsqr.min.js"></script>');
fs.writeFileSync(idx, html);
console.log('www/ built: ' + fs.readdirSync(out).length + ' files' + (key ? ' (billing key set)' : ' (no billing key)'));
