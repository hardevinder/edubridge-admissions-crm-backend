// Server-side page preparation for SmartScan: EXIF auto-rotation, optional
// manual rotation, contrast normalisation, size capping, and quality checks
// (blur via variance of the Laplacian, exposure, resolution).

const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');

const MAX_EDGE = Number(process.env.SMARTSCAN_MAX_EDGE_PX || 2400);
const BLUR_THRESHOLD = Number(process.env.SMARTSCAN_BLUR_THRESHOLD || 60);

async function quality(buffer) {
    const img = sharp(buffer, { failOn: 'error' }).rotate();
    const meta = await img.metadata();
    const small = img.clone().greyscale().resize({ width: 900, withoutEnlargement: true });
    const stats = await small.stats();
    const lap = await small.clone()
        .convolve({ width: 3, height: 3, kernel: [0, 1, 0, 1, -4, 1, 0, 1, 0], scale: 1, offset: 128 })
        .raw()
        .toBuffer();

    let mean = 0;
    for (const v of lap) mean += v;
    mean /= lap.length;
    let variance = 0;
    for (const v of lap) variance += (v - mean) ** 2;
    variance /= lap.length;

    const brightness = stats.channels[0].mean;
    const width = meta.autoOrient?.width || meta.width;
    const height = meta.autoOrient?.height || meta.height;
    const warnings = [];
    if (variance < BLUR_THRESHOLD) warnings.push('BLURRY');
    if (brightness < 70) warnings.push('TOO_DARK');
    if (brightness > 248) warnings.push('OVEREXPOSED');
    if (Math.min(width, height) < 700) warnings.push('LOW_RESOLUTION');

    return {
        width,
        height,
        sharpness: Number(variance.toFixed(1)),
        brightness: Number(brightness.toFixed(1)),
        warnings,
        acceptable: !warnings.includes('BLURRY') && !warnings.includes('LOW_RESOLUTION')
    };
}

async function prepare(buffer, { rotate = 0, enhance = true } = {}) {
    let img = sharp(buffer, { failOn: 'error' }).rotate();
    if ([90, 180, 270].includes(Number(rotate))) img = img.rotate(Number(rotate));
    img = img.resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true });
    if (enhance) img = img.normalise({ lower: 1, upper: 99 }).sharpen({ sigma: 0.8 });
    const out = await img.jpeg({ quality: 85, mozjpeg: true }).toBuffer();
    return { buffer: out, mime: 'image/jpeg' };
}

async function splitPdf(buffer, maxPages = Number(process.env.SMARTSCAN_MAX_PDF_PAGES || 50)) {
    const source = await PDFDocument.load(buffer, { ignoreEncryption: false });
    const count = source.getPageCount();
    if (count > maxPages) {
        const error = new Error(`PDF has ${count} pages; the limit is ${maxPages}`);
        error.status = 400;
        throw error;
    }
    const pages = [];
    for (let i = 0; i < count; i += 1) {
        const doc = await PDFDocument.create();
        const [page] = await doc.copyPages(source, [i]);
        doc.addPage(page);
        pages.push(Buffer.from(await doc.save()));
    }
    return pages;
}

module.exports = { quality, prepare, splitPdf };
