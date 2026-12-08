// Server-side helpers for geotagged photos.
// Uses the very same exif-gps.js file that the web pages load, so the page and the
// server always agree on what "this photo has a GPS location" means.
const ExifGps = require("../public/exif-gps.js");

const JPEG_PREFIX = "data:image/jpeg;base64,";

function isJpegDataUrl(value) {
  return typeof value === "string" && value.startsWith(JPEG_PREFIX);
}

// Reads the GPS location stored INSIDE a saved photo (a base64 data URL). Returns { lat, lng } or null.
function gpsFromDataUrl(dataUrl) {
  if (!isJpegDataUrl(dataUrl)) return null;
  const start = JPEG_PREFIX.length;
  const chunk = dataUrl.slice(start, start + 262144); // the EXIF block sits at the very start of the file
  try {
    return ExifGps.readGps(Buffer.from(chunk, "base64"));
  } catch (e) {
    return null;
  }
}

module.exports = { gpsFromDataUrl, isJpegDataUrl, distanceMeters: ExifGps.distanceMeters };
