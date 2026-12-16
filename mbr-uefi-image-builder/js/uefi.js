/**
 * Emulates an x86_64 .efi binary inside a pre-warmed Web Worker.
 * @param {File|Blob|ArrayBuffer|Uint8Array} efiFile
 * @param {(out: {
 *   type: 'text' | 'image' | 'status',
 *   text?: string,
 *   fullText?: string,
 *   runs?: Array<{ text: string, fg: string, bg: string }>,
 *   screenBg?: string,
 *   cleared?: boolean,
 *   imageData?: ImageData,
 *   width?: number,
 *   height?: number,
 *   message?: string,
 *   done?: boolean,
 *   aborted?: boolean,
 *   exitCode?: bigint,
 *   error?: string
 * }) => void} onOutput
 * @param {{ width?: number, height?: number } | number} [options]
 * @param {number} [heightArg]
 */
const cache = (window.__efiRunnerCache = window.__efiRunnerCache || {
    workerUrl: null,
    standbyWorker: null,
    buffers: new Map()
});

function workerMain() {
    importScripts('https://cdn.jsdelivr.net/npm/@alexaltea/unicorn-js/dist/unicorn_x86.js');

    const FB_ADDR = 0xC0000000n;
    const IMAGE_ADDR = 0x00400000n;
    const STACK_BASE = 0x01000000n;
    const STACK_SIZE = 0x00200000;
    const HEAP_BASE = 0x02000000n;
    const HEAP_SIZE = 0x01000000;
    const TABLES_ADDR = 0x04000000n;
    const STUB_BASE = 0x70000000n;
    const EXIT_ADDR = 0x7000FFF0n;
    const SLICE_INSNS = 250000;
    const TICK_BUDGET_MS = 33;

    const UEFI_PALETTE = [
        '#000000', '#0000aa', '#00aa00', '#00aaaa',
        '#aa0000', '#aa00aa', '#aa5500', '#aaaaaa',
        '#555555', '#5555ff', '#55ff55', '#55ffff',
        '#ff5555', '#ff55ff', '#ffff55', '#ffffff'
    ];

    let running = false;
    let keyQueue = [];
    let diagBuf = '';
    let gopActive = false;
    let sliceDelayMs = 0;
    let stubs = new Map();

    let attr = 0x07;
    let screenBgAttr = 0x00;
    let cursorX = 0, cursorY = 0;
    let lines = [[]];
    let textChunk = '';
    let textDirty = false;
    let textCleared = false;

    const diag = (s) => { diagBuf += s + '\n'; };
    const ensureRow = (y) => { while (lines.length <= y) lines.push([]); };

    const putChar = (ch) => {
        ensureRow(cursorY);
        const row = lines[cursorY];
        while (row.length < cursorX) row.push({ ch: ' ', attr: 0x07 });
        row[cursorX] = { ch, attr };
        cursorX++;
        if (cursorX >= 80) {
            cursorX = 0;
            cursorY++;
            ensureRow(cursorY);
        }
    };

    const writeText = (str) => {
        textChunk += str;
        textDirty = true;
        for (let i = 0; i < str.length; i++) {
            const ch = str[i];
            if (ch === '\r') {
                cursorX = 0;
            } else if (ch === '\n') {
                cursorY++;
                ensureRow(cursorY);
            } else if (ch === '\b') {
                if (cursorX > 0) cursorX--;
            } else if (ch === '\t') {
                do { putChar(' '); } while (cursorX % 8 !== 0);
            } else {
                putChar(ch);
            }
        }
    };

    const buildTextPayload = () => {
        const runs = [];
        let fullText = '';
        let curAttr = -1;
        let curStr = '';

        const pushRun = () => {
            if (!curStr) return;
            const a = curAttr < 0 ? 0x07 : curAttr;
            runs.push({
                text: curStr,
                fg: UEFI_PALETTE[a & 0x0F],
                bg: UEFI_PALETTE[(a >> 4) & 0x07]
            });
            curStr = '';
        };

        for (let y = 0; y < lines.length; y++) {
            const row = lines[y];
            for (let x = 0; x < row.length; x++) {
                const cell = row[x];
                if (cell.attr !== curAttr) {
                    pushRun();
                    curAttr = cell.attr;
                }
                curStr += cell.ch;
                fullText += cell.ch;
            }
            if (y < lines.length - 1) {
                curStr += '\n';
                fullText += '\n';
            }
        }
        pushRun();
        return {
            text: textChunk,
            fullText,
            runs,
            screenBg: UEFI_PALETTE[screenBgAttr & 0x07],
            cleared: textCleared
        };
    };

    function makeUnicornAdapter(uc) {
        const e = new uc.Unicorn(uc.ARCH_X86, uc.MODE_64);
        return {
            uc,
            map: (addr, size) => e.mem_map(Number(addr), size, uc.PROT_ALL),
            write: (addr, bytes) => e.mem_write(Number(addr), bytes),
            read: (addr, size) => e.mem_read(Number(addr), size),
            read64: (reg) => BigInt(e.reg_read_i64 ? e.reg_read_i64(reg) : e.reg_read(reg)),
            write64: (reg, val) => {
                if (e.reg_write_i64) e.reg_write_i64(reg, BigInt(val));
                else e.reg_write(reg, Number(val));
            },
            hookCode: (begin, end, cb) => {
                e.hook_add(uc.HOOK_CODE, (...args) => {
                    const addr = args.length >= 3 ? BigInt(args[1]) : BigInt(args[0]);
                    cb(addr);
                }, {}, Number(begin), Number(end));
            },
            hookMemUnmapped: (cb) => {
                const flags = (uc.HOOK_MEM_READ_UNMAPPED || 0) |
                    (uc.HOOK_MEM_WRITE_UNMAPPED || 0) |
                    (uc.HOOK_MEM_FETCH_UNMAPPED || 0);
                if (!flags) return;
                e.hook_add(flags, (...args) => {
                    try { cb(args); } catch (_) { }
                    return false;
                }, {}, 1, 0);
            },
            startSlice: (begin, until, count) => e.emu_start(Number(begin), Number(until), 0, count),
            stop: () => { running = false; e.emu_stop(); }
        };
    }

    function memHelpers(emu) {
        const scratchBuf = new ArrayBuffer(8);
        const scratchDv = new DataView(scratchBuf);
        const scratchU8 = new Uint8Array(scratchBuf);
        const scratchU2 = scratchU8.subarray(0, 2);
        const scratchU4 = scratchU8.subarray(0, 4);

        const readU16 = (a) => {
            const r = emu.read(a, 2);
            return new DataView(r.buffer, r.byteOffset, r.byteLength).getUint16(0, true);
        };
        const readU32 = (a) => {
            const r = emu.read(a, 4);
            return new DataView(r.buffer, r.byteOffset, r.byteLength).getUint32(0, true);
        };
        const readU64 = (a) => {
            const r = emu.read(a, 8);
            return new DataView(r.buffer, r.byteOffset, r.byteLength).getBigUint64(0, true);
        };
        const writeU16 = (a, v) => { scratchDv.setUint16(0, v & 0xFFFF, true); emu.write(a, scratchU2); };
        const writeU32 = (a, v) => { scratchDv.setUint32(0, v >>> 0, true); emu.write(a, scratchU4); };
        const writeU64 = (a, v) => { scratchDv.setBigUint64(0, BigInt.asUintN(64, BigInt(v)), true); emu.write(a, scratchU8); };
        const writeUtf16Z = (a, str) => {
            const buf = new Uint8Array((str.length + 1) * 2);
            const dv = new DataView(buf.buffer);
            for (let i = 0; i < str.length; i++) dv.setUint16(i * 2, str.charCodeAt(i), true);
            emu.write(a, buf);
        };
        const readUtf16Z = (a) => {
            let out = '', p = a;
            while (true) {
                const ch = readU16(p);
                if (ch === 0) break;
                out += String.fromCharCode(ch);
                p += 2n;
                if (out.length > 4096) break;
            }
            return out;
        };
        const readGuid = (a) => {
            const r = emu.read(a, 16);
            const d = new DataView(r.buffer, r.byteOffset, r.byteLength);
            const hex = (n, w) => n.toString(16).padStart(w, '0');
            const p4 = [...Array(8)].map((_, i) => hex(d.getUint8(8 + i), 2));
            return `${hex(d.getUint32(0, true), 8)}-${hex(d.getUint16(4, true), 4)}-${hex(d.getUint16(6, true), 4)}-${p4.slice(0, 2).join('')}-${p4.slice(2).join('')}`;
        };
        return { readU16, readU32, readU64, writeU16, writeU32, writeU64, writeUtf16Z, readUtf16Z, readGuid };
    }

    function loadPE32Plus(buf, emu, mem) {
        const dv = new DataView(buf);
        const peOff = dv.getUint32(0x3C, true);
        if (dv.getUint32(peOff, true) !== 0x00004550) throw new Error('Not a PE file');
        const coff = peOff + 4;
        const machine = dv.getUint16(coff, true);
        if (machine !== 0x8664) throw new Error(`Unsupported Machine 0x${machine.toString(16)}`);

        const numSections = dv.getUint16(coff + 2, true);
        const optSize = dv.getUint16(coff + 16, true);
        const opt = coff + 20;
        if (dv.getUint16(opt, true) !== 0x020B) throw new Error('Not PE32+ (64-bit)');

        const entryRva = dv.getUint32(opt + 16, true);
        const imageBase = dv.getBigUint64(opt + 24, true);
        const sizeOfImage = (dv.getUint32(opt + 56, true) + 0xFFF) & ~0xFFF;
        const sizeOfHdrs = dv.getUint32(opt + 60, true);
        const subsystem = dv.getUint16(opt + 68, true);
        diag(`PE32+ Subsystem=${subsystem} ImageBase=0x${imageBase.toString(16)} Size=0x${sizeOfImage.toString(16)}`);

        emu.map(IMAGE_ADDR, sizeOfImage);
        emu.write(IMAGE_ADDR, new Uint8Array(buf, 0, Math.min(sizeOfHdrs, buf.byteLength)));

        const secTable = opt + optSize;
        for (let i = 0; i < numSections; i++) {
            const s = secTable + i * 40;
            const vAddr = dv.getUint32(s + 12, true);
            const rawSize = dv.getUint32(s + 16, true);
            const rawPtr = dv.getUint32(s + 20, true);
            if (rawSize > 0) emu.write(IMAGE_ADDR + BigInt(vAddr), new Uint8Array(buf, rawPtr, rawSize));
        }

        const relocRva = dv.getUint32(opt + 112 + 5 * 8, true);
        const relocSize = dv.getUint32(opt + 112 + 5 * 8 + 4, true);
        const delta = IMAGE_ADDR - imageBase;
        if (relocRva && relocSize && delta !== 0n) {
            let off = 0;
            while (off < relocSize) {
                const blkAddr = IMAGE_ADDR + BigInt(relocRva + off);
                const pageRva = mem.readU32(blkAddr);
                const blkSize = mem.readU32(blkAddr + 4n);
                if (blkSize < 8) break;
                const count = (blkSize - 8) / 2;
                for (let i = 0; i < count; i++) {
                    const entry = mem.readU16(blkAddr + 8n + BigInt(i * 2));
                    if ((entry >> 12) === 10) {
                        const target = IMAGE_ADDR + BigInt(pageRva + (entry & 0xFFF));
                        mem.writeU64(target, mem.readU64(target) + delta);
                    }
                }
                off += blkSize;
            }
        }
        return { entryPoint: IMAGE_ADDR + BigInt(entryRva), imageSize: sizeOfImage };
    }

    // Pre-initialize Unicorn instance, fixed memory maps, and hooks while sitting on standby
    const standbyReadyPromise = (async () => {
        const uc = await MUnicorn();
        const emu = makeUnicornAdapter(uc);
        const mem = memHelpers(emu);

        emu.map(STACK_BASE, STACK_SIZE);
        emu.map(HEAP_BASE, HEAP_SIZE);
        emu.map(TABLES_ADDR, 0x10000);
        emu.map(STUB_BASE, 0x10000);
        emu.write(EXIT_ADDR, new Uint8Array([0xF4]));

        const { X86_REG_RCX, X86_REG_RDX, X86_REG_R8, X86_REG_R9, X86_REG_RAX, X86_REG_RSP } = uc;
        emu.hookCode(STUB_BASE, STUB_BASE + 0xF000n, (addr) => {
            const stub = stubs.get(addr);
            if (!stub) return;
            let rspCache = null;
            const getRsp = () => (rspCache === null ? (rspCache = emu.read64(X86_REG_RSP)) : rspCache);
            const ret = stub.handler({
                get rcx() { return emu.read64(X86_REG_RCX); },
                get rdx() { return emu.read64(X86_REG_RDX); },
                get r8() { return emu.read64(X86_REG_R8); },
                get r9() { return emu.read64(X86_REG_R9); },
                stackArg: (i) => mem.readU64(getRsp() + BigInt(0x28 + i * 8)),
                stackArgs: (count) => {
                    const r = emu.read(getRsp() + 0x28n, count * 8);
                    return new DataView(r.buffer, r.byteOffset, r.byteLength);
                }
            });
            emu.write64(X86_REG_RAX, ret ?? 0n);
        });

        emu.hookMemUnmapped((args) => {
            diag(`[MEM FAULT] ${args.slice(0, 5).map(x => typeof x === 'number' || typeof x === 'bigint' ? '0x' + x.toString(16) : typeof x).join(', ')}`);
        });

        return { uc, emu, mem };
    })();

    async function startEmulation(arrayBuffer, fbW = 320, fbH = 200) {
        const t0 = performance.now();
        const FB_W = fbW;
        const FB_H = fbH;
        const FB_SIZE = FB_W * FB_H * 4;

        running = false;
        keyQueue = [];
        diagBuf = '';
        gopActive = false;
        sliceDelayMs = 0;
        stubs = new Map();
        attr = 0x07;
        screenBgAttr = 0x00;
        cursorX = 0; cursorY = 0;
        lines = [[]];
        textChunk = '';
        textDirty = false;
        textCleared = false;

        const { uc, emu, mem } = await standbyReadyPromise;
        const tReady = performance.now();

        emu.map(FB_ADDR, (FB_SIZE + 0xFFF) & ~0xFFF);

        let bltCalls = 0;
        let stallCalls = 0;
        let totalStallMs = 0;
        let notReadyCount = 0;
        let firstImageSent = false;
        let lastFbHash = 0;
        let tSetup = tReady;

        const flushOutputs = (emuArg) => {
            if (textDirty || textCleared) {
                self.postMessage({ type: 'text', ...buildTextPayload() });
                textChunk = '';
                textDirty = false;
                textCleared = false;
            }

            if (emuArg) {
                const buf = emuArg.read(FB_ADDR, FB_SIZE);
                const u32 = new Uint32Array(buf.buffer, buf.byteOffset, buf.byteLength >>> 2);
                let hasVideo = gopActive;
                if (!hasVideo) {
                    for (let i = 0; i < u32.length; i++) {
                        if (u32[i] & 0x00FFFFFF) {
                            hasVideo = true;
                            gopActive = true;
                            break;
                        }
                    }
                }
                if (hasVideo) {
                    let hash = 0x811c9dc5;
                    for (let i = 0; i < u32.length; i++) {
                        hash = Math.imul(hash ^ u32[i], 0x01000193);
                    }
                    if (hash !== lastFbHash || !firstImageSent) {
                        lastFbHash = hash;
                        if (!firstImageSent) {
                            firstImageSent = true;
                            console.debug(
                                `[UEFI TIMING] ready=${(tReady - t0).toFixed(1)}ms ` +
                                `setup=${(tSetup - tReady).toFixed(1)}ms ` +
                                `firstImage=${(performance.now() - t0).toFixed(1)}ms ` +
                                `bltCalls=${bltCalls} stallCalls=${stallCalls} (${totalStallMs.toFixed(1)}ms)`
                            );
                        } else {
                            console.debug(`[UEFI TIMING] frameUpdated=${(performance.now() - t0).toFixed(1)}ms`);
                        }
                        for (let i = 0; i < u32.length; i++) {
                            const px = u32[i];
                            u32[i] = 0xFF000000 | ((px & 0xFF) << 16) | (px & 0x00FF00) | ((px >>> 16) & 0xFF);
                        }
                        self.postMessage({ type: 'image', fb: buf, width: FB_W, height: FB_H }, [buf.buffer]);
                    }
                }
            }

            if (diagBuf) {
                self.postMessage({ type: 'status', message: diagBuf });
                diagBuf = '';
            }
        };

        // Heap allocator with free-list reuse
        let heapCursor = HEAP_BASE;
        const allocSizes = new Map();
        const freeBlocks = [];
        const alloc = (bytes) => {
            const size = Math.max(16, (Number(bytes) + 15) & ~15);
            const idx = freeBlocks.findIndex((b) => b.size >= size);
            if (idx !== -1) {
                const blk = freeBlocks.splice(idx, 1)[0];
                allocSizes.set(blk.ptr, blk.size);
                return blk.ptr;
            }
            if (heapCursor + BigInt(size) > HEAP_BASE + BigInt(HEAP_SIZE)) {
                throw new Error('UEFI Heap exhausted (16 MB)');
            }
            const p = heapCursor;
            heapCursor += BigInt(size);
            allocSizes.set(p, size);
            return p;
        };
        const freeMem = (ptr) => {
            const size = allocSizes.get(ptr);
            if (!size) return;
            allocSizes.delete(ptr);
            freeBlocks.push({ ptr, size });
        };

        let nextStub = 0;
        const makeStub = (name, handler) => {
            const addr = STUB_BASE + BigInt(nextStub * 16);
            nextStub++;
            emu.write(addr, new Uint8Array([0xC3]));
            stubs.set(addr, { name, handler });
            return addr;
        };

        const EFI_SUCCESS = 0n;
        const EFI_INVALID_PARAM = 0x8000000000000002n;
        const EFI_UNSUPPORTED = 0x8000000000000003n;
        const EFI_BUFFER_TOO_SMALL = 0x8000000000000005n;
        const EFI_NOT_READY = 0x8000000000000006n;
        const EFI_NOT_FOUND = 0x800000000000000en;

        const IMAGE_HANDLE = TABLES_ADDR + 0x5100n;
        const DEVICE_HANDLE = TABLES_ADDR + 0x5200n;
        const CONOUT_HANDLE = TABLES_ADDR + 0x5000n;
        const CONIN_HANDLE = TABLES_ADDR + 0x5300n;
        const WAIT_KEY_EVENT = TABLES_ADDR + 0x5400n;

        const GOP_GUID = '9042a9de-23dc-4a38-96fb-7aded080516a';
        const LOADED_IMAGE_GUID = '5b1b31a1-9562-11d2-8e3f-00a0c969723b';
        const SIMPLE_TXT_IN_GUID = '387477c1-69c7-11d2-8e39-00a0c969723b';
        const SIMPLE_TXT_OUT_GUID = '387477c2-69c7-11d2-8e39-00a0c969723b';

        const writeHeader = (addr, sig, rev, size) => {
            mem.writeU64(addr + 0n, sig);
            mem.writeU32(addr + 8n, rev);
            mem.writeU32(addr + 12n, size);
        };

        // --- GOP ---
        const gopModeInfo = TABLES_ADDR + 0x1000n;
        mem.writeU32(gopModeInfo + 0n, 0);
        mem.writeU32(gopModeInfo + 4n, FB_W);
        mem.writeU32(gopModeInfo + 8n, FB_H);
        mem.writeU32(gopModeInfo + 12n, 1);
        mem.writeU32(gopModeInfo + 32n, FB_W);

        const gopMode = TABLES_ADDR + 0x1100n;
        mem.writeU32(gopMode + 0n, 1);
        mem.writeU32(gopMode + 4n, 0);
        mem.writeU64(gopMode + 8n, gopModeInfo);
        mem.writeU64(gopMode + 16n, 36n);
        mem.writeU64(gopMode + 24n, FB_ADDR);
        mem.writeU64(gopMode + 32n, BigInt(FB_SIZE));

        const gopAddr = TABLES_ADDR + 0x1200n;
        mem.writeU64(gopAddr + 0n, makeStub('GOP.QueryMode', ({ rdx, r8, r9 }) => {
            if (rdx !== 0n) return EFI_INVALID_PARAM;
            mem.writeU64(r8, 36n);
            const copy = alloc(36);
            emu.write(copy, emu.read(gopModeInfo, 36));
            mem.writeU64(r9, copy);
            return EFI_SUCCESS;
        }));
        mem.writeU64(gopAddr + 8n, makeStub('GOP.SetMode', ({ rdx }) => {
            if (rdx !== 0n) return EFI_UNSUPPORTED;
            gopActive = true;
            return EFI_SUCCESS;
        }));
        mem.writeU64(gopAddr + 16n, makeStub('GOP.Blt', ({ rdx, r8, r9, stackArgs }) => {
            bltCalls++;
            gopActive = true;
            const op = Number(r8);
            const sx = Number(r9);
            const args = stackArgs(6);
            const sy = Number(args.getBigUint64(0, true));
            const dx = Number(args.getBigUint64(8, true));
            const dy = Number(args.getBigUint64(16, true));
            const w = Number(args.getBigUint64(24, true));
            const h = Number(args.getBigUint64(32, true));
            let delta = Number(args.getBigUint64(40, true));
            if (delta === 0) delta = w * 4;

            if (op === 0) {
                const px = emu.read(rdx, 4);
                const row = new Uint8Array(w * 4);
                for (let x = 0; x < w; x++) row.set(px, x * 4);
                for (let y = 0; y < h; y++) emu.write(FB_ADDR + BigInt(((dy + y) * FB_W + dx) * 4), row);
            } else if (op === 1) {
                for (let y = 0; y < h; y++) {
                    const row = emu.read(FB_ADDR + BigInt(((sy + y) * FB_W + sx) * 4), w * 4);
                    emu.write(rdx + BigInt((dy + y) * delta + dx * 4), row);
                }
            } else if (op === 2) {
                for (let y = 0; y < h; y++) {
                    const row = emu.read(rdx + BigInt((sy + y) * delta + sx * 4), w * 4);
                    emu.write(FB_ADDR + BigInt(((dy + y) * FB_W + dx) * 4), row);
                }
            } else if (op === 3) {
                const rows = [];
                for (let y = 0; y < h; y++) rows.push(emu.read(FB_ADDR + BigInt(((sy + y) * FB_W + sx) * 4), w * 4));
                for (let y = 0; y < h; y++) emu.write(FB_ADDR + BigInt(((dy + y) * FB_W + dx) * 4), rows[y]);
            }
            return EFI_SUCCESS;
        }));
        mem.writeU64(gopAddr + 24n, gopMode);

        // --- ConOut ---
        const conOutMode = TABLES_ADDR + 0x2000n;
        const syncConOutMode = () => {
            mem.writeU32(conOutMode + 0n, 1);
            mem.writeU32(conOutMode + 4n, 0);
            mem.writeU32(conOutMode + 8n, attr);
            mem.writeU32(conOutMode + 12n, cursorX);
            mem.writeU32(conOutMode + 16n, cursorY);
            mem.writeU32(conOutMode + 20n, 1);
        };
        syncConOutMode();

        const conOutAddr = TABLES_ADDR + 0x2100n;
        mem.writeU64(conOutAddr + 0n, makeStub('ConOut.Reset', () => {
            lines = [[]]; cursorX = 0; cursorY = 0; textChunk = ''; textCleared = true; textDirty = true;
            syncConOutMode();
            return EFI_SUCCESS;
        }));
        mem.writeU64(conOutAddr + 8n, makeStub('ConOut.OutputString', ({ rdx }) => {
            writeText(mem.readUtf16Z(rdx));
            syncConOutMode();
            return EFI_SUCCESS;
        }));
        mem.writeU64(conOutAddr + 16n, makeStub('ConOut.TestString', () => EFI_SUCCESS));
        mem.writeU64(conOutAddr + 24n, makeStub('ConOut.QueryMode', ({ r8, r9 }) => {
            mem.writeU64(r8, 80n); mem.writeU64(r9, 25n); return EFI_SUCCESS;
        }));
        mem.writeU64(conOutAddr + 32n, makeStub('ConOut.SetMode', () => EFI_SUCCESS));
        mem.writeU64(conOutAddr + 40n, makeStub('ConOut.SetAttribute', ({ rdx }) => {
            if ((rdx & ~0x7Fn) !== 0n) return EFI_UNSUPPORTED;
            attr = Number(rdx);
            syncConOutMode();
            return EFI_SUCCESS;
        }));
        mem.writeU64(conOutAddr + 48n, makeStub('ConOut.ClearScreen', () => {
            lines = [[]];
            cursorX = 0; cursorY = 0;
            screenBgAttr = (attr >> 4) & 0x07;
            textChunk = '';
            textCleared = true;
            textDirty = true;
            syncConOutMode();
            if (gopActive) emu.write(FB_ADDR, new Uint8Array(FB_SIZE));
            return EFI_SUCCESS;
        }));
        mem.writeU64(conOutAddr + 56n, makeStub('ConOut.SetCursorPosition', ({ rdx, r8 }) => {
            cursorX = Math.max(0, Number(rdx));
            cursorY = Math.max(0, Number(r8));
            ensureRow(cursorY);
            syncConOutMode();
            return EFI_SUCCESS;
        }));
        mem.writeU64(conOutAddr + 64n, makeStub('ConOut.EnableCursor', ({ rdx }) => {
            mem.writeU32(conOutMode + 20n, rdx ? 1 : 0);
            return EFI_SUCCESS;
        }));
        mem.writeU64(conOutAddr + 72n, conOutMode);

        // --- ConIn ---
        const conInAddr = TABLES_ADDR + 0x2200n;
        mem.writeU64(conInAddr + 0n, makeStub('ConIn.Reset', () => {
            keyQueue = [];
            notReadyCount = 0;
            return EFI_SUCCESS;
        }));
        mem.writeU64(conInAddr + 8n, makeStub('ConIn.ReadKeyStroke', ({ rdx }) => {
            if (keyQueue.length === 0) {
                notReadyCount++;
                if (notReadyCount > 20) sliceDelayMs = 33;
                return EFI_NOT_READY;
            }
            notReadyCount = 0;
            const k = keyQueue.shift();
            mem.writeU16(rdx + 0n, k.scan || 0);
            mem.writeU16(rdx + 2n, k.char || 0);
            return EFI_SUCCESS;
        }));
        mem.writeU64(conInAddr + 16n, WAIT_KEY_EVENT);

        // --- Runtime Services ---
        const rtAddr = TABLES_ADDR + 0x2800n;
        writeHeader(rtAddr, 0x56524553544E5552n, 0x00020046, 136); // "RUNTSERV"
        const rtNames = [
            'GetTime', 'SetTime', 'GetWakeupTime', 'SetWakeupTime', 'SetVirtualAddressMap',
            'ConvertPointer', 'GetVariable', 'GetNextVariableName', 'SetVariable',
            'GetNextHighMonotonicCount', 'ResetSystem', 'UpdateCapsule',
            'QueryCapsuleCapabilities', 'QueryVariableInfo'
        ];
        rtNames.forEach((name, idx) => {
            let fn = () => { diag(`[UEFI UNIMPLEMENTED] RT.${name}()`); return EFI_UNSUPPORTED; };
            if (name === 'GetTime') fn = ({ rcx }) => {
                const d = new Date();
                mem.writeU16(rcx + 0n, d.getUTCFullYear());
                emu.write(rcx + 2n, new Uint8Array([d.getUTCMonth() + 1, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), 0]));
                mem.writeU32(rcx + 8n, d.getUTCMilliseconds() * 1000000);
                return EFI_SUCCESS;
            };
            if (name === 'GetVariable') fn = () => EFI_NOT_FOUND;
            if (name === 'ResetSystem') fn = () => { diag('[UEFI] ResetSystem()'); emu.stop(); return EFI_SUCCESS; };
            mem.writeU64(rtAddr + BigInt(24 + idx * 8), makeStub(`RT.${name}`, fn));
        });

        const resolveProtocol = (guid) => {
            if (guid === GOP_GUID) return gopAddr;
            if (guid === LOADED_IMAGE_GUID) return loadedImageAddr;
            if (guid === SIMPLE_TXT_IN_GUID) return conInAddr;
            if (guid === SIMPLE_TXT_OUT_GUID) return conOutAddr;
            return null;
        };

        // --- Boot Services ---
        const bsAddr = TABLES_ADDR + 0x3000n;
        writeHeader(bsAddr, 0x56524553544F4F42n, 0x00020046, 376); // "BOOTSERV"
        const bsNames = [
            'RaiseTPL', 'RestoreTPL', 'AllocatePages', 'FreePages', 'GetMemoryMap', 'AllocatePool', 'FreePool',
            'CreateEvent', 'SetTimer', 'WaitForEvent', 'SignalEvent', 'CloseEvent', 'CheckEvent',
            'InstallProtocolInterface', 'ReinstallProtocolInterface', 'UninstallProtocolInterface',
            'HandleProtocol', 'Reserved', 'RegisterProtocolNotify', 'LocateHandle', 'LocateDevicePath',
            'InstallConfigurationTable', 'LoadImage', 'StartImage', 'Exit', 'UnloadImage', 'ExitBootServices',
            'GetNextMonotonicCount', 'Stall', 'SetWatchdogTimer', 'ConnectController', 'DisconnectController',
            'OpenProtocol', 'CloseProtocol', 'OpenProtocolInformation', 'ProtocolsPerHandle',
            'LocateHandleBuffer', 'LocateProtocol', 'InstallMultipleProtocolInterfaces',
            'UninstallMultipleProtocolInterfaces', 'CalculateCrc32', 'CopyMem', 'SetMem', 'CreateEventEx'
        ];
        bsNames.forEach((name, idx) => {
            let fn = () => { diag(`[UEFI UNIMPLEMENTED] BS.${name}()`); return EFI_UNSUPPORTED; };
            if (name === 'RaiseTPL') fn = () => 4n;
            if (name === 'RestoreTPL' || name === 'FreePages' ||
                name === 'SetWatchdogTimer' || name === 'CloseProtocol' ||
                name === 'CloseEvent' || name === 'SetTimer') fn = () => EFI_SUCCESS;
            if (name === 'Stall') fn = ({ rcx }) => {
                stallCalls++;
                const ms = Number(rcx) / 1000;
                totalStallMs += ms;
                sliceDelayMs = Math.min(250, sliceDelayMs + ms);
                return EFI_SUCCESS;
            };
            if (name === 'AllocatePool') fn = ({ rdx, r8 }) => { mem.writeU64(r8, alloc(rdx)); return EFI_SUCCESS; };
            if (name === 'FreePool') fn = ({ rcx }) => { freeMem(rcx); return EFI_SUCCESS; };
            if (name === 'AllocatePages') fn = ({ r8, r9 }) => { mem.writeU64(r9, alloc(Number(r8) * 4096)); return EFI_SUCCESS; };
            if (name === 'GetMemoryMap') fn = ({ rcx, rdx, r8, r9, stackArg }) => {
                const needed = 96n; // 2 descriptors * 48 bytes
                const cur = mem.readU64(rcx);
                mem.writeU64(rcx, needed);
                if (r9) mem.writeU64(r9, 48n);
                const verPtr = stackArg(0);
                if (verPtr) mem.writeU32(verPtr, 1);
                if (cur < needed) return EFI_BUFFER_TOO_SMALL;
                if (r8) mem.writeU64(r8, 1n);
                // Descriptor 0: Conventional RAM (heap)
                mem.writeU32(rdx + 0n, 7);
                mem.writeU64(rdx + 8n, HEAP_BASE);
                mem.writeU64(rdx + 16n, HEAP_BASE);
                mem.writeU64(rdx + 24n, BigInt(HEAP_SIZE / 4096));
                mem.writeU64(rdx + 32n, 0xFn);
                // Descriptor 1: LoaderCode (image)
                mem.writeU32(rdx + 48n, 1);
                mem.writeU64(rdx + 56n, IMAGE_ADDR);
                mem.writeU64(rdx + 64n, IMAGE_ADDR);
                mem.writeU64(rdx + 72n, BigInt(imageSize / 4096));
                mem.writeU64(rdx + 80n, 0xFn);
                return EFI_SUCCESS;
            };
            if (name === 'CopyMem') fn = ({ rcx, rdx, r8 }) => { emu.write(rcx, emu.read(rdx, Number(r8))); return EFI_SUCCESS; };
            if (name === 'SetMem') fn = ({ rcx, rdx, r8 }) => { emu.write(rcx, new Uint8Array(Number(rdx)).fill(Number(r8) & 0xFF)); return EFI_SUCCESS; };
            if (name === 'CheckEvent') fn = ({ rcx }) => (rcx === WAIT_KEY_EVENT && keyQueue.length === 0) ? EFI_NOT_READY : EFI_SUCCESS;
            if (name === 'WaitForEvent') fn = ({ rcx, rdx, r8 }) => {
                if (r8) mem.writeU64(r8, 0n);
                if (rcx >= 1n && rdx && mem.readU64(rdx) === WAIT_KEY_EVENT && keyQueue.length === 0) {
                    sliceDelayMs = 33;
                }
                return EFI_SUCCESS;
            };
            if (name === 'CreateEvent' || name === 'CreateEventEx') fn = ({ stackArg }) => {
                const evPtr = name === 'CreateEvent' ? stackArg(0) : stackArg(1);
                if (evPtr) mem.writeU64(evPtr, alloc(8));
                return EFI_SUCCESS;
            };
            if (name === 'LocateProtocol') fn = ({ rcx, r8 }) => {
                const guid = mem.readGuid(rcx);
                const iface = resolveProtocol(guid);
                if (iface) { mem.writeU64(r8, iface); return EFI_SUCCESS; }
                diag(`[UEFI] LocateProtocol(${guid}) -> NOT_FOUND`);
                return EFI_NOT_FOUND;
            };
            if (name === 'HandleProtocol' || name === 'OpenProtocol') fn = ({ rdx, r8 }) => {
                const guid = mem.readGuid(rdx);
                const iface = resolveProtocol(guid);
                if (iface) { mem.writeU64(r8, iface); return EFI_SUCCESS; }
                diag(`[UEFI] ${name}(${guid}) -> UNSUPPORTED`);
                return EFI_UNSUPPORTED;
            };
            if (name === 'LocateHandle') fn = ({ rdx, r9, stackArg }) => {
                const guid = rdx ? mem.readGuid(rdx) : '';
                if (!resolveProtocol(guid)) return EFI_NOT_FOUND;
                const curSize = mem.readU64(r9);
                mem.writeU64(r9, 8n);
                if (curSize < 8n) return EFI_BUFFER_TOO_SMALL;
                mem.writeU64(stackArg(0), CONOUT_HANDLE);
                return EFI_SUCCESS;
            };
            if (name === 'LocateHandleBuffer') fn = ({ rdx, r9, stackArg }) => {
                const guid = mem.readGuid(rdx);
                if (!resolveProtocol(guid)) return EFI_NOT_FOUND;
                mem.writeU64(r9, 1n);
                const buf = alloc(8); mem.writeU64(buf, CONOUT_HANDLE);
                mem.writeU64(stackArg(0), buf);
                return EFI_SUCCESS;
            };
            if (name === 'Exit') fn = () => { emu.stop(); return EFI_SUCCESS; };
            mem.writeU64(bsAddr + BigInt(24 + idx * 8), makeStub(`BS.${name}`, fn));
        });

        // --- EFI_SYSTEM_TABLE ---
        const stAddr = TABLES_ADDR + 0x4000n;
        const vendorStr = TABLES_ADDR + 0x4200n;
        mem.writeUtf16Z(vendorStr, 'WebUEFI');
        writeHeader(stAddr, 0x5453595320494249n, 0x00020046, 120); // "IBI SYST"
        mem.writeU64(stAddr + 24n, vendorStr);
        mem.writeU32(stAddr + 32n, 0x00010000);
        mem.writeU64(stAddr + 40n, CONIN_HANDLE);
        mem.writeU64(stAddr + 48n, conInAddr);
        mem.writeU64(stAddr + 56n, CONOUT_HANDLE);
        mem.writeU64(stAddr + 64n, conOutAddr);
        mem.writeU64(stAddr + 72n, CONOUT_HANDLE);
        mem.writeU64(stAddr + 80n, conOutAddr);
        mem.writeU64(stAddr + 88n, rtAddr);
        mem.writeU64(stAddr + 96n, bsAddr);
        mem.writeU64(stAddr + 104n, 0n);
        mem.writeU64(stAddr + 112n, TABLES_ADDR + 0x7000n);

        const { entryPoint, imageSize } = loadPE32Plus(arrayBuffer, emu, mem);

        const devPathAddr = TABLES_ADDR + 0x5500n;
        emu.write(devPathAddr, new Uint8Array([0x7F, 0xFF, 0x04, 0x00]));

        const loadedImageAddr = TABLES_ADDR + 0x5600n;
        mem.writeU32(loadedImageAddr + 0n, 0x1000);
        mem.writeU64(loadedImageAddr + 16n, stAddr);
        mem.writeU64(loadedImageAddr + 24n, DEVICE_HANDLE);
        mem.writeU64(loadedImageAddr + 32n, devPathAddr);
        mem.writeU64(loadedImageAddr + 64n, IMAGE_ADDR);
        mem.writeU64(loadedImageAddr + 72n, BigInt(imageSize));
        mem.writeU32(loadedImageAddr + 80n, 1);
        mem.writeU32(loadedImageAddr + 84n, 2);
        mem.writeU64(loadedImageAddr + 88n, makeStub('LoadedImage.Unload', () => EFI_SUCCESS));

        const { X86_REG_RCX, X86_REG_RDX, X86_REG_RAX, X86_REG_RSP, X86_REG_RIP } = uc;
        const rspInit = STACK_BASE + BigInt(STACK_SIZE - 0x100);
        mem.writeU64(rspInit, EXIT_ADDR);
        emu.write64(X86_REG_RSP, rspInit);
        emu.write64(X86_REG_RCX, IMAGE_HANDLE);
        emu.write64(X86_REG_RDX, stAddr);

        // Enable SSE (CR4.OSFXSR | CR4.OSXMMEXCPT) if exposed
        try {
            if (uc.X86_REG_CR4 !== undefined) {
                emu.write64(uc.X86_REG_CR4, emu.read64(uc.X86_REG_CR4) | 0x600n);
            }
        } catch (_) { }

        tSetup = performance.now();
        let rip = entryPoint;
        running = true;
        let lastFrameAt = 0;
        diag(`Starting efi_main at 0x${rip.toString(16)}...`);
        flushOutputs(null);

        const yieldChannel = new MessageChannel();
        yieldChannel.port1.onmessage = step;
        const scheduleNext = (delayMs) => {
            if (delayMs > 0) setTimeout(step, Math.round(delayMs));
            else yieldChannel.port2.postMessage(null);
        };

        function step() {
            if (!running) {
                flushOutputs(emu);
                self.postMessage({ type: 'status', done: true, aborted: true });
                return;
            }
            try {
                const tickStart = performance.now();
                while (running) {
                    sliceDelayMs = 0;
                    emu.startSlice(rip, EXIT_ADDR, SLICE_INSNS);
                    rip = emu.read64(X86_REG_RIP);

                    if (rip === EXIT_ADDR || !running) {
                        const exitCode = emu.read64(X86_REG_RAX);
                        flushOutputs(emu);
                        console.debug(`[UEFI TIMING] exited=${(performance.now() - t0).toFixed(1)}ms`);
                        self.postMessage({
                            type: 'status',
                            done: true,
                            exitCode: exitCode.toString(),
                            message: `efi_main exited with RAX=0x${exitCode.toString(16)}\n`
                        });
                        running = false;
                        return;
                    }
                    if (sliceDelayMs > 0 || performance.now() - tickStart >= TICK_BUDGET_MS) break;
                }

                const now = performance.now();
                const due = now - lastFrameAt >= 50;
                flushOutputs(due ? emu : null);
                if (due) lastFrameAt = now;

                scheduleNext(sliceDelayMs);
            } catch (err) {
                running = false;
                flushOutputs(emu);
                let msg = `[EMULATION STOPPED] ${err.message || err}\n`;
                try {
                    const faultRip = emu.read64(X86_REG_RIP);
                    msg += `  RIP=0x${faultRip.toString(16)} (RVA=0x${(faultRip - IMAGE_ADDR).toString(16)})\n`;
                    msg += `  RSP=0x${emu.read64(X86_REG_RSP).toString(16)} RAX=0x${emu.read64(X86_REG_RAX).toString(16)}\n`;
                    msg += `  RCX=0x${emu.read64(X86_REG_RCX).toString(16)} RDX=0x${emu.read64(X86_REG_RDX).toString(16)}\n`;
                } catch (_) { }
                self.postMessage({ type: 'status', done: true, error: msg, message: msg });
            }
        }
        step();
    }

    self.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === 'start') startEmulation(m.buf, m.width, m.height);
        else if (m.type === 'stop') running = false;
        else if (m.type === 'key') keyQueue.push(m.key);
    };
}

function getWorkerUrl() {
    if (!cache.workerUrl) {
        const blob = new Blob([`(${workerMain.toString()})()`], { type: 'application/javascript' });
        cache.workerUrl = URL.createObjectURL(blob);
    }
    return cache.workerUrl;
}

function warmWorker() {
    if (!cache.standbyWorker) {
        cache.standbyWorker = new Worker(getWorkerUrl());
    }
}

setTimeout(warmWorker, 300);

export function runEfiInBrowser(efiFile, onOutput, options = {}, heightArg) {
    const fbWidth = Math.max(1, Math.floor(Number(typeof options === 'number' ? options : (options?.width ?? 320)) || 320));
    const fbHeight = Math.max(1, Math.floor(Number(typeof options === 'number' ? (heightArg ?? 200) : (options?.height ?? 200)) || 200));

    let aborted = false;
    let worker = null;

    const abort = () => {
        if (aborted) return;
        aborted = true;
        if (worker) {
            worker.postMessage({ type: 'stop' });
            worker.terminate();
            worker = null;
            warmWorker();
            onOutput({ type: 'status', done: true, aborted: true, message: 'Aborted by caller.\n' });
        }
    };
    abort.sendKey = (key) => {
        if (worker && !aborted) worker.postMessage({ type: 'key', key });
    };

    (async () => {
        let buf;
        if (efiFile instanceof ArrayBuffer) {
            buf = efiFile;
        } else if (ArrayBuffer.isView(efiFile)) {
            buf = efiFile.buffer.slice(efiFile.byteOffset, efiFile.byteOffset + efiFile.byteLength);
        } else {
            const key = `${efiFile.name || 'blob'}:${efiFile.size}:${efiFile.lastModified || 0}`;
            if (cache.buffers.has(key)) {
                buf = cache.buffers.get(key);
            } else {
                buf = await efiFile.arrayBuffer();
                if (cache.buffers.size >= 10) cache.buffers.delete(cache.buffers.keys().next().value);
                cache.buffers.set(key, buf);
            }
        }

        if (aborted) return;

        worker = cache.standbyWorker || new Worker(getWorkerUrl());
        cache.standbyWorker = null;

        worker.onmessage = (ev) => {
            if (aborted) return;
            const m = ev.data;
            if (m.type === 'text') {
                onOutput({
                    type: 'text',
                    text: m.text,
                    fullText: m.fullText,
                    runs: m.runs,
                    screenBg: m.screenBg,
                    cleared: m.cleared
                });
            } else if (m.type === 'image') {
                const rgba = new Uint8ClampedArray(m.fb.buffer);
                const imageData = new ImageData(rgba, m.width, m.height);
                onOutput({ type: 'image', imageData, width: m.width, height: m.height });
            } else if (m.type === 'status') {
                onOutput({
                    type: 'status',
                    message: m.message,
                    done: !!m.done,
                    aborted: !!m.aborted,
                    exitCode: m.exitCode !== undefined ? BigInt(m.exitCode) : undefined,
                    error: m.error
                });
                if (m.done && worker) {
                    worker.terminate();
                    worker = null;
                    warmWorker();
                }
            }
        };
        worker.onerror = (err) => {
            if (!aborted) onOutput({ type: 'status', done: true, error: err.message, message: `[WORKER ERROR] ${err.message}\n` });
        };

        const transferBuf = buf.slice(0);
        worker.postMessage({ type: 'start', buf: transferBuf, width: fbWidth, height: fbHeight }, [transferBuf]);
    })();

    return abort;
}