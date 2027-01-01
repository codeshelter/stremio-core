// Converts the legacy WebAssembly build into plain ES5 JavaScript, for engines without WebAssembly (webOS TV 2.0, Chromium 34).
//
// Run scripts/build.sh first, or at least its "legacy" step, then: node scripts/build-es5.js
// Needs Binaryen's native wasm2js (set WASM2JS to its path). The npm build of Binaryen is single threaded and far too slow here.
//
// Output, in dist/es5:
//   core-body.js  the converted module. Runs at the top level of a worker and reads its imports from self.__coreImports
//   core-glue.js  the wasm-bindgen glue, sets self.__coreGlue. Load it first: its initSync() loads core-body.js
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const babel = require('@babel/core');
const esbuild = require('esbuild');

const ROOT = path.join(__dirname, '..');
const LEGACY = path.join(ROOT, 'dist', 'legacy');
const OUT = path.join(ROOT, 'dist', 'es5');
const WASM2JS = process.env.WASM2JS || 'wasm2js';

// wasm2js wraps every function in asmFunc(). Old engines parse the whole file again for each enclosing function,
// which took 26 of the 31 seconds of startup on the TV, so the functions are moved to the top level.
const unwrap = (source) => {
    const header = 'function asmFunc(imports) {';
    const start = source.indexOf(header);
    const end = source.indexOf('\nvar retasmFunc = asmFunc(');
    if (start === -1 || end === -1) throw new Error('Unexpected wasm2js output');

    const helpers = source.slice(0, start).replace(/^import .*$/gm, '');
    const wrapped = source.slice(start + header.length, end);
    const returnHeader = '\n return {';
    const returnStart = wrapped.lastIndexOf(returnHeader);
    const body = wrapped.slice(0, returnStart);
    const exported = wrapped.slice(returnStart + returnHeader.length, wrapped.lastIndexOf('}'));

    return `var imports = self.__coreImports;\n${helpers}${body}\nself.__coreExports = {${exported}`;
};

const buildBody = () => {
    const converted = path.join(OUT, 'wasm2js.tmp.js');
    execFileSync(WASM2JS, [path.join(LEGACY, 'stremio_core_web_bg.wasm'), '-O', '-o', converted], { stdio: 'inherit' });
    const source = unwrap(fs.readFileSync(converted, 'utf8'));
    if (/^(import|export) /m.test(source)) throw new Error('Module syntax left in the converted core');
    fs.writeFileSync(path.join(OUT, 'core-body.js'), esbuild.transformSync(source, { minify: true, target: 'es5' }).code);
    fs.unlinkSync(converted);
};

const buildGlue = () => {
    let source = fs.readFileSync(path.join(LEGACY, 'stremio_core_web.js'), 'utf8');
    if (/^export /m.test(source)) {
        // Output straight from wasm-pack, build.sh has not processed it
        source = babel.transformSync(source, { configFile: path.join(ROOT, '.babelrc'), filename: path.join(LEGACY, 'stremio_core_web.js') }).code;
    }
    // Same fix as in build.sh: detect memory growth by comparing the buffers, for browsers that do not report detached buffers
    source = source
        .replace(/cachedDataViewMemory0\.buffer\.detached === true \|\| (\(?)cachedDataViewMemory0\.buffer\.detached === undefined && (cachedDataViewMemory0\.buffer !== wasm\.memory\.buffer)/g, '$1$2')
        .replace(/cachedUint8ArrayMemory0\.byteLength === 0/g, 'cachedUint8ArrayMemory0.buffer !== wasm.memory.buffer');
    if (/\.detached|byteLength === 0/.test(source)) throw new Error('Buffer detection was not replaced');
    source = source.replace(/new URL\('[^']*', document\.baseURI\)\.href/, '\'http://localhost/\'');

    const entry = `
        self.WebAssembly = {
            Module: function () {},
            Instance: function (module, imports) {
                self.__coreImports = imports;
                importScripts('core-body.js');
                this.exports = self.__coreExports;
                self.__coreImports = self.__coreExports = null;
            }
        };
        self.__coreGlue = require('./glue.tmp.js');
        self.__coreGlue.load = function () {
            self.__coreGlue.initSync({ module: new self.WebAssembly.Module() });
        };
    `;
    const glue = path.join(OUT, 'glue.tmp.js');
    fs.writeFileSync(glue, source);
    esbuild.buildSync({
        stdin: { contents: entry, resolveDir: OUT },
        bundle: true,
        minify: true,
        target: 'es5',
        outfile: path.join(OUT, 'core-glue.js'),
    });
    fs.unlinkSync(glue);
};

fs.mkdirSync(OUT, { recursive: true });
buildGlue();
buildBody();
fs.readdirSync(OUT).forEach((file) => {
    console.log(file, (fs.statSync(path.join(OUT, file)).size / 1e6).toFixed(2), 'MB');
});
