/*
 * geocam.js  -  take a photo INSIDE the page and stamp the GPS location on it.
 * Needs exif-gps.js loaded first.
 *
 *   var cam = GeoCam.create({
 *     host: someDiv,            // where the camera panel appears
 *     requireGps: false,        // true = Capture stays disabled until a GPS fix exists (used by the admin)
 *     label: "",                // short text printed on the photo stamp, e.g. "AFTER FIX"
 *     maxSize: 1024,            // longest side of the saved picture, in pixels
 *     onCapture: function (r) {},  // r = { dataUrl, lat, lng, accuracy, hasGps, takenAt }
 *     onError: function (msg) {},  // camera could not open, etc.
 *     onClose: function () {}
 *   });
 *   cam.open();  cam.close();  cam.isOpen();
 *
 * Other helpers:
 *   GeoCam.readPhotoGps(file)          -> Promise<{lat,lng}|null>   read the geotag of an uploaded photo
 *   GeoCam.shrinkFile(file, max)       -> Promise<dataUrl>          resize a picture (this erases its geotag!)
 *   GeoCam.attachGps(dataUrl, lat, lng, when) -> dataUrl            write a GPS location into a JPEG
 *   GeoCam.dataUrlGps(dataUrl)         -> {lat,lng}|null            read the geotag from a saved photo
 *   GeoCam.formatDistance(metres)      -> "35 m" / "4.2 km"
 */
(function () {
  "use strict";

  var CSS =
    ".gc-panel{margin:12px 0 4px;padding:12px;border-radius:14px;background:var(--panel,rgba(255,255,255,.05));border:1px solid var(--line2,rgba(255,255,255,.17))}" +
    ".gc-video{display:block;width:100%;max-height:300px;object-fit:cover;border-radius:10px;background:#000}" +
    ".gc-status{margin-top:8px;font-size:.82rem;line-height:1.4;color:var(--muted,#94a3b8)}" +
    ".gc-status.ok{color:var(--success,#34d399)}.gc-status.warn{color:#fbbf24}" +
    ".gc-actions{display:flex;gap:10px;margin-top:10px;flex-wrap:wrap}" +
    ".gc-capture{flex:1;min-width:140px;padding:11px 14px;border:none;border-radius:10px;background:var(--accent,#2563eb);color:#fff;font-weight:600;font-size:.95rem;cursor:pointer}" +
    ".gc-capture:disabled{background:#475569;cursor:not-allowed;opacity:.85}" +
    ".gc-cancel,.gc-retry{padding:11px 14px;border-radius:10px;border:1px solid var(--line2,rgba(255,255,255,.17));background:transparent;color:inherit;font-size:.9rem;cursor:pointer}";

  function injectCss() {
    if (document.getElementById("geocam-css")) return;
    var s = document.createElement("style");
    s.id = "geocam-css";
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  // ----------------------------------------------------------- data URL <-> bytes
  function dataUrlToBytes(dataUrl) {
    var bin = atob(dataUrl.split(",")[1]);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  function bytesToDataUrl(bytes) {
    var text = "";
    for (var i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return "data:image/jpeg;base64," + btoa(text);
  }

  function attachGps(dataUrl, lat, lng, when) {
    var jpeg = dataUrlToBytes(dataUrl);
    return bytesToDataUrl(ExifGps.insertApp1(jpeg, ExifGps.buildApp1(lat, lng, when || null)));
  }
  function dataUrlGps(dataUrl) {
    try {
      if (!/^data:image\/jpeg;base64,/.test(dataUrl || "")) return null;
      var start = dataUrl.indexOf(",") + 1;
      return ExifGps.readGps(dataUrlToBytes("x," + dataUrl.slice(start, start + 262144)));   // the EXIF block is at the start
    } catch (e) { return null; }
  }

  function readPhotoGps(file) {
    var slice = file.slice(0, 262144);
    var read = slice.arrayBuffer ? slice.arrayBuffer() : new Promise(function (res, rej) {
      var fr = new FileReader(); fr.onload = function () { res(fr.result); }; fr.onerror = rej; fr.readAsArrayBuffer(slice);
    });
    return read.then(function (buf) { return ExifGps.readGps(buf); }, function () { return null; });
  }

  function shrinkFile(file, max) {
    max = max || 1024;
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = reject;
      reader.onload = function () {
        var img = new Image();
        img.onerror = reject;
        img.onload = function () {
          var scale = Math.min(1, max / Math.max(img.width, img.height));
          var canvas = document.createElement("canvas");
          canvas.width = Math.round(img.width * scale);
          canvas.height = Math.round(img.height * scale);
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL("image/jpeg", 0.78));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function formatDistance(m) {
    return m < 1000 ? Math.max(1, Math.round(m)) + " m" : (m / 1000).toFixed(1) + " km";
  }

  // ------------------------------------------------------------------ camera widget
  function create(opts) {
    injectCss();
    var requireGps = !!opts.requireGps;
    var label = opts.label ? String(opts.label).toUpperCase() : "";
    var maxSize = opts.maxSize || 1024;

    var panel = document.createElement("div");
    panel.className = "gc-panel";
    panel.hidden = true;
    panel.innerHTML =
      '<video class="gc-video" autoplay playsinline muted></video>' +
      '<div class="gc-status" aria-live="polite">Starting camera...</div>' +
      '<div class="gc-actions">' +
      '<button type="button" class="gc-capture" disabled>Capture</button>' +
      '<button type="button" class="gc-retry" hidden>Retry GPS</button>' +
      '<button type="button" class="gc-cancel">Cancel</button>' +
      "</div>";
    opts.host.appendChild(panel);

    var video = panel.querySelector(".gc-video");
    var statusEl = panel.querySelector(".gc-status");
    var captureBtn = panel.querySelector(".gc-capture");
    var retryBtn = panel.querySelector(".gc-retry");
    var cancelBtn = panel.querySelector(".gc-cancel");

    var stream = null, watchId = null, fix = null;

    function setStatus(text, kind) { statusEl.textContent = text; statusEl.className = "gc-status" + (kind ? " " + kind : ""); }
    function fail(msg) { if (opts.onError) opts.onError(msg); }

    function stopGps() {
      if (watchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }

    function startGps() {
      stopGps();
      retryBtn.hidden = true;
      fix = null;
      captureBtn.disabled = true;
      captureBtn.textContent = "Capture";
      setStatus("Getting your GPS location...");

      var noGps = function (text) {
        fix = null;
        setStatus(text, "warn");
        retryBtn.hidden = false;
        if (requireGps) { captureBtn.disabled = true; captureBtn.textContent = "Capture (GPS needed)"; }
        else { captureBtn.disabled = false; captureBtn.textContent = "Capture (no GPS)"; }
      };

      if (!navigator.geolocation) {
        noGps("This browser has no GPS." + (requireGps ? " Use a phone or another browser." : " You can still capture, then mark the spot on the map."));
        return;
      }
      watchId = navigator.geolocation.watchPosition(
        function (pos) {
          fix = { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: Math.round(pos.coords.accuracy || 0) };
          retryBtn.hidden = true;
          setStatus("GPS ready: " + fix.lat.toFixed(5) + ", " + fix.lng.toFixed(5) + "  (accuracy about " + fix.accuracy + " m)", "ok");
          captureBtn.disabled = false;
          captureBtn.textContent = "Capture";
        },
        function (err) {
          var denied = err && err.code === 1;
          noGps((denied ? "Location permission is blocked. Allow location for this site, then tap Retry GPS."
                        : "No GPS signal yet. Move near a window or outside, then wait or tap Retry GPS.") +
                (requireGps ? "" : " You can still capture and mark the spot on the map yourself."));
        },
        { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
      );
    }

    function close() {
      stopGps();
      if (stream) { stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; }
      video.srcObject = null;
      var wasOpen = !panel.hidden;
      panel.hidden = true;
      fix = null;
      if (wasOpen && opts.onClose) opts.onClose();
    }

    function open() {
      if (stream) return Promise.resolve(true);
      if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        fail("The camera needs a secure page (https:// or http://localhost) and a camera on this device.");
        return Promise.resolve(false);
      }
      return navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } },
        audio: false
      }).then(function (s) {
        stream = s;
        video.srcObject = s;
        var p = video.play && video.play(); if (p && p.catch) p.catch(function () {});
        panel.hidden = false;
        startGps();
        return true;
      }, function () {
        fail("Could not open the camera. Allow camera access in the browser and try again.");
        return false;
      });
    }

    function capture() {
      var vw = video.videoWidth, vh = video.videoHeight;
      if (!vw || !vh) return;
      if (requireGps && !fix) return;

      var scale = Math.min(1, maxSize / Math.max(vw, vh));
      var canvas = document.createElement("canvas");
      canvas.width = Math.round(vw * scale);
      canvas.height = Math.round(vh * scale);
      var ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      var when = new Date();
      var f = fix;                                            // freeze the GPS fix used for THIS photo

      // 1) visible stamp: anyone looking at the picture can read where and when it was taken
      if (f) {
        var when_txt = when.toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
        var stamp = (label ? label + "   " : "") + f.lat.toFixed(5) + ", " + f.lng.toFixed(5) + "   " + when_txt;
        var barH = Math.max(28, Math.round(canvas.height * 0.065));
        var size = Math.round(barH * 0.55);
        ctx.font = "bold " + size + "px Arial, sans-serif";
        while (ctx.measureText(stamp).width > canvas.width - 24 && size > 9) { size -= 1; ctx.font = "bold " + size + "px Arial, sans-serif"; }
        ctx.fillStyle = "rgba(0,0,0,0.6)";
        ctx.fillRect(0, canvas.height - barH, canvas.width, barH);
        ctx.fillStyle = "#ffffff";
        ctx.textBaseline = "middle";
        ctx.fillText(stamp, 12, canvas.height - barH / 2);
      }

      var dataUrl = canvas.toDataURL("image/jpeg", 0.82);
      // 2) hidden stamp: the same location written INTO the file (EXIF), so the saved photo is truly geotagged
      if (f) dataUrl = attachGps(dataUrl, f.lat, f.lng, when);

      close();
      if (opts.onCapture) opts.onCapture({
        dataUrl: dataUrl,
        lat: f ? f.lat : null,
        lng: f ? f.lng : null,
        accuracy: f ? f.accuracy : null,
        hasGps: !!f,
        takenAt: when.toISOString()
      });
    }

    captureBtn.addEventListener("click", capture);
    cancelBtn.addEventListener("click", close);
    retryBtn.addEventListener("click", startGps);
    window.addEventListener("pagehide", close);               // never leave the camera light on

    return { open: open, close: close, isOpen: function () { return !panel.hidden; } };
  }

  window.GeoCam = {
    create: create,
    readPhotoGps: readPhotoGps,
    shrinkFile: shrinkFile,
    attachGps: attachGps,
    dataUrlGps: dataUrlGps,
    formatDistance: formatDistance
  };
})();
