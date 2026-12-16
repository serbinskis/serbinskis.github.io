let _tccEfiReady = null;

function detectEntryPoint(cCode) {
    if (/\bUefiMain\s*\(/.test(cCode)) return 'UefiMain';
    if (/\befi_main\s*\(/.test(cCode)) return 'efi_main';
    return '_start';
}

/**
 * Compiles UEFI C source code into an x86_64 PE32+ (.efi) binary using tcc-efi.
 * @param {string} cCode
 * @param {string | {
 *   entry?: string,
 *   files?: Record<string, string | Uint8Array>,
 *   flags?: string[],
 *   basePath?: string
 * }} [options]
 * @returns {Promise<Uint8Array>}
 */
export async function compileEfi(cCode, options = {}) {
    const opts = typeof options === 'string' ? { entry: options } : (options || {});
    const base = opts.basePath ? opts.basePath.replace(/\/+$/, '') : null;
    const jsUrl = base ? `${base}/tcc-efi.js` : new URL('./tcc-efi.js', import.meta.url).href;
    const wasmUrl = base ? `${base}/tcc-efi.wasm.gz` : new URL('./tcc-efi.wasm.gz', import.meta.url).href;
    const entry = opts.entry || detectEntryPoint(cCode);
    const extraFlags = Array.isArray(opts.flags) ? opts.flags : [];

    if (!_tccEfiReady) {
        _tccEfiReady = (async () => {
            const loadJs = new Promise((resolve, reject) => {
                if (typeof createTccEfi === 'function') return resolve();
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
            _tccEfiReady = null;
            throw err;
        });
    }

    const wasmModule = await _tccEfiReady;
    let log = '';

    const tcc = await createTccEfi({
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
        exitCode = tcc.callMain([
            '-B/tcc',
            '-I/tcc/include/x86_64',
            '-nostdlib',
            '-Wl,-subsystem=efiapp',
            `-Wl,-e=${entry}`,
            ...extraFlags,
            '/main.c',
            '-lefi',
            '-o', '/bootx64.efi'
        ]);
    } catch (e) {
        if (e && typeof e.status === 'number') exitCode = e.status;
        else throw e;
    }

    if (exitCode !== 0) {
        throw new Error(log.trim() || `EFI compile failed with exit code ${exitCode}`);
    }
    if (log) console.debug('TCC-EFI compile log:\n' + log);

    return new Uint8Array(tcc.FS.readFile('/bootx64.efi'));
}