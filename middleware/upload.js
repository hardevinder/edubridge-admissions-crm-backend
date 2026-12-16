// Upload handling: memory storage with strict size/count limits, then
// content sniffing (magic bytes) so a renamed file cannot pass as an image.

const multer = require('multer');

const MAX_FILE_MB = Number(process.env.UPLOAD_MAX_FILE_MB || 15);
const MAX_FILES = Number(process.env.UPLOAD_MAX_FILES || 40);

function sniff(buffer) {
    const b = buffer;
    const ascii = (start, end) => b.subarray(start, end).toString('latin1');
    if (b.length < 12) return null;
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
    if (ascii(0, 5) === '%PDF-') return 'application/pdf';
    if (ascii(4, 8) === 'ftyp') {
        const brand = ascii(8, 12);
        if (['heic', 'heix', 'mif1', 'heif'].includes(brand)) return 'image/heic';
        if (['M4A ', 'mp42', 'isom', 'M4B ', 'dash', 'mp41'].includes(brand)) return 'audio/mp4';
    }
    if (ascii(0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
    if (ascii(0, 4) === 'OggS') return 'audio/ogg';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
    if (ascii(0, 4) === 'PK\x03\x04') return 'application/zip';
    // Text (CSV): no NUL bytes in the first 4 KB and valid UTF-8.
    const head = b.subarray(0, 4096);
    if (!head.includes(0)) {
        try {
            new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, head.length - 4));
            return 'text/csv';
        } catch { /* not text */ }
    }
    return null;
}

const KINDS = {
    scan: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
    tabular: ['text/csv', 'application/zip'],
    audio: ['audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm'],
    attachment: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
};

function upload(field, kinds, maxCount = MAX_FILES) {
    const allowed = kinds.flatMap(k => KINDS[k]);
    const handler = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: maxCount, fields: 40, fieldSize: 64 * 1024 }
    }).array(field, maxCount);

    return (req, res, next) => handler(req, res, error => {
        if (error) {
            const message = error.code === 'LIMIT_FILE_SIZE'
                ? `Each file must be under ${MAX_FILE_MB} MB`
                : error.code === 'LIMIT_FILE_COUNT' ? `At most ${maxCount} files` : 'Invalid upload';
            return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ success: false, message });
        }
        for (const file of req.files || []) {
            const type = sniff(file.buffer);
            const xlsxName = /\.xlsx$/i.test(file.originalname || '');
            if (!type || !allowed.includes(type) || (type === 'application/zip' && !xlsxName)) {
                return res.status(415).json({ success: false, message: `Unsupported file type: ${String(file.originalname).slice(0, 80)}` });
            }
            file.detectedType = type === 'application/zip'
                ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                : type;
        }
        next();
    });
}

module.exports = { upload, sniff, KINDS };
