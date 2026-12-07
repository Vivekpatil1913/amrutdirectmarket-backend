import dns from "dns";
import http from "http";
import https from "https";
import net from "net";
import path from "path";
import crypto from "crypto";
import { unlink, writeFile } from "fs/promises";
import { env } from "../config/env.js";
import { queryOne } from "../db/pool.js";
import { EVENT_PHOTO_MAX_MB, finalizeEventPhoto, MEDIA_SUBDIR } from "../middleware/upload.js";

// Images named by URL in a bulk import (event photos, sponsor logos). A URL of
// a photo already in the media library is reused as it is; any other is
// downloaded once, checked by its content exactly like an uploaded event photo
// (JPEG, PNG, WebP, HEIC / HEIF → JPEG, at most 10 MB) and added to the
// library. The server only ever fetches public internet addresses: loopback,
// private, link-local and other internal ranges are refused at connect time
// (also after a redirect), so an import cannot be used to reach internal
// services.

const TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 3;
const MAX_BYTES = EVENT_PHOTO_MAX_MB * 1024 * 1024;

export class ImageUrlError extends Error {}

const blockList = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) blockList.addSubnet(addr, prefix, "ipv4");
for (const [addr, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32]]) {
  blockList.addSubnet(addr, prefix, "ipv6");
}

export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (!family) return false;
  // IPv4-mapped IPv6 (::ffff:10.0.0.1) is judged as the IPv4 address it maps.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return !blockList.check(mapped[1], "ipv4");
  return !blockList.check(address, family === 6 ? "ipv6" : "ipv4");
}

// dns.lookup that refuses internal addresses; used as the socket's lookup, so
// the address checked is the address connected to.
function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options.family }];
    const bad = list.find((a) => !isPublicAddress(a.address));
    if (bad || !list.length) return callback(new ImageUrlError("The image address is not a public internet address"));
    if (options.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

function get(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return reject(new ImageUrlError("Enter a valid http(s) image link"));
    }
    if (!["http:", "https:"].includes(u.protocol)) return reject(new ImageUrlError("Enter a valid http(s) image link"));
    if (net.isIP(u.hostname.replace(/^\[|\]$/g, "")) && !isPublicAddress(u.hostname.replace(/^\[|\]$/g, ""))) {
      return reject(new ImageUrlError("The image address is not a public internet address"));
    }
    const lib = u.protocol === "https:" ? https : http;
    const req = lib.get(u, { lookup: safeLookup, timeout: TIMEOUT_MS, headers: { "User-Agent": "AMRUT-Bajar-Peth-Import/1.0", Accept: "image/*" } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects >= MAX_REDIRECTS) return reject(new ImageUrlError("The image link redirects too many times"));
        return resolve(get(new URL(res.headers.location, u).toString(), redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new ImageUrlError(`The image could not be downloaded (HTTP ${res.statusCode})`));
      }
      if (Number(res.headers["content-length"]) > MAX_BYTES) {
        res.destroy();
        return reject(new ImageUrlError(`The image is larger than ${EVENT_PHOTO_MAX_MB} MB`));
      }
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          res.destroy();
          reject(new ImageUrlError(`The image is larger than ${EVENT_PHOTO_MAX_MB} MB`));
        } else chunks.push(chunk);
      });
      res.on("end", () => resolve({ buffer: Buffer.concat(chunks), url: u }));
      res.on("error", () => reject(new ImageUrlError("The image could not be downloaded")));
    });
    req.on("timeout", () => req.destroy(new ImageUrlError("The image took too long to download")));
    req.on("error", (err) => reject(err instanceof ImageUrlError ? err : new ImageUrlError("The image could not be downloaded")));
  });
}

// A media library photo the URL points at (e.g. https://site/uploads/media/x.jpg).
async function libraryMedia(url) {
  let pathname;
  try {
    pathname = new URL(url, "http://local").pathname;
  } catch {
    return null;
  }
  const m = /\/uploads\/media\/([\w.-]+)$/.exec(pathname);
  if (!m) return null;
  return queryOne("SELECT id, url, mime_type FROM media_assets WHERE filename = $1 AND deleted_at IS NULL", [m[1]]);
}

// The media id of the image at `url`: an existing library photo, or a newly
// downloaded and checked one. Throws ImageUrlError with a readable message.
export async function importImage(url, user) {
  const existing = await libraryMedia(url);
  if (existing) return existing.id;
  const { buffer, url: finalUrl } = await get(url);
  const tmp = path.join(env.upload.dir, MEDIA_SUBDIR, `${Date.now()}-${crypto.randomBytes(8).toString("hex")}.upload`);
  await writeFile(tmp, buffer);
  let file;
  try {
    file = await finalizeEventPhoto({ path: tmp, size: buffer.length });
  } catch (err) {
    throw new ImageUrlError(err?.details?.[0]?.message || "The link does not point to a JPEG, PNG, WebP, HEIC or HEIF image");
  }
  const name = decodeURIComponent(path.basename(finalUrl.pathname) || "image").replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 200) || "image";
  try {
    const row = await queryOne(
      `INSERT INTO media_assets (filename, original_name, mime_type, size_bytes, url, alt_text, uploaded_by)
       VALUES ($1, $2, $3, $4, $5, '', $6) RETURNING id`,
      [file.filename, name, file.mimetype, file.size, `/uploads/${MEDIA_SUBDIR}/${file.filename}`, user?.id ?? null]
    );
    return row.id;
  } catch (err) {
    await unlink(file.path).catch(() => {});
    throw err;
  }
}
