const fs = require('node:fs');
const path = require('node:path');
const repo = path.join(__dirname, '..');
const app = path.join(repo, 'branch');
const esbuild = require(path.join(app, 'node_modules/esbuild'));
fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
esbuild.build({ entryPoints: [path.join(__dirname, 'entry.jsx')], outfile: path.join(__dirname, 'dist/app.js'), bundle: true,
    jsx: 'automatic', metafile: true, nodePaths: [path.join(app, 'node_modules')], define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [{ name: 'strictly-local', setup(build) {
        build.onResolve({ filter: /^firebase\// }, () => ({ path: path.join(__dirname, 'firebaseStub.mjs') }));
        build.onResolve({ filter: /\/hooks\/useStorage$/ }, () => ({ path: 'storage', namespace: 'local-only' }));
        build.onResolve({ filter: /\/firebase$/ }, () => ({ path: path.join(__dirname, 'firebaseStub.mjs') }));
        build.onLoad({ filter: /.*/, namespace: 'local-only' }, () => ({ contents:
            `export { localStorageCall as callStorage } from ${JSON.stringify(path.join(__dirname, 'diaryRuntime.mjs').replaceAll('\\', '/'))};`, resolveDir: __dirname }));
    } }]
}).then(result => {
    if (Object.keys(result.metafile.inputs).some(name => /node_modules[\\/](@firebase|firebase)[\\/]/.test(name))) throw new Error('Local build contains a Firebase SDK. Refusing to produce the preview.');
    const css = fs.readdirSync(path.join(app, 'dist/assets')).find(name => name.endsWith('.css'));
    fs.copyFileSync(path.join(app, 'dist/assets', css), path.join(__dirname, 'dist/style.css'));
    fs.writeFileSync(path.join(__dirname, 'dist/index.html'), '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>日誌・書類 共通保存窓口 ローカル検証</title><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/app.js"></script></html>');
    console.log('Built both local editors. Firebase imports replaced; CSP permits local connections only.');
}).catch(error => { console.error(error); process.exitCode = 1; });
