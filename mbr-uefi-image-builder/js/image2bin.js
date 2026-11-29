export const DEFAULT_IMAGE_WIDTH = 320;
export const DEFAULT_IMAGE_HEIGHT = 200;
export const MAXIMUM_IMAGE_SIZE = 100 * 1024;
export const MAXIMUM_MBR_SIZE = 20 * 1024;
export const MBR_SECTOR_SIZE = 512;
export const MAX_COMPRESSED_MBR_PAYLOAD = MAXIMUM_MBR_SIZE - MBR_SECTOR_SIZE; // 19,968 bytes

/**
 * Port of ConvertBmp2Bin from image2bin.pas
 * Converts 320x200 RGBA ImageData into palette-indexed binary format:
 * [1 byte colorCount][colorCount * 3 bytes (6-bit R,G,B)][64000 bytes pixel indices]
 */
export function convertImageDataToBin(imageData) {
    const { width, height, data } = imageData;
    const pixelCount = width * height;

    // 1. Count unique RGB occurrences
    const colorCounts = new Map();
    const pixelRGBs = new Uint32Array(pixelCount);

    for (let i = 0; i < pixelCount; i++) {
        const offset = i * 4;
        const r = data[offset];
        const g = data[offset + 1];
        const b = data[offset + 2];
        const rgb = (r << 16) | (g << 8) | b;
        pixelRGBs[i] = rgb;
        colorCounts.set(rgb, (colorCounts.get(rgb) || 0) + 1);
    }

    const totalUniqueColors = colorCounts.size;
    let paletteList;

    if (totalUniqueColors <= 255) {
        paletteList = Array.from(colorCounts.keys()).map((rgb) => [
            (rgb >> 16) & 0xFF,
            (rgb >> 8) & 0xFF,
            rgb & 0xFF
        ]);
    } else {
        // 2. Median Cut quantization to 255 colors
        const makeBucket = (entries) => {
            let minR = 255, maxR = 0;
            let minG = 255, maxG = 0;
            let minB = 255, maxB = 0;
            let totalWeight = 0;

            for (let i = 0; i < entries.length; i++) {
                const e = entries[i];
                if (e.r < minR) minR = e.r;
                if (e.r > maxR) maxR = e.r;
                if (e.g < minG) minG = e.g;
                if (e.g > maxG) maxG = e.g;
                if (e.b < minB) minB = e.b;
                if (e.b > maxB) maxB = e.b;
                totalWeight += e.count;
            }

            const rRange = maxR - minR;
            const gRange = maxG - minG;
            const bRange = maxB - minB;
            const score = entries.length > 1
                ? Math.max(rRange * 0.9, gRange * 1.0, bRange * 0.75)
                : -1;

            return { entries, totalWeight, rRange, gRange, bRange, score };
        };

        const initialEntries = new Array(totalUniqueColors);
        let idx = 0;
        for (const [rgb, count] of colorCounts.entries()) {
            initialEntries[idx++] = {
                r: (rgb >> 16) & 0xFF,
                g: (rgb >> 8) & 0xFF,
                b: rgb & 0xFF,
                count
            };
        }

        const buckets = [makeBucket(initialEntries)];

        while (buckets.length < 255) {
            let bestIdx = -1;
            let bestScore = -1;
            for (let i = 0; i < buckets.length; i++) {
                if (buckets[i].score > bestScore) {
                    bestScore = buckets[i].score;
                    bestIdx = i;
                }
            }
            if (bestIdx === -1) break;

            const bucket = buckets[bestIdx];
            const { entries, totalWeight, rRange, gRange, bRange } = bucket;

            if (gRange >= rRange && gRange >= bRange) {
                entries.sort((a, b) => a.g - b.g);
            } else if (rRange >= bRange) {
                entries.sort((a, b) => a.r - b.r);
            } else {
                entries.sort((a, b) => a.b - b.b);
            }

            const halfWeight = totalWeight / 2;
            let acc = 0;
            let splitAt = entries.length - 1;
            for (let i = 0; i < entries.length - 1; i++) {
                acc += entries[i].count;
                if (acc >= halfWeight) {
                    splitAt = i + 1;
                    break;
                }
            }

            const left = entries.slice(0, splitAt);
            const right = entries.slice(splitAt);
            buckets[bestIdx] = makeBucket(left);
            buckets.push(makeBucket(right));
        }

        paletteList = buckets.map((bucket) => {
            let sumR = 0, sumG = 0, sumB = 0;
            for (let i = 0; i < bucket.entries.length; i++) {
                const e = bucket.entries[i];
                sumR += e.r * e.count;
                sumG += e.g * e.count;
                sumB += e.b * e.count;
            }
            const w = bucket.totalWeight;
            return [
                Math.round(sumR / w),
                Math.round(sumG / w),
                Math.round(sumB / w)
            ];
        });
    }

    // 3. Convert to 6-bit VGA DAC (0..63) and deduplicate identical entries
    const dacSeen = new Set();
    const dacR = [];
    const dacG = [];
    const dacB = [];
    const paletteR = [];
    const paletteG = [];
    const paletteB = [];

    for (let i = 0; i < paletteList.length; i++) {
        const dr = Math.min(63, Math.round((paletteList[i][0] * 63) / 255));
        const dg = Math.min(63, Math.round((paletteList[i][1] * 63) / 255));
        const db = Math.min(63, Math.round((paletteList[i][2] * 63) / 255));
        const key = (dr << 12) | (dg << 6) | db;

        if (!dacSeen.has(key)) {
            dacSeen.add(key);
            dacR.push(dr);
            dacG.push(dg);
            dacB.push(db);
            // Match actual 8-bit VGA DAC output
            paletteR.push((dr << 2) | (dr >> 4));
            paletteG.push((dg << 2) | (dg >> 4));
            paletteB.push((db << 2) | (db >> 4));
        }
    }

    const colorCount = dacR.length;

    // 4. Allocate output stream: 1 + colorCount * 3 + pixelCount
    const out = new Uint8Array(1 + colorCount * 3 + pixelCount);
    let outIdx = 0;

    out[outIdx++] = colorCount;

    for (let i = 0; i < colorCount; i++) {
        out[outIdx++] = dacR[i];
        out[outIdx++] = dacG[i];
        out[outIdx++] = dacB[i];
    }

    // 5. Map pixels to nearest VGA color using perceptual (redmean) distance
    const nearestCache = new Map();

    for (let i = 0; i < pixelCount; i++) {
        const rgb = pixelRGBs[i];
        let bestIdx = nearestCache.get(rgb);

        if (bestIdx === undefined) {
            const r = (rgb >> 16) & 0xFF;
            const g = (rgb >> 8) & 0xFF;
            const b = rgb & 0xFF;

            bestIdx = 0;
            let bestDist = Infinity;

            for (let c = 0; c < colorCount; c++) {
                const pr = paletteR[c];
                const pg = paletteG[c];
                const pb = paletteB[c];
                const rMean = (r + pr) >> 1;
                const dr = r - pr;
                const dg = g - pg;
                const db = b - pb;
                const dist =
                    (((512 + rMean) * dr * dr) >> 8) +
                    4 * dg * dg +
                    (((767 - rMean) * db * db) >> 8);
                if (dist < bestDist) {
                    bestDist = dist;
                    bestIdx = c;
                }
            }
            nearestCache.set(rgb, bestIdx);
        }

        out[outIdx++] = bestIdx;
    }

    return {
        binData: out,
        paletteCount: colorCount,
        totalUniqueColors
    };
}

/**
 * Port of CompressBin from image2bin.pas
 * LZ77 + literal run compression matching the 16-bit MBRCode decompressor.
 * Uses a 4-byte hash chain for instant browser performance while preserving exact tie-breaking.
 */
export function compressBin(buffer) {
    const BUFFER_SIZE = 65536;
    const LMIN = 4;
    const LMAX = 32767;
    const fsize = buffer.length;

    if (fsize <= 0 || fsize > BUFFER_SIZE) {
        return null;
    }

    const out = [];
    const literals = new Uint8Array(BUFFER_SIZE);
    let bi = 0;
    let pos = 0;

    // 4-byte hash table for O(1) candidate lookup within 32767-byte lookback window
    const HASH_BITS = 16;
    const HASH_SIZE = 1 << HASH_BITS;
    const HASH_MASK = HASH_SIZE - 1;
    const head = new Int32Array(HASH_SIZE).fill(-1);
    const prev = new Int32Array(BUFFER_SIZE).fill(-1);

    const hash4 = (idx) => {
        const v = (buffer[idx] << 24) ^ (buffer[idx + 1] << 16) ^ (buffer[idx + 2] << 8) ^ buffer[idx + 3];
        return ((v * 2654435761) >>> (32 - HASH_BITS)) & HASH_MASK;
    };

    const insertHash = (idx) => {
        if (idx + 3 < fsize) {
            const h = hash4(idx);
            prev[idx] = head[h];
            head[h] = idx;
        }
    };

    const flushLiterals = () => {
        let bs = 0;
        while (bi > 0) {
            const bx = bi > 128 ? 128 : bi;
            out.push(0x80 | (bx - 1));
            for (let k = 0; k < bx; k++) {
                out.push(literals[bs + k]);
            }
            bi -= bx;
            bs += bx;
        }
    };

    while (pos < fsize) {
        let ml = 0;
        let mp2 = 0;

        if (pos + 3 < fsize) {
            const h = hash4(pos);
            let pStart = head[h];
            const minP = pos > 32767 ? pos - 32767 : 0;

            while (pStart >= minP) {
                // Quick check on 4 bytes and current best length byte before full scan
                if (
                    buffer[pStart] === buffer[pos] &&
                    buffer[pStart + 1] === buffer[pos + 1] &&
                    buffer[pStart + 2] === buffer[pos + 2] &&
                    buffer[pStart + 3] === buffer[pos + 3]
                ) {
                    let l = 4;
                    while (l < LMAX && pos + l < fsize && buffer[pStart + l] === buffer[pos + l]) {
                        l++;
                    }
                    // Strictly > because backward scan visits largest pStart first (matching forward >=)
                    if (l > ml) {
                        ml = l;
                        mp2 = pos - pStart;
                        if (ml === LMAX || pos + ml === fsize) break;
                    }
                }
                pStart = prev[pStart];
            }
        }

        if (ml >= LMIN) {
            flushLiterals();

            if (ml < 64) {
                out.push(ml & 0xFF);
            } else {
                const ml3 = 0x4000 | ml;
                out.push((ml3 >> 8) & 0xFF);
                out.push(ml3 & 0xFF);
            }

            // Little-endian 16-bit distance
            out.push(mp2 & 0xFF);
            out.push((mp2 >> 8) & 0xFF);

            for (let k = 0; k < ml; k++) {
                insertHash(pos + k);
            }
            pos += ml;
        } else {
            literals[bi++] = buffer[pos];
            insertHash(pos);
            pos++;
        }
    }

    flushLiterals();
    return new Uint8Array(out);
}

/**
 * Converts 320x200 RGBA ImageData into a standard Windows 24-bit bottom-up BMP (192,054 bytes).
 * Header starts with 42 4D 36 EE 02 00 ("BM" + size 192054).
 */
export function build24BitBmp(imageData) {
    const width = imageData.width;
    const height = imageData.height;
    const src = imageData.data;

    const rowSize = Math.ceil((width * 3) / 4) * 4; // 960 bytes for width=320 (no padding)
    const pixelDataSize = rowSize * height;         // 192,000 bytes
    const headerSize = 54;
    const totalSize = headerSize + pixelDataSize;   // 192,054 bytes (0x0002EE36)

    const bmp = new Uint8Array(totalSize);
    const view = new DataView(bmp.buffer);

    // BITMAPFILEHEADER (14 bytes)
    bmp[0] = 0x42; // 'B'
    bmp[1] = 0x4D; // 'M'
    view.setUint32(2, totalSize, true);
    view.setUint32(6, 0, true);
    view.setUint32(10, headerSize, true);

    // BITMAPINFOHEADER (40 bytes)
    view.setUint32(14, 40, true);
    view.setInt32(18, width, true);
    view.setInt32(22, height, true); // positive = bottom-up
    view.setUint16(26, 1, true);
    view.setUint16(28, 24, true);
    view.setUint32(30, 0, true);     // BI_RGB
    view.setUint32(34, pixelDataSize, true);
    view.setInt32(38, 0, true);
    view.setInt32(42, 0, true);
    view.setUint32(46, 0, true);
    view.setUint32(50, 0, true);

    // BGR bottom-up pixels
    let dstOffset = headerSize;
    for (let y = height - 1; y >= 0; y--) {
        const rowStart = y * width * 4;
        for (let x = 0; x < width; x++) {
            const s = rowStart + x * 4;
            bmp[dstOffset++] = src[s + 2]; // B
            bmp[dstOffset++] = src[s + 1]; // G
            bmp[dstOffset++] = src[s];     // R
        }
    }

    return bmp;
}