let _tccReady = null;

const DEFAULT_FLAGS = ['-luser32', '-lshell32', '-ladvapi32'];

/**
 * Compiles Windows C source code into a PE executable (.exe) using tcc.
 * @param {string} cCode
 * @param {boolean | string[] | {
 *   gui?: boolean,
 *   console?: boolean,
 *   flags?: string[],
 *   files?: Record<string, string | Uint8Array>,
 *   basePath?: string
 * }} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function compileExe(cCode, options = {}) {
    let opts;
    if (typeof options === 'boolean') opts = { gui: options };
    else if (Array.isArray(options)) opts = { flags: options };
    else opts = options || {};

    const useConsole = opts.console === true || opts.gui === false;
    const base = opts.basePath ? opts.basePath.replace(/\/+$/, '') : null;
    const jsUrl = base ? `${base}/tcc.js` : new URL('./tcc.js', import.meta.url).href;
    const wasmUrl = base ? `${base}/tcc.wasm.gz` : new URL('./tcc.wasm.gz', import.meta.url).href;

    const baseFlags = Array.isArray(opts.flags) ? [...opts.flags] : [...DEFAULT_FLAGS];
    if (!baseFlags.some((f) => f.startsWith('-Wl,-subsystem='))) {
        baseFlags.push(`-Wl,-subsystem=${useConsole ? 'console' : 'gui'}`);
    }

    if (!_tccReady) {
        _tccReady = (async () => {
            const loadJs = new Promise((resolve, reject) => {
                if (typeof createTcc === 'function') return resolve();
                const s = document.createElement('script');
                s.src = jsUrl;
                s.onload = resolve;
                s.onerror = () => reject(new Error(`Failed to load ${jsUrl}`));
                document.head.appendChild(s);
            });

            const loadWasm = (async () => {
                const res = await fetch(wasmUrl);
                if (!res.ok) throw new Error(`Failed to load ${wasmUrl} (${res.status})`);
                const buf = await new Response(res.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
                return WebAssembly.compile(buf);
            })();

            const [, wasmModule] = await Promise.all([loadJs, loadWasm]);
            return wasmModule;
        })().catch((err) => {
            _tccReady = null;
            throw err;
        });
    }

    const wasmModule = await _tccReady;
    let log = '';

    const tcc = await createTcc({
        instantiateWasm: (imports, successCallback) => {
            WebAssembly.instantiate(wasmModule, imports).then((instance) => {
                successCallback(instance, wasmModule);
            });
            return {};
        },
        print: (txt) => { log += txt + '\n'; },
        printErr: (txt) => { log += txt + '\n'; }
    });

    if (opts.files) {
        for (const [path, content] of Object.entries(opts.files)) {
            const norm = path.startsWith('/') ? path : `/${path}`;
            const dir = norm.slice(0, norm.lastIndexOf('/'));
            if (dir) tcc.FS.mkdirTree(dir);
            tcc.FS.writeFile(norm, content);
        }
    }

    tcc.FS.writeFile('/main.c', cCode);

    let exitCode = 0;
    try {
        exitCode = tcc.callMain(['-B/tcc', '/main.c', ...baseFlags, '-o', '/app.exe']);
    } catch (e) {
        if (e && typeof e.status === 'number') exitCode = e.status;
        else throw e;
    }

    if (exitCode !== 0) throw new Error(log.trim() || `Compile failed with exit code ${exitCode}`);
    if (log) console.log('TCC compile log:\n', log);

    return new Uint8Array(tcc.FS.readFile('/app.exe'));
}