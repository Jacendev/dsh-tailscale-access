/**
 * Minimal QR encoder (byte mode, error-correction level M, versions
 * 1–10) rendering to SVG — enough for a login URL of ~100 bytes, which
 * lands around version 7. Written against the QR Code 2005 spec
 * structure (capacity/block table: Thonky QR tutorial appendix;
 * placement/masking/penalty rules per spec). No external dependency:
 * the plugin already avoids runtime installs, and a QR is exactly the
 * kind of small pure function that should not need one.
 *
 * The output matrix is verified by decoding with an independent
 * reader (zbarimg) in tests/dev checks.
 */
/** Version 1–10, ECC level M (index 0 = version 1). */
const BLOCK_TABLE_M = [
    { ecPerBlock: 10, groups: [[1, 16]] },
    { ecPerBlock: 16, groups: [[1, 28]] },
    { ecPerBlock: 26, groups: [[1, 44]] },
    { ecPerBlock: 18, groups: [[2, 32]] },
    { ecPerBlock: 24, groups: [[2, 43]] },
    { ecPerBlock: 16, groups: [[4, 27]] },
    { ecPerBlock: 18, groups: [[4, 31]] },
    { ecPerBlock: 22, groups: [[2, 38], [2, 39]] },
    { ecPerBlock: 22, groups: [[3, 36], [2, 37]] },
    { ecPerBlock: 26, groups: [[4, 43], [1, 44]] },
];
const ALIGNMENT_CENTERS = [
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
];
/* Galois field GF(2^8) with primitive polynomial 0x11D. */
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
    let x = 1;
    for (let i = 0; i < 255; i++) {
        GF_EXP[i] = x;
        GF_LOG[x] = i;
        x <<= 1;
        if (x & 0x100)
            x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++)
        GF_EXP[i] = GF_EXP[i - 255];
}
function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}
function rsDivisor(degree) {
    const result = new Array(degree).fill(0);
    result[degree - 1] = 1;
    let root = 1;
    for (let i = 0; i < degree; i++) {
        for (let j = 0; j < result.length; j++) {
            result[j] = gfMul(result[j], root);
            if (j + 1 < result.length)
                result[j] = result[j] ^ result[j + 1];
        }
        root = gfMul(root, 0x02);
    }
    return result;
}
function rsRemainder(data, divisor) {
    const result = new Array(divisor.length).fill(0);
    for (const b of data) {
        const factor = b ^ result.shift();
        result.push(0);
        for (let i = 0; i < divisor.length; i++) {
            result[i] = result[i] ^ gfMul(divisor[i], factor);
        }
    }
    return result;
}
/** Accumulate bits MSB-first. */
class BitBuffer {
    bits = [];
    appendBits(value, length) {
        for (let i = length - 1; i >= 0; i--)
            this.bits.push(((value >>> i) & 1) !== 0);
    }
    get length() {
        return this.bits.length;
    }
}
function totalDataCodewords(version) {
    return BLOCK_TABLE_M[version - 1].groups.reduce((sum, [count, per]) => sum + count * per, 0);
}
/** Smallest version (1–10) whose M-level capacity holds `byteLength` bytes. */
export function qrVersionForBytes(byteLength) {
    for (let version = 1; version <= 10; version++) {
        const lengthBits = version <= 9 ? 8 : 16;
        if (4 + lengthBits + byteLength * 8 <= totalDataCodewords(version) * 8)
            return version;
    }
    throw new Error(`input too long for QR versions 1-10 (${byteLength} bytes)`);
}
function buildDataCodewords(text, version) {
    const bytes = new TextEncoder().encode(text);
    const dataTotal = totalDataCodewords(version);
    const capacityBits = dataTotal * 8;
    const bb = new BitBuffer();
    bb.appendBits(0b0100, 4); // byte mode
    bb.appendBits(bytes.length, version <= 9 ? 8 : 16);
    for (const b of bytes)
        bb.appendBits(b, 8);
    // Terminator + byte alignment + EC/11 padding.
    const terminator = Math.min(4, capacityBits - bb.length);
    bb.appendBits(0, terminator);
    while (bb.length % 8 !== 0)
        bb.appendBits(0, 1);
    for (let pad = 0xec; bb.length < capacityBits; pad ^= 0xec ^ 0x11) {
        bb.appendBits(pad, 8);
    }
    const codewords = [];
    for (let i = 0; i < bb.bits.length; i += 8) {
        let byte = 0;
        for (let j = 0; j < 8; j++)
            byte = (byte << 1) | (bb.bits[i + j] ? 1 : 0);
        codewords.push(byte);
    }
    return codewords;
}
function interleaveWithEcc(data, version) {
    const { ecPerBlock, groups } = BLOCK_TABLE_M[version - 1];
    const blocks = [];
    const eccBlocks = [];
    const divisor = rsDivisor(ecPerBlock);
    let offset = 0;
    for (const [count, perBlock] of groups) {
        for (let i = 0; i < count; i++) {
            const block = data.slice(offset, offset + perBlock);
            offset += perBlock;
            blocks.push(block);
            eccBlocks.push(rsRemainder(block, divisor));
        }
    }
    const bb = new BitBuffer();
    const maxDataLen = Math.max(...blocks.map((b) => b.length));
    for (let i = 0; i < maxDataLen; i++) {
        for (const block of blocks) {
            if (i < block.length)
                bb.appendBits(block[i], 8);
        }
    }
    for (let i = 0; i < ecPerBlock; i++) {
        for (const block of eccBlocks)
            bb.appendBits(block[i], 8);
    }
    return bb.bits;
}
const MASK_FUNCTIONS = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => (r * c) % 2 + (r * c) % 3 === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];
class QrMatrix {
    size;
    modules;
    isFunction;
    constructor(version) {
        this.size = version * 4 + 17;
        this.modules = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
        this.isFunction = Array.from({ length: this.size }, () => new Array(this.size).fill(false));
        this.drawFunctionPatterns(version);
    }
    setFunction(x, y, dark) {
        if (x < 0 || x >= this.size || y < 0 || y >= this.size)
            return;
        this.modules[y][x] = dark;
        this.isFunction[y][x] = true;
    }
    drawFunctionPatterns(version) {
        const size = this.size;
        // Timing patterns.
        for (let i = 0; i < size; i++) {
            this.setFunction(i, 6, i % 2 === 0);
            this.setFunction(6, i, i % 2 === 0);
        }
        // Finder patterns with separators.
        this.drawFinder(3, 3);
        this.drawFinder(size - 4, 3);
        this.drawFinder(3, size - 4);
        // Alignment patterns.
        const centers = ALIGNMENT_CENTERS[version - 1];
        for (const cy of centers) {
            for (const cx of centers) {
                const overlapsFinder = (cx < 9 && cy < 9) || (cx > size - 9 && cy < 9) || (cx < 9 && cy > size - 9);
                if (!overlapsFinder)
                    this.drawAlignment(cx, cy);
            }
        }
        // Reserve format modules (drawn for real after mask selection), the
        // dark module, and version information for version >= 7.
        this.drawFormatBits(0);
        if (version >= 7)
            this.drawVersionBits(version);
    }
    drawFinder(cx, cy) {
        for (let dy = -4; dy <= 4; dy++) {
            for (let dx = -4; dx <= 4; dx++) {
                const dist = Math.max(Math.abs(dx), Math.abs(dy));
                this.setFunction(cx + dx, cy + dy, dist !== 2 && dist !== 4);
            }
        }
    }
    drawAlignment(cx, cy) {
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                this.setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
            }
        }
    }
    drawFormatBits(mask) {
        // ECC level M = 00 in format information.
        const data = (0b00 << 3) | mask;
        let rem = data;
        for (let i = 0; i < 10; i++) {
            rem = (rem << 1) ^ (((rem >>> 9) & 1) !== 0 ? 0x537 : 0);
        }
        const bits = ((data << 10) | (rem & 0x3ff)) ^ 0x5412;
        const getBit = (i) => ((bits >>> i) & 1) !== 0;
        for (let i = 0; i <= 5; i++)
            this.setFunction(8, i, getBit(i));
        this.setFunction(8, 7, getBit(6));
        this.setFunction(8, 8, getBit(7));
        this.setFunction(7, 8, getBit(8));
        for (let i = 9; i < 15; i++)
            this.setFunction(14 - i, 8, getBit(i));
        for (let i = 0; i < 8; i++)
            this.setFunction(this.size - 1 - i, 8, getBit(i));
        for (let i = 8; i < 15; i++)
            this.setFunction(8, this.size - 15 + i, getBit(i));
        this.setFunction(8, this.size - 8, true); // always-dark module
    }
    drawVersionBits(version) {
        let rem = version;
        for (let i = 0; i < 12; i++) {
            rem = (rem << 1) ^ (((rem >>> 11) & 1) !== 0 ? 0x1f25 : 0);
        }
        const bits = (version << 12) | (rem & 0xfff);
        for (let i = 0; i < 18; i++) {
            const dark = ((bits >>> i) & 1) !== 0;
            const a = this.size - 11 + (i % 3);
            const b = Math.floor(i / 3);
            this.setFunction(a, b, dark);
            this.setFunction(b, a, dark);
        }
    }
    placeData(bits) {
        const size = this.size;
        let i = 0;
        for (let right = size - 1; right >= 1; right -= 2) {
            if (right === 6)
                right = 5;
            for (let vert = 0; vert < size; vert++) {
                for (let j = 0; j < 2; j++) {
                    const x = right - j;
                    const upward = ((right + 1) & 2) === 0;
                    const y = upward ? size - 1 - vert : vert;
                    if (!this.isFunction[y][x] && i < bits.length) {
                        this.modules[y][x] = bits[i++];
                    }
                }
            }
        }
    }
    applyMask(mask) {
        const fn = MASK_FUNCTIONS[mask];
        for (let y = 0; y < this.size; y++) {
            for (let x = 0; x < this.size; x++) {
                if (!this.isFunction[y][x] && fn(y, x)) {
                    this.modules[y][x] = !this.modules[y][x];
                }
            }
        }
    }
    matrix() {
        return this.modules;
    }
    penaltyScore() {
        const size = this.size;
        const get = (x, y) => this.modules[y][x];
        let result = 0;
        // Rule 1: runs of >= 5 same-color modules in rows/columns.
        const runPenalty = (line) => {
            let runColor = line[0];
            let runLen = 1;
            for (let i = 1; i < line.length; i++) {
                if (line[i] === runColor) {
                    runLen++;
                }
                else {
                    if (runLen >= 5)
                        result += 3 + (runLen - 5);
                    runColor = line[i];
                    runLen = 1;
                }
            }
            if (runLen >= 5)
                result += 3 + (runLen - 5);
        };
        for (let y = 0; y < size; y++)
            runPenalty(this.modules[y]);
        for (let x = 0; x < size; x++)
            runPenalty(this.modules.map((row) => row[x]));
        // Rule 2: 2x2 same-color blocks.
        for (let y = 0; y < size - 1; y++) {
            for (let x = 0; x < size - 1; x++) {
                const c = get(x, y);
                if (c === get(x + 1, y) && c === get(x, y + 1) && c === get(x + 1, y + 1))
                    result += 3;
            }
        }
        // Rule 3: finder-like patterns with a 4-module light border.
        const hasFinderLike = (line, start) => {
            if (start + 11 > line.length)
                return false;
            const seq = (offset, length, dark) => line.slice(start + offset, start + offset + length).every((v) => v === dark);
            return ((seq(0, 4, false) && seq(4, 1, true) && seq(5, 1, false) && seq(6, 3, true) && seq(9, 1, false) && seq(10, 1, true)) ||
                (seq(0, 1, true) && seq(1, 1, false) && seq(2, 3, true) && seq(5, 1, false) && seq(6, 1, true) && seq(7, 4, false)));
        };
        for (let y = 0; y < size; y++) {
            for (let x = 0; x + 11 <= size; x++) {
                if (hasFinderLike(this.modules[y], x))
                    result += 40;
            }
        }
        for (let x = 0; x < size; x++) {
            const col = this.modules.map((row) => row[x]);
            for (let y = 0; y + 11 <= size; y++) {
                if (hasFinderLike(col, y))
                    result += 40;
            }
        }
        // Rule 4: proportion of dark modules.
        let dark = 0;
        for (const row of this.modules)
            for (const v of row)
                if (v)
                    dark++;
        const total = size * size;
        const k = Math.floor((Math.abs(dark * 20 - total * 10) + total - 1) / total) - 1;
        if (k > 0)
            result += k * 40;
        return result;
    }
}
/**
 * Encode `text` (treated as UTF-8 bytes) into a QR module matrix
 * (true = dark), without quiet zone. Throws when the input exceeds
 * version 10-M capacity.
 */
export function qrModules(text) {
    const byteLength = new TextEncoder().encode(text).length;
    const version = qrVersionForBytes(byteLength);
    const data = buildDataCodewords(text, version);
    const finalBits = interleaveWithEcc(data, version);
    let best = null;
    let bestPenalty = Number.POSITIVE_INFINITY;
    for (let mask = 0; mask < 8; mask++) {
        const candidate = new QrMatrix(version);
        candidate.placeData(finalBits);
        candidate.applyMask(mask);
        candidate.drawFormatBits(mask);
        const penalty = candidate.penaltyScore();
        if (penalty < bestPenalty) {
            bestPenalty = penalty;
            best = candidate;
        }
    }
    return best.matrix();
}
/** Render the QR for `text` as a standalone SVG (quiet zone included). */
export function qrSvg(text, pixelSize = 260) {
    const modules = qrModules(text);
    const size = modules.length;
    const quiet = 4;
    const viewSize = size + quiet * 2;
    const rects = [];
    for (let y = 0; y < size; y++) {
        let runStart = -1;
        for (let x = 0; x <= size; x++) {
            const dark = x < size && modules[y][x];
            if (dark && runStart < 0)
                runStart = x;
            if (!dark && runStart >= 0) {
                rects.push(`<rect x="${runStart + quiet}" y="${y + quiet}" width="${x - runStart}" height="1"/>`);
                runStart = -1;
            }
        }
    }
    return (`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" ` +
        `width="${pixelSize}" height="${pixelSize}" shape-rendering="crispEdges" role="img">` +
        `<rect width="${viewSize}" height="${viewSize}" fill="#fff"/>` +
        `<g fill="#000">${rects.join('')}</g></svg>`);
}
