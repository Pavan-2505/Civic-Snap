// All report endpoints.
//   GET    /api/reports                 -> ALL reports              (any logged-in user) -> Community Map + Admin dashboard
//   GET    /api/reports/mine            -> ONLY my reports          (citizen)            -> My Reports page
//   POST   /api/reports/validate-photo  -> AI vision category check (citizen)            -> Add Issue page
//   POST   /api/reports/check-duplicate -> AI + geo duplicate check (citizen)            -> Add Issue page
//   POST   /api/reports                 -> create a report          (citizen)            -> Add Issue page
//   POST   /api/reports/:id/upvote      -> toggle citizen upvote    (citizen)            -> Community Map + Duplicate card
//   PUT    /api/reports/:id             -> update status/note...    (admin)              -> Admin dashboard
//   DELETE /api/reports/:id             -> delete a report          (admin)              -> Admin dashboard
const crypto = require("crypto");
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

const VALID_CATEGORIES = [
  "Road & Potholes",
  "Waste Management",
  "Drainage & Sanitation",
  "Street Lighting",
  "Public Infrastructure",
  "Water-related Issues",
  "Other",
];

// Cache photo validation by SHA-256 hash for 15 minutes so upload + submit only uses 1 AI call
const PHOTO_CACHE = new Map();
const PHOTO_CACHE_TTL_MS = 15 * 60 * 1000;
const PHOTO_CACHE_MAX = 200;

function hashPhoto(dataUrl) {
  return crypto.createHash("sha256").update(String(dataUrl)).digest("hex");
}

function getCachedPhotoCheck(hash) {
  const entry = PHOTO_CACHE.get(hash);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    PHOTO_CACHE.delete(hash);
    return null;
  }
  return entry.value;
}

function setCachedPhotoCheck(hash, value) {
  if (PHOTO_CACHE.size >= PHOTO_CACHE_MAX) {
    const oldestKey = PHOTO_CACHE.keys().next().value;
    if (oldestKey) PHOTO_CACHE.delete(oldestKey);
  }
  PHOTO_CACHE.set(hash, { value, expiresAt: Date.now() + PHOTO_CACHE_TTL_MS });
}

// Strict AI Vision check: only allow real civic issues matching valid categories
async function validateCivicPhoto(photo) {
  if (typeof photo !== "string" || !photo.startsWith("data:image/")) {
    return {
      isValid: false,
      detectedCategory: null,
      reason: "Please provide a valid image file.",
    };
  }

  const hash = hashPhoto(photo);
  const cached = getCachedPhotoCheck(hash);
  if (cached) return cached;

  if (!process.env.GROQ_API_KEY) {
    throw new Error("Photo verification is unavailable (GROQ_API_KEY is not configured).");
  }

  const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: "qwen/qwen3.8-27b",
      reasoning_effort: "none",
      response_format: { type: "json_object" },
      temperature: 0,
      max_tokens: 300,
      messages: [
        {
          role: "system",
          content:
            "You are a strict photo moderator for a municipal civic-issue reporting app in India. Your job is to reject random or irrelevant photos and approve ONLY photos showing a real, visible public civic issue.",
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `Inspect this image carefully and decide if it shows a genuine public/civic problem belonging to one of these exact categories:
1. "Road & Potholes" — potholes, broken/cracked asphalt, sinkholes, damaged speed breakers, dug-up or ruined roads.
2. "Waste Management" — garbage piles, overflowing bins, dumped trash, littering, construction waste dumped publicly.
3. "Drainage & Sanitation" — clogged/overflowing drains, open or broken manholes, sewage overflow, dirty public sanitation spots.
4. "Street Lighting" — broken, leaning, damaged, or non-working street lamps, dangling wires on street light poles.
5. "Public Infrastructure" — broken footpaths/pavements, damaged railings, bus stops, park benches, public signage, traffic lights, public walls/bridges.
6. "Water-related Issues" — burst or leaking water pipelines, flooded/waterlogged streets, broken public water taps.
7. "Other" — ONLY other genuine outdoor municipal/public hazards (e.g., fallen tree blocking a road, snapped overhead cables, hazardous road obstruction).

REJECT (set isValid: false) for ANY of the following:
- Selfies, portraits, group photos, or random people
- Pets, animals, food, indoor rooms, desks, laptops, household objects, or vehicles with no civic defect
- Screenshots, memes, documents, QR codes, drawings, or text images
- Clean/normal roads, buildings, or scenery with no visible civic issue
- Pitch-black, completely blurry, or unrecognizable images

Reply ONLY with valid JSON:
{
  "isValid": true or false,
  "category": "exact category name from the 7 options above if valid, else null",
  "reason": "1 short, clear sentence explaining what is seen and why it was approved or rejected"
}`,
            },
            {
              type: "image_url",
              image_url: { url: photo },
            },
          ],
        },
      ],
    }),
  });

  const data = await groqRes.json();
  if (!groqRes.ok) {
    throw new Error(data.error?.message || "Groq photo validation failed");
  }

  const rawText = (data.choices?.[0]?.message?.content || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  const jsonMatch = rawText.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error("Could not parse photo verification result.");
  }

  const parsed = JSON.parse(jsonMatch[0]);
  const detectedCategory = VALID_CATEGORIES.includes(parsed.category) ? parsed.category : null;
  const isValid = Boolean(parsed.isValid) && Boolean(detectedCategory);

  const result = {
    isValid,
    detectedCategory,
    reason:
      parsed.reason ||
      (isValid
        ? `Verified as a valid ${detectedCategory} issue.`
        : "This photo does not appear to show a valid civic issue."),
  };

  setCachedPhotoCheck(hash, result);
  return result;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "near", "here", "there",
  "have", "has", "been", "very", "issue", "problem", "area", "road", "street",
  "please", "fix", "need", "needs", "broken", "damaged", "bad", "big", "small",
]);

function categoryVariants(category) {
  const resolved = LEGACY_CATEGORY[category] || category;
  const variants = new Set([resolved]);
  Object.entries(LEGACY_CATEGORY).forEach(([legacy, official]) => {
    if (official === resolved) variants.add(legacy);
  });
  return { resolved, variants: [...variants] };
}

function tokenize(text) {
  return new Set(
    String(text || "")
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
  );
}

function textSimilarity(a, b) {
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (!setA.size || !setB.size) return 0;
  let shared = 0;
  setA.forEach((w) => {
    if (setB.has(w)) shared += 1;
  });
  return shared / Math.min(setA.size, setB.size);
}

function formatDuplicatePayload(item, username) {
  const m = item.doc;
  return {
    id: m.id,
    title: m.title,
    category: m.category,
    description: m.description,
    status: m.status,
    location: m.location,
    address: m.location?.address || "",
    distance: item.distance,
    distanceMeters: item.distance,
    photo: m.photo,
    upvotes: m.upvotes || 0,
    hasUpvoted: (m.upvotedBy || []).includes(username),
  };
}

// Fallback when GROQ_API_KEY is absent or Groq fails
function fallbackDuplicateMatch(nearby, description, resolvedCategory) {
  const closest = nearby[0];
  if (!closest) return null;

  if (closest.distance <= 50) {
    return {
      item: closest,
      reason: `An open ${resolvedCategory} report already exists ${closest.distance} m away.`,
    };
  }

  let best = null;
  let bestScore = 0;
  for (const item of nearby) {
    const score = textSimilarity(description, item.doc.description);
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  if (best && bestScore >= 0.4) {
    return {
      item: best,
      reason: `A similar open ${resolvedCategory} report was found ${best.distance} m away.`,
    };
  }
  return null;
}

async function findDuplicateReport({ category, description, lat, lng, username }) {
  const numLat = lat != null ? Number(lat) : NaN;
  const numLng = lng != null ? Number(lng) : NaN;

  if (!category || !description || Number.isNaN(numLat) || Number.isNaN(numLng)) {
    return { isDuplicate: false };
  }

  const { resolved: resolvedCategory, variants } = categoryVariants(category);

  const openReports = await Report.find({
    status: { $ne: "Resolved" },
    category: { $in: variants },
    "location.lat": { $ne: null },
    "location.lng": { $ne: null },
  }).select("id title category description location status severity photo upvotes upvotedBy createdAt");

  const nearby = openReports
    .map((r) => ({
      doc: r,
      distance: Math.round(distanceMeters(numLat, numLng, Number(r.location.lat), Number(r.location.lng))),
    }))
    .filter((item) => !Number.isNaN(item.distance) && item.distance <= 200)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 5);

  if (nearby.length === 0) {
    return { isDuplicate: false };
  }

  if (!process.env.GROQ_API_KEY) {
    const fb = fallbackDuplicateMatch(nearby, description, resolvedCategory);
    return fb
      ? { isDuplicate: true, reason: fb.reason, duplicate: formatDuplicatePayload(fb.item, username) }
      : { isDuplicate: false };
  }

  try {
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
        reasoning_effort: "none",
        response_format: { type: "json_object" },
        temperature: 0.1,
        max_tokens: 400,
        messages: [
          {
            role: "system",
            content:
              "You detect duplicate civic issue reports in Bengaluru. Compare a new citizen report against existing open reports within 200 metres in the same category. If two reports refer to the same likely issue at the same spot (especially within 50m), mark isDuplicate as true. Reply ONLY with a valid JSON object.",
          },
          {
            role: "user",
            content: `New report (${resolvedCategory}): "${String(description).trim()}"

Existing nearby reports:
${JSON.stringify(candidates)}

Do any of these existing reports describe the same physical civic issue? Return ONLY JSON:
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
      throw new Error("Groq returned non-JSON duplicate response");
    }

    const parsed = JSON.parse(jsonMatch[0]);
    if (!parsed.isDuplicate) {
      return { isDuplicate: false };
    }

    const matchedItem = nearby.find((item) => item.doc.id === parsed.matchedId) || nearby[0];
    return {
      isDuplicate: true,
      reason: parsed.reason || "A similar open issue was already reported nearby.",
      duplicate: formatDuplicatePayload(matchedItem, username),
    };
  } catch (err) {
    console.error("Duplicate Check AI Error (using proximity fallback):", err.message);
    const fb = fallbackDuplicateMatch(nearby, description, resolvedCategory);
    return fb
      ? { isDuplicate: true, reason: fb.reason, duplicate: formatDuplicatePayload(fb.item, username) }
      : { isDuplicate: false };
  }
}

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

// Immediate photo validation when the citizen selects or captures a photo
router.post("/validate-photo", requireAuth("citizen"), async (req, res) => {
  try {
    const { photo } = req.body;
    if (!photo) {
      return res.status(400).json({ isValid: false, message: "No photo provided." });
    }
    const result = await validateCivicPhoto(photo);
    return res.json(result);
  } catch (err) {
    console.error("Photo Validation Error:", err.message);
    return res.status(503).json({
      isValid: false,
      message: "Could not verify the photo right now. Please try again.",
    });
  }
});

// AI + Geospatial Duplicate Detection (200m radius + Groq semantic match)
router.post("/check-duplicate", requireAuth("citizen"), async (req, res) => {
  try {
    const { category, description, lat, lng } = req.body;
    const result = await findDuplicateReport({
      category,
      description,
      lat,
      lng,
      username: req.user.username,
    });
    res.json(result);
  } catch (err) {
    console.error("Duplicate Check Error:", err.message);
    res.json({ isDuplicate: false });
  }
});

router.post("/", requireAuth("citizen"), async (req, res) => {
  try {
    const { category, description, location, severity, photo, force, ignoreDuplicate } = req.body;

    const address = String((location && location.address) || (typeof location === "string" ? location : "")).trim();
    const lat = location && location.lat != null ? Number(location.lat) : null;
    const lng = location && location.lng != null ? Number(location.lng) : null;

    if (!category || !description || !address || !photo) {
      return res.status(400).json({ message: "Please provide category, description, location and a photo." });
    }

    const resolvedCategory = LEGACY_CATEGORY[category] || category;
    if (!VALID_CATEGORIES.includes(resolvedCategory)) {
      return res.status(400).json({ message: "Please choose a valid issue category." });
    }

    const badLat = lat !== null && (Number.isNaN(lat) || lat < -90 || lat > 90);
    const badLng = lng !== null && (Number.isNaN(lng) || lng < -180 || lng > 180);
    if (badLat || badLng) {
      return res.status(400).json({ message: "Invalid map location." });
    }

    // Server-side photo enforcement (hits cache if already checked on upload)
    let photoCheck;
    try {
      photoCheck = await validateCivicPhoto(photo);
    } catch (err) {
      console.error("Submit Photo Validation Error:", err.message);
      return res.status(503).json({
        message: "Could not verify your photo right now. Please try submitting again.",
      });
    }

    if (!photoCheck.isValid) {
      return res.status(400).json({
        invalidPhoto: true,
        message: "Invalid photo: " + photoCheck.reason + " Please upload a photo of a real civic issue.",
      });
    }

    // Run duplicate detection unless the citizen explicitly chose "Submit New Report Anyway"
    if (!force && !ignoreDuplicate && lat !== null && lng !== null) {
      const dupCheck = await findDuplicateReport({
        category: resolvedCategory,
        description,
        lat,
        lng,
        username: req.user.username,
      });

      if (dupCheck.isDuplicate) {
        return res.status(409).json({
          message: dupCheck.reason,
          reason: dupCheck.reason,
          duplicate: dupCheck.duplicate,
        });
      }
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
      category: resolvedCategory,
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