// All report endpoints.
//   GET    /api/reports                 -> ALL reports            (any logged-in user)  -> Community Map + Admin dashboard
//   GET    /api/reports/mine            -> ONLY my reports        (citizen)             -> My Reports page
//   POST   /api/reports/check-duplicate -> AI + geo duplicate check (citizen)           -> Add Issue page
//   POST   /api/reports                 -> create a report        (citizen)             -> Add Issue page
//   POST   /api/reports/:id/upvote      -> toggle citizen upvote  (citizen)             -> Community Map + Duplicate card
//   PUT    /api/reports/:id             -> update status/note...  (admin)               -> Admin dashboard
//   DELETE /api/reports/:id             -> delete a report        (admin)               -> Admin dashboard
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

// NOTE: static routes must stay ABOVE "/:id" routes
router.get("/mine", requireAuth("citizen"), async (req, res) => {
  try {
    res.json(await Report.find({ reportedBy: req.user.username }).sort({ createdAt: -1 }));
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// AI + Geospatial Duplicate Detection (200m radius + Groq semantic match)
router.post("/check-duplicate", requireAuth("citizen"), async (req, res) => {
  try {
    const { category, description, lat, lng } = req.body;
    const numLat = Number(lat);
    const numLng = Number(lng);

    if (!category || !description || Number.isNaN(numLat) || Number.isNaN(numLng)) {
      return res.json({ isDuplicate: false });
    }

    const resolvedCategory = LEGACY_CATEGORY[category] || category;

    // Step 1: Fast geospatial + category filter (uses 0 AI tokens if no nearby match exists)
    const openReports = await Report.find({
      status: { $ne: "Resolved" },
      category: resolvedCategory,
      "location.lat": { $ne: null },
      "location.lng": { $ne: null },
    }).select("id title category description location status severity photo upvotes upvotedBy createdAt");

    const nearby = openReports
      .map((r) => ({
        doc: r,
        distance: Math.round(distanceMeters(numLat, numLng, r.location.lat, r.location.lng)),
      }))
      .filter((item) => item.distance <= 200)
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 5);

    if (nearby.length === 0) {
      return res.json({ isDuplicate: false });
    }

    if (!process.env.GROQ_API_KEY) {
      return res.json({ isDuplicate: false });
    }

    // Step 2: Ask Groq to verify if the new report describes the same physical problem
    const candidates = nearby.map((item) => ({
      id: item.doc.id,
      distanceMeters: item.distance,
      address: item.doc.location?.address || "",
      description: item.doc.description,
    }));

    const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      },
      body: JSON.stringify({
        model: "qwen/qwen3.8-27b",
        max_tokens: 200,
        messages: [
          {
            role: "system",
            content:
              "You detect duplicate civic issue reports in Bengaluru. Compare a new citizen report against existing open reports within 200 metres in the same category. Reply ONLY with a valid JSON object, no markdown or extra text.",
          },
          {
            role: "user",
            content: `New report (${resolvedCategory}): "${String(description).trim()}"

Existing nearby reports:
${JSON.stringify(candidates)}

Are any of these existing reports describing the exact same physical civic issue? Return ONLY JSON:
{
  "isDuplicate": true or false,
  "matchedId": "exact id from list if true, else empty string",
  "reason": "1 short sentence explaining why it matches or differs"
}`,
          },
        ],
      }),
    });

    const data = await groqRes.json();
    if (!groqRes.ok) {
      throw new Error(data.error?.message || "Groq duplicate check failed");
    }

    const rawText = (data.choices?.[0]?.message?.content || "")
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .trim();
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return res.json({ isDuplicate: false });
    }

    const parsed = JSON.parse(jsonMatch[0]);
    if (!parsed.isDuplicate || !parsed.matchedId) {
      return res.json({ isDuplicate: false });
    }

    const matchedItem = nearby.find((item) => item.doc.id === parsed.matchedId) || nearby[0];
    const m = matchedItem.doc;

    res.json({
      isDuplicate: true,
      reason: parsed.reason || "A similar open issue was already reported nearby.",
      duplicate: {
        id: m.id,
        title: m.title,
        category: m.category,
        description: m.description,
        status: m.status,
        address: m.location?.address || "",
        distance: matchedItem.distance,
        photo: m.photo,
        upvotes: m.upvotes || 0,
        hasUpvoted: (m.upvotedBy || []).includes(req.user.username),
      },
    });
  } catch (err) {
    console.error("Duplicate Check Error:", err.message);
    // Fail open so citizens are never blocked from submitting if the AI service hiccups
    res.json({ isDuplicate: false });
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

    const badLat = lat !== null && (Number.isNaN(lat) || lat < -90 || lat > 90);
    const badLng = lng !== null && (Number.isNaN(lng) || lng < -180 || lng > 180);
    if (badLat || badLng) {
      return res.status(400).json({ message: "Invalid map location." });
    }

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
      reportedBy: req.user.username,
      upvotes: 1,
      upvotedBy: [req.user.username],
    });

    res.status(201).json({ message: "Report saved successfully", report });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// Toggle or confirm a citizen upvote on an existing report
router.post("/:id/upvote", requireAuth("citizen"), async (req, res) => {
  try {
    const report = await Report.findOne({ id: req.params.id }).lean();
    if (!report) return res.status(404).json({ message: "Report not found" });

    const username = req.user.username;
    const list = Array.isArray(report.upvotedBy) ? [...report.upvotedBy] : [];
    const alreadyUpvoted = list.includes(username);
    const forceUpvote = req.body && req.body.action === "upvote";

    let nextList;
    if (alreadyUpvoted && !forceUpvote) {
      nextList = list.filter((u) => u !== username);
    } else if (!alreadyUpvoted) {
      nextList = [...list, username];
    } else {
      nextList = list;
    }

    await Report.updateOne(
      { id: req.params.id },
      { $set: { upvotedBy: nextList, upvotes: nextList.length } }
    );

    res.json({
      id: report.id,
      upvotes: nextList.length,
      upvoted: nextList.includes(username),
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});
const RESOLVE_MESSAGE =
  "To mark a report as Resolved you must add a photo of the fixed issue, taken with the app camera so it carries the GPS location.";
const MAX_PHOTO_CHARS = 3000000;

router.put("/:id", requireAuth("admin"), async (req, res) => {
  try {
    const existing = await Report.findOne({ id: req.params.id });
    if (!existing) return res.status(404).json({ message: "Report not found" });

    const updates = {};
    ["status", "category", "adminNote", "afterPhoto"].forEach((field) => {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    });

    const newStatus = updates.status !== undefined ? updates.status : existing.status;
    const photoChanged =
      updates.afterPhoto !== undefined && (updates.afterPhoto || null) !== (existing.afterPhoto || null);
    const becomingResolved = newStatus === "Resolved" && existing.status !== "Resolved";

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

    if (becomingResolved) {
      const photo = photoChanged ? updates.afterPhoto : existing.afterPhoto;
      const gps = photoChanged ? newPhotoGps : gpsFromDataUrl(photo);
      if (!photo || !gps) return res.status(400).json({ message: RESOLVE_MESSAGE });
      updates.afterLocation = { lat: gps.lat, lng: gps.lng };
      updates.resolvedAt = new Date();
      updates.resolvedBy = req.user.username;
    }
    if (existing.status === "Resolved" && newStatus !== "Resolved") {
      updates.resolvedAt = null;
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