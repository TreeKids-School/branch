const fs = require('node:fs');
const path = require('node:path');
const app = path.join(__dirname, '../branch');
const esbuild = require(path.join(app, 'node_modules/esbuild'));
fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
esbuild.build({ entryPoints: [path.join(__dirname, 'common-entry.jsx')], outfile: path.join(__dirname, 'dist/common.js'), bundle: true,
    jsx: 'automatic', metafile: true, nodePaths: [path.join(app, 'node_modules')], define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [{ name: 'offline-firestore-only', setup(build) {
        build.onResolve({ filter: /^firebase\// }, () => ({ path: path.join(__dirname, 'firestoreMemorySdk.mjs') }));
        build.onResolve({ filter: /\/firebase$/ }, () => ({ path: path.join(__dirname, 'firestoreMemorySdk.mjs') }));
    } }]
}).then(result => {
    if (Object.keys(result.metafile.inputs).some(name => /node_modules[\\/](@firebase|firebase)[\\/]/.test(name))) throw new Error('Firebase SDK detected in isolated build');
    const css = fs.readdirSync(path.join(app, 'dist/assets')).find(name => name.endsWith('.css'));
    fs.copyFileSync(path.join(app, 'dist/assets', css), path.join(__dirname, 'dist/style.css'));
    fs.writeFileSync(path.join(__dirname, 'dist/common.html'), '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>日誌本体・共通保存のローカル確認</title><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/common.js"></script></html>');
    console.log('Built actual diary storage, read, import and conflict paths with offline-only SDK.');
}).catch(error => { console.error(error); process.exitCode = 1; });
