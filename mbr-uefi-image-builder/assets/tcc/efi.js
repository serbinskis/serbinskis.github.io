let _tccEfiReady = null;

function detectEntryPoint(cCode) {
    if (/\bUefiMain\s*\(/.test(cCode)) return 'UefiMain';
    if (/\befi_main\s*\(/.test(cCode)) return 'efi_main';
    return '_start';
}

function validateAndFixEfiPe(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.byteLength < 0x100 || dv.getUint16(0, true) !== 0x5A4D) {
        throw new Error('Invalid EFI output: missing MZ header');
    }

    const peOffset = dv.getUint32(0x3C, true);
    if (peOffset + 24 + 160 > bytes.byteLength || dv.getUint32(peOffset, true) !== 0x00004550) {
        throw new Error('Invalid EFI output: missing PE signature');
    }

    const coff = peOffset + 4;
    const machine = dv.getUint16(coff + 0, true);
    let characteristics = dv.getUint16(coff + 18, true);

    const opt = coff + 20;
    const magic = dv.getUint16(opt + 0, true);
    const entryRva = dv.getUint32(opt + 16, true);
    const imageBase = dv.getBigUint64(opt + 24, true);
    const sectionAlignment = dv.getUint32(opt + 32, true);
    const fileAlignment = dv.getUint32(opt + 36, true);
    const sizeOfImage = dv.getUint32(opt + 56, true);
    const subsystem = dv.getUint16(opt + 68, true);
    const numRvas = dv.getUint32(opt + 108, true);

    const relocRva = numRvas > 5 ? dv.getUint32(opt + 152, true) : 0;
    const relocSize = numRvas > 5 ? dv.getUint32(opt + 156, true) : 0;

    if (machine !== 0x8664 || magic !== 0x020B) {
        throw new Error(`Unexpected PE format: machine=0x${machine.toString(16)}, magic=0x${magic.toString(16)}`);
    }
    if (subsystem !== 10) {
        throw new Error(`Unexpected PE subsystem: ${subsystem} (expected 10 = EFI_APPLICATION)`);
    }
    if (entryRva === 0) {
        throw new Error('Invalid EFI output: AddressOfEntryPoint is 0');
    }

    // OVMF rejects images with IMAGE_FILE_RELOCS_STRIPPED (0x0001) when it cannot load at ImageBase (0x400000).
    // If .reloc is empty (RIP-relative code), clearing bit 0 lets OVMF relocate and run the image.
    if ((characteristics & 0x0001) && relocSize === 0) {
        characteristics &= ~0x0001;
        dv.setUint16(coff + 18, characteristics, true);
        console.debug('Cleared IMAGE_FILE_RELOCS_STRIPPED for OVMF compatibility.');
    }

    console.debug('PE32+ EFI info:', {
        entryRva: '0x' + entryRva.toString(16),
        imageBase: '0x' + imageBase.toString(16),
        characteristics: '0x' + characteristics.toString(16),
        sectionAlignment,
        fileAlignment,
        sizeOfImage: '0x' + sizeOfImage.toString(16),
        relocRva: '0x' + relocRva.toString(16),
        relocSize
    });

    return bytes;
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

    const raw = new Uint8Array(tcc.FS.readFile('/bootx64.efi'));
    return validateAndFixEfiPe(raw);
}