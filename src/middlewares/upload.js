import multer from 'multer';

const MAX_LOGO_BYTES = 512 * 1024;
const allowedLogoTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);

const parseLogo = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_LOGO_BYTES, files: 1, fields: 0, parts: 2 },
  fileFilter: (_req, file, callback) => {
    if (allowedLogoTypes.has(file.mimetype)) return callback(null, true);
    const error = new Error('Choose a PNG, JPEG, or WebP logo.');
    error.code = 'UNSUPPORTED_LOGO_TYPE';
    return callback(error);
  },
}).single('logo');

export default function uploadLogo(req, res, next) {
  parseLogo(req, res, (error) => {
    if (!error) return next();
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ success: false, message: 'The logo exceeds the 512 KB upload limit.' });
    }
    if (error.code === 'UNSUPPORTED_LOGO_TYPE') {
      return res.status(415).json({ success: false, message: error.message });
    }
    return res.status(400).json({ success: false, message: 'Attach one image as the shop logo.' });
  });
}
