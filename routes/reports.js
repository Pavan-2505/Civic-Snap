// All report endpoints.
//   GET    /api/reports        -> ALL reports            (any logged-in user)  -> Community Map + Admin dashboard
//   GET    /api/reports/mine   -> ONLY my reports        (citizen)             -> My Reports page
//   POST   /api/reports        -> create a report        (citizen)             -> Add Issue page
//   PUT    /api/reports/:id    -> update status/note...  (admin)               -> Admin dashboard
//                                 (to mark Resolved the admin MUST send a photo that carries a GPS location)
//   DELETE /api/reports/:id    -> delete a report        (admin)               -> Admin dashboard
const express = require("express");
const Report = require("../models/Report");
const requireAuth = require("../middleware/auth");
const { gpsFromDataUrl, isJpegDataUrl, distanceMeters } = require("../utils/geotag");

const router = express.Router();

// Old category names the first version of the form used -> new official names
const LEGACY_CATEGORY = {
  Pothole: "Road & Potholes",
  Garbage: "Waste Management",
  Streetlight: "Street Lighting",
};

router.get("/", requireAuth(), async (req, res) => {
  try {
    res.json(await Report.find().sort({ createdAt: -1 }));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// NOTE: this must stay ABOVE "/:id" routes, otherwise "mine" would be treated as an id
router.get("/mine", requireAuth("citizen"), async (req, res) => {
  try {
    // identity comes from the login token, so a citizen can only ever see their own reports
    res.json(await Report.find({ reportedBy: req.user.username }).sort({ createdAt: -1 }));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.post("/", requireAuth("citizen"), async (req, res) => {
  try {
    const { category, description, location, severity, photo } = req.body;

    const address = String((location && location.address) || (typeof location === "string" ? location : "")).trim();
    const lat = location && location.lat != null ? Number(location.lat) : null;
    const lng = location && location.lng != null ? Number(location.lng) : null;

    if (!category || !description || !address || !photo) {
      return res.status(400).json({ message: "Please provide category, description, location and a photo." });
    }

    // coordinates must be real numbers on Earth
    const badLat = lat !== null && (Number.isNaN(lat) || lat < -90 || lat > 90);
    const badLng = lng !== null && (Number.isNaN(lng) || lng < -180 || lng > 180);
    if (badLat || badLng) {
      return res.status(400).json({ message: "Invalid map location." });
    }

    // Where did the pin come from? The browser says so, but the server double-checks:
    // "camera" / "photo" are only kept if the photo really contains a GPS location
    // and the pin is still at that spot (within 25 m). Otherwise it is stored as "map".
    let source = location && ["camera", "photo", "gps", "map"].includes(location.source) ? location.source : "map";
    if (source === "camera" || source === "photo") {
      const gps = gpsFromDataUrl(photo);
      const pinAtPhoto = gps && lat !== null && lng !== null && distanceMeters(gps.lat, gps.lng, lat, lng) <= 25;
      if (!pinAtPhoto) source = "map";
    }

    const report = await Report.create({
      id: "CS-" + Date.now(),
      title: String(description).trim().slice(0, 60),
      category: LEGACY_CATEGORY[category] || category,
      description: String(description).trim(),
      location: { address, lat, lng, source },
      severity: severity || "Medium",
      photo,
      status: "Reported",
      reportedBy: req.user.username, // taken from the token - cannot be faked from the browser
    });

    res.status(201).json({ message: "Report saved successfully", report });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

const RESOLVE_MESSAGE =
  "To mark a report as Resolved you must add a photo of the fixed issue, taken with the app camera so it carries the GPS location.";
const MAX_PHOTO_CHARS = 3000000; // about 2.2 MB of picture, far more than a shrunk photo needs

router.put("/:id", requireAuth("admin"), async (req, res) => {
  try {
    const existing = await Report.findOne({ id: req.params.id });
    if (!existing) return res.status(404).json({ message: "Report not found" });

    // only these fields may be changed by the admin
    const updates = {};
    ["status", "category", "adminNote", "afterPhoto"].forEach((field) => {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    });

    const newStatus = updates.status !== undefined ? updates.status : existing.status;
    const photoChanged =
      updates.afterPhoto !== undefined && (updates.afterPhoto || null) !== (existing.afterPhoto || null);
    const becomingResolved = newStatus === "Resolved" && existing.status !== "Resolved";

    // ---- the "after" photo: it must carry a GPS location (the app camera writes it in) ----
    let newPhotoGps = null;
    if (photoChanged) {
      if (updates.afterPhoto) {
        if (!isJpegDataUrl(updates.afterPhoto) || updates.afterPhoto.length > MAX_PHOTO_CHARS) {
          return res.status(400).json({ message: "The photo must be a JPEG taken with the app camera (and not too large)." });
        }
        newPhotoGps = gpsFromDataUrl(updates.afterPhoto);
        if (!newPhotoGps) {
          return res.status(400).json({ message: "That photo has no GPS location. Use the camera button so the location is added automatically." });
        }
        updates.afterLocation = { lat: newPhotoGps.lat, lng: newPhotoGps.lng };
      } else {
        if (newStatus === "Resolved") {
          return res.status(400).json({ message: "A Resolved report must keep its photo. Change the status first." });
        }
        updates.afterPhoto = null;
        updates.afterLocation = { lat: null, lng: null };
      }
    }

    // ---- moving to "Resolved" needs a geotagged photo, no exceptions ----
    if (becomingResolved) {
      const photo = photoChanged ? updates.afterPhoto : existing.afterPhoto;
      const gps = photoChanged ? newPhotoGps : gpsFromDataUrl(photo);
      if (!photo || !gps) return res.status(400).json({ message: RESOLVE_MESSAGE });
      updates.afterLocation = { lat: gps.lat, lng: gps.lng };
      updates.resolvedAt = new Date();
      updates.resolvedBy = req.user.username;
    }
    if (existing.status === "Resolved" && newStatus !== "Resolved") {
      updates.resolvedAt = null; // re-opened
      updates.resolvedBy = "";
    }

    const report = await Report.findOneAndUpdate({ id: req.params.id }, updates, {
      new: true,
      runValidators: true,
    });
    res.json(report);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

router.delete("/:id", requireAuth("admin"), async (req, res) => {
  try {
    const report = await Report.findOneAndDelete({ id: req.params.id });
    if (!report) return res.status(404).json({ message: "Report not found" });
    res.json({ message: "Report deleted successfully" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;
