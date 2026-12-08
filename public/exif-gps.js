/*
 * exif-gps.js  -  read and write the GPS location hidden inside a JPEG photo (EXIF "geotag").
 *
 * The SAME file runs in the browser (loaded with a <script> tag) and on the server
 * (require("./public/exif-gps.js")), so the page and the server always agree on what
 * "this photo has a GPS location" means.
 *
 *   ExifGps.readGps(bytes)                    -> { lat, lng } or null
 *   ExifGps.buildApp1(lat, lng, when?)        -> Uint8Array  (the EXIF block to insert into a JPEG)
 *   ExifGps.insertApp1(jpegBytes, app1)       -> Uint8Array  (JPEG with that EXIF block, old EXIF removed)
 *   ExifGps.distanceMeters(lat1, lng1, lat2, lng2) -> metres between two points
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ExifGps = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ------------------------------------------------------------------ READ
  function toView(input) {
    if (input instanceof DataView) return input;
    if (input instanceof ArrayBuffer) return new DataView(input);
    return new DataView(input.buffer, input.byteOffset, input.byteLength); // Uint8Array / Buffer
  }

  function readGps(input) {
    try {
      var v = toView(input);
      if (v.byteLength < 4 || v.getUint16(0) !== 0xFFD8) return null;     // not a JPEG
      var offset = 2;
      while (offset + 4 < v.byteLength) {
        if (v.getUint8(offset) !== 0xFF) return null;
        var marker = v.getUint8(offset + 1);
        if (marker === 0xDA) return null;                                  // picture data starts: no EXIF found
        var size = v.getUint16(offset + 2);
        if (marker === 0xE1 && v.getUint32(offset + 4) === 0x45786966) {   // APP1 block starting with "Exif"
          var gps = readTiffGps(v, offset + 10);
          if (gps) return gps;
        }
        offset += 2 + size;
      }
    } catch (e) { /* damaged or cut-off file: treat as "no location" */ }
    return null;
  }

  function readTiffGps(v, base) {
    var little = v.getUint16(base) === 0x4949;                             // "II" little-endian, "MM" big-endian
    var u16 = function (o) { return v.getUint16(base + o, little); };
    var u32 = function (o) { return v.getUint32(base + o, little); };
    if (u16(2) !== 0x002A) return null;

    function findTag(ifd, tag) {                                           // an IFD is a table of 12-byte entries
      var count = u16(ifd);
      for (var i = 0; i < count; i++) {
        var entry = ifd + 2 + i * 12;
        if (u16(entry) === tag) return entry;
      }
      return null;
    }
    function dms(entry) {                                                  // 3 fractions: degrees, minutes, seconds
      var p = u32(entry + 8);
      var part = function (k) { var den = u32(p + k * 8 + 4); return den ? u32(p + k * 8) / den : 0; };
      return part(0) + part(1) / 60 + part(2) / 3600;
    }
    function letter(entry) { return String.fromCharCode(v.getUint8(base + entry + 8)); }

    var gpsPointer = findTag(u32(4), 0x8825);                              // IFD0 -> "GPSInfo"
    if (gpsPointer === null) return null;
    var gps = u32(gpsPointer + 8);

    var latRef = findTag(gps, 0x0001), lat = findTag(gps, 0x0002);
    var lngRef = findTag(gps, 0x0003), lng = findTag(gps, 0x0004);
    if (latRef === null || lat === null || lngRef === null || lng === null) return null;

    var latitude = dms(lat), longitude = dms(lng);
    if (letter(latRef) === "S") latitude = -latitude;                      // south is negative
    if (letter(lngRef) === "W") longitude = -longitude;                    // west is negative

    if (!isFinite(latitude) || !isFinite(longitude)) return null;
    if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
    if (latitude === 0 && longitude === 0) return null;                    // phones write 0,0 when they had no GPS fix
    return { lat: latitude, lng: longitude };
  }

  // ----------------------------------------------------------------- WRITE
  // Builds a small, standards-correct EXIF block that holds only GPS data.
  function buildApp1(lat, lng, when) {
    var out = [];
    function u16(n) { out.push((n >> 8) & 255, n & 255); }
    function u32(n) { out.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255); }
    function ascii(s) { var b = []; for (var i = 0; i < s.length; i++) b.push(s.charCodeAt(i)); b.push(0); return b; }
    function rationals(pairs) {
      var b = [];
      pairs.forEach(function (p) {
        b.push((p[0] >>> 24) & 255, (p[0] >>> 16) & 255, (p[0] >>> 8) & 255, p[0] & 255);
        b.push((p[1] >>> 24) & 255, (p[1] >>> 16) & 255, (p[1] >>> 8) & 255, p[1] & 255);
      });
      return b;
    }
    function dmsParts(value) {                                             // 12.9759 -> 12 deg 58 min 33.24 sec
      var a = Math.abs(value), d = Math.floor(a), m = Math.floor((a - d) * 60);
      var s = ((a - d) * 60 - m) * 60;
      return [[d, 1], [m, 1], [Math.round(s * 10000), 10000]];
    }

    var entries = [                                                         // GPS tags must be sorted by tag number
      { tag: 0x0000, type: 1, count: 4, bytes: [2, 3, 0, 0] },              // GPSVersionID
      { tag: 0x0001, type: 2, count: 2, bytes: ascii(lat >= 0 ? "N" : "S") },
      { tag: 0x0002, type: 5, count: 3, bytes: rationals(dmsParts(lat)) },
      { tag: 0x0003, type: 2, count: 2, bytes: ascii(lng >= 0 ? "E" : "W") },
      { tag: 0x0004, type: 5, count: 3, bytes: rationals(dmsParts(lng)) },
    ];
    if (when) {
      var pad = function (n) { return (n < 10 ? "0" : "") + n; };
      var dateText = when.getUTCFullYear() + ":" + pad(when.getUTCMonth() + 1) + ":" + pad(when.getUTCDate());
      entries.push({ tag: 0x0007, type: 5, count: 3, bytes: rationals([[when.getUTCHours(), 1], [when.getUTCMinutes(), 1], [when.getUTCSeconds(), 1]]) });
      entries.push({ tag: 0x001D, type: 2, count: 11, bytes: ascii(dateText) });
    }

    // TIFF header (big-endian) + IFD0 with one entry pointing at the GPS block
    out.push(0x4D, 0x4D); u16(42); u32(8);
    u16(1); u16(0x8825); u16(4); u32(1); u32(26); u32(0);

    // GPS block: 26 bytes from the start of the TIFF data
    u16(entries.length);
    var cursor = 26 + 2 + entries.length * 12 + 4;                          // where the long values are stored
    var data = [];
    entries.forEach(function (e) {
      u16(e.tag); u16(e.type); u32(e.count);
      if (e.bytes.length <= 4) {
        var b = e.bytes.slice(); while (b.length < 4) b.push(0);
        out.push.apply(out, b);
      } else {
        u32(cursor);
        data.push.apply(data, e.bytes); cursor += e.bytes.length;
        if (e.bytes.length % 2) { data.push(0); cursor += 1; }
      }
    });
    u32(0);
    out.push.apply(out, data);

    var payload = [0x45, 0x78, 0x69, 0x66, 0, 0].concat(out);               // "Exif\0\0" + TIFF
    var seg = new Uint8Array(4 + payload.length);
    seg[0] = 0xFF; seg[1] = 0xE1;
    seg[2] = ((payload.length + 2) >> 8) & 255; seg[3] = (payload.length + 2) & 255;
    seg.set(payload, 4);
    return seg;
  }

  // Puts the EXIF block right after the JPEG start marker, dropping any EXIF block already there.
  function insertApp1(jpeg, app1) {
    if (jpeg.length < 4 || jpeg[0] !== 0xFF || jpeg[1] !== 0xD8) throw new Error("Not a JPEG");
    var keep = [jpeg.subarray(0, 2), app1];
    var offset = 2;
    while (offset + 4 <= jpeg.length) {
      if (jpeg[offset] !== 0xFF) break;
      var marker = jpeg[offset + 1];
      if (marker === 0xDA) break;                                          // picture data: copy the rest as it is
      var size = (jpeg[offset + 2] << 8) | jpeg[offset + 3];
      var isExif = marker === 0xE1 && jpeg[offset + 4] === 0x45 && jpeg[offset + 5] === 0x78 && jpeg[offset + 6] === 0x69 && jpeg[offset + 7] === 0x66;
      if (!isExif) keep.push(jpeg.subarray(offset, offset + 2 + size));
      offset += 2 + size;
    }
    keep.push(jpeg.subarray(offset));
    var total = 0; keep.forEach(function (p) { total += p.length; });
    var merged = new Uint8Array(total), at = 0;
    keep.forEach(function (p) { merged.set(p, at); at += p.length; });
    return merged;
  }

  // -------------------------------------------------------------- DISTANCE
  function distanceMeters(lat1, lng1, lat2, lng2) {                         // haversine formula
    var R = 6371000, rad = Math.PI / 180;
    var dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  return { readGps: readGps, buildApp1: buildApp1, insertApp1: insertApp1, distanceMeters: distanceMeters };
});
