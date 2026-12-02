import multer from "multer";
import crypto from "crypto";
import path from "path";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "fs/promises";
import { env } from "../config/env.js";
import { AppError } from "../lib/errors.js";
import { BOOKING_FILE_TYPES } from "../lib/constants.js";

export const MEDIA_SUBDIR = "media";
// Documents applicants upload with a stall booking (caste certificates and
// file questions). Never served statically: the portal streams them to
// signed-in managers of the event's district only.
export const BOOKING_SUBDIR = path.join("private", "bookings");
export const ALLOWED_IMAGE_TYPES = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
};

// Filenames are random and the extension comes from the validated MIME type,
// never from the visitor's filename, so "shell.php.jpg" style names and path
// tricks cannot reach the disk.
export function safeFilename(mime) {
  return `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${ALLOWED_IMAGE_TYPES[mime] ?? BOOKING_FILE_TYPES[mime] ?? ".bin"}`;
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, path.join(env.upload.dir, MEDIA_SUBDIR)),
  filename: (_req, file, cb) => cb(null, safeFilename(file.mimetype)),
});

function imageFilter(_req, file, cb) {
  if (ALLOWED_IMAGE_TYPES[file.mimetype]) return cb(null, true);
  cb(new AppError("VALIDATION_ERROR", "Only JPEG, PNG, WebP or GIF images are allowed", 422));
}

export const uploadImage = multer({
  storage,
  limits: { fileSize: env.upload.maxMb * 1024 * 1024, files: 1, fields: 10 },
  fileFilter: imageFilter,
});

export const uploadBookingFiles = multer({
  storage: multer.diskStorage({
    destination(_req, _file, cb) {
      const dir = path.join(env.upload.dir, BOOKING_SUBDIR);
      mkdir(dir, { recursive: true }).then(() => cb(null, dir), cb);
    },
    filename: (_req, file, cb) => cb(null, safeFilename(file.mimetype)),
  }),
  limits: { fileSize: env.upload.maxMb * 1024 * 1024, files: 10, fields: 5, fieldSize: 256 * 1024 },
  fileFilter(_req, file, cb) {
    if (BOOKING_FILE_TYPES[file.mimetype]) return cb(null, true);
    cb(new AppError("VALIDATION_ERROR", "Upload a PDF, JPEG or PNG file", 422, [{ field: file.fieldname, message: "Upload a PDF, JPEG or PNG file" }]));
  },
});

// ── Event photos ──────────────────────────────────────────────────────────
// Event covers and gallery photos: JPEG, PNG, WebP, and the HEIC / HEIF
// photos iPhones and many Android phones take. Browsers other than Safari
// cannot show HEIC, so those are converted to JPEG on upload and only the JPEG
// is kept.
export const EVENT_PHOTO_MAX_MB = 10;
export const EVENT_PHOTO_EXTENSIONS = [".jpeg", ".jpg", ".png", ".webp", ".heic", ".heif"];
const HEIF_MIME_TYPES = ["image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence"];
export const EVENT_PHOTO_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", ...HEIF_MIME_TYPES];
export const EVENT_PHOTO_FORMATS_MESSAGE = `Supported formats: JPEG, JPG, PNG, WebP, HEIC, HEIF (Max ${EVENT_PHOTO_MAX_MB} MB)`;
// Browsers often send HEIC files without a type (or as a generic binary).
const UNTYPED = ["", "application/octet-stream"];

function eventPhotoFilter(_req, file, cb) {
  const ext = path.extname(file.originalname ?? "").toLowerCase();
  const typeOk = EVENT_PHOTO_MIME_TYPES.includes(file.mimetype)
    || (UNTYPED.includes(file.mimetype) && [".heic", ".heif"].includes(ext));
  if (EVENT_PHOTO_EXTENSIONS.includes(ext) && typeOk) return cb(null, true);
  cb(new AppError("VALIDATION_ERROR", `This file type is not supported. ${EVENT_PHOTO_FORMATS_MESSAGE}`, 422,
    [{ field: file.fieldname, message: EVENT_PHOTO_FORMATS_MESSAGE }]));
}

export const uploadEventPhoto = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, path.join(env.upload.dir, MEDIA_SUBDIR)),
    // Stored under a temporary name until its content has been checked.
    filename: (_req, _file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}.upload`),
  }),
  limits: { fileSize: EVENT_PHOTO_MAX_MB * 1024 * 1024, files: 1, fields: 10 },
  fileFilter: eventPhotoFilter,
});

// Turns a file too large for uploadEventPhoto into a clear message.
export function eventPhotoTooLarge(err, _req, _res, next) {
  if (err?.code === "LIMIT_FILE_SIZE") {
    return next(new AppError("FILE_TOO_LARGE", `The photo is larger than ${EVENT_PHOTO_MAX_MB} MB. ${EVENT_PHOTO_FORMATS_MESSAGE}`, 413,
      [{ field: "file", message: `The photo can be at most ${EVENT_PHOTO_MAX_MB} MB` }]));
  }
  return next(err);
}

// Checks an uploaded event photo by its content and gives it its final name.
// HEIC / HEIF is converted to JPEG. Returns { filename, mimetype, size, path }
// of the file kept; the uploaded file is removed when it is refused or
// converted.
export async function finalizeEventPhoto(file) {
  const refuse = async (message) => {
    await unlink(file.path).catch(() => {});
    throw new AppError("VALIDATION_ERROR", message, 422, [{ field: "file", message }]);
  };
  const detected = await detectImageType(file.path);
  if (!["image/jpeg", "image/png", "image/webp", "image/heic"].includes(detected)) {
    await refuse(`The file content is not a supported image. ${EVENT_PHOTO_FORMATS_MESSAGE}`);
  }
  const dir = path.dirname(file.path);
  if (detected === "image/heic") {
    const filename = safeFilename("image/jpeg");
    const target = path.join(dir, filename);
    try {
      await writeFile(target, await heicToJpeg(await readFile(file.path)));
    } catch {
      await unlink(target).catch(() => {});
      await refuse("This HEIC / HEIF photo could not be converted. Try exporting it as JPEG.");
    }
    await unlink(file.path).catch(() => {});
    return { filename, mimetype: "image/jpeg", size: (await stat(target)).size, path: target };
  }
  const filename = safeFilename(detected);
  const target = path.join(dir, filename);
  await rename(file.path, target);
  return { filename, mimetype: detected, size: file.size, path: target };
}

// HEIC / HEIF → JPEG (the first image of the file, at full size). sharp's
// prebuilt binaries cannot decode HEVC, so a WebAssembly decoder is used.
async function heicToJpeg(buffer) {
  const { default: convert } = await import("heic-convert");
  return Buffer.from(await convert({ buffer, format: "JPEG", quality: 0.88 }));
}

// Reads the first bytes of the stored file and returns the image (or PDF) type
// they actually encode, or "" — the declared MIME type alone is client-controlled.
// HEIC and HEIF (any HEVC-coded ISO-BMFF still image) are both "image/heic".
export async function detectImageType(filePath) {
  const handle = await open(filePath, "r");
  try {
    const bytes = Buffer.alloc(32);
    const { bytesRead } = await handle.read(bytes, 0, 32, 0);
    const b = bytes.subarray(0, bytesRead);
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
    if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
    if (b.length >= 6 && ["GIF87a", "GIF89a"].includes(b.toString("ascii", 0, 6))) return "image/gif";
    if (b.length >= 5 && b.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
    if (isHeif(b)) return "image/heic";
    return "";
  } finally {
    await handle.close();
  }
}

// An ISO-BMFF "ftyp" box whose major or compatible brands name HEIC / HEIF.
const HEIF_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1", "heif"]);
function isHeif(b) {
  if (b.length < 12 || b.toString("ascii", 4, 8) !== "ftyp") return false;
  const boxSize = Math.min(b.readUInt32BE(0), b.length);
  const brands = [b.toString("ascii", 8, 12)];
  for (let i = 16; i + 4 <= boxSize; i += 4) brands.push(b.toString("ascii", i, i + 4));
  // AVIF shares the container (and "mif1"); it is not accepted here.
  if (brands.includes("avif") || brands.includes("avis")) return false;
  return brands.some((brand) => HEIF_BRANDS.has(brand));
}

// Rejects (and removes) an uploaded file whose content is not the image type
// it claimed to be.
export async function assertImageContent(file) {
  const detected = await detectImageType(file.path);
  if (!detected || detected !== file.mimetype) {
    await unlink(file.path).catch(() => {});
    throw new AppError("VALIDATION_ERROR", "Uploaded file content is not a supported image", 422);
  }
}

// Removes uploaded files of a request that is being refused.
export async function discardFiles(files) {
  await Promise.all((files ?? []).map((f) => unlink(f.path).catch(() => {})));
}
