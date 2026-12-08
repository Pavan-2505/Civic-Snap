# CivicSnap \- Community Issue Reporter

One folder, one server. The server serves the web pages **and** the API, so you only run one command.

```
CivicSnap/
├── server.js              starts everything (web pages + API + database connection)
├── seed.js                OPTIONAL demo data (npm run seed)
├── package.json           list of libraries to install
├── .env                   your private settings (database link, secret)   <- never share / upload this
├── .env.example           template of .env
├── models/                the 3 database collections
│   ├── Admin.js           -> "admins"
│   ├── Citizen.js         -> "citizens"
│   └── Report.js          -> "reports"
├── routes/
│   ├── auth.js            register / login / create admin
│   └── reports.js         create, read, update, delete reports
├── middleware/auth.js     checks the login token on protected routes
├── utils/geotag.js        reads the GPS location out of a saved photo (used to verify geotags)
└── public/                the web pages
    ├── login.html             choose Admin or Citizen
    ├── exif-gps.js            reads / writes the GPS location inside a JPEG (used by the pages AND the server)
    ├── geocam.js              in-app camera: takes the photo and stamps the live GPS location on it
    ├── citizen.html           citizen login
    ├── citizen_register.html  citizen sign-up
    ├── citizen_report.html    COMMUNITY MAP  (shows ALL reports)
    ├── add-issue.html         report an issue (photo + map pin)
    ├── my_reports.html        MY REPORTS     (shows ONLY your reports)
    ├── admin.html             admin login
    └── admin_dashboard.html   ADMIN: see every report, change status, delete, add admins
```

## The database: 1 database, 3 collections

In MongoDB you do not make 3 separate databases. You make **one database (`civic_snap`) with 3 collections** (think of them as 3 tables):

| Collection | What is stored | Used by |
| :---- | :---- | :---- |
| `admins` | admin username \+ hashed password | admin login, "Add New Admin" |
| `citizens` | citizen username \+ hashed password | citizen register / login |
| `reports` | every issue: title, category, description, address, lat/lng pin, photo, status, severity, reportedBy, admin note, dates | map, My Reports, admin dashboard |

## What you need to install

**1\. Node.js (LTS)** \- [https\://nodejs.org](https://nodejs.org) (download, install, keep clicking Next). Check with `node -v` in a terminal.

**2\. A MongoDB database. You do NOT have to install MongoDB. Pick one:**

### Option A \- MongoDB Atlas (cloud, in the browser, nothing to install)  \<- already set up in `.env`

1. Log in at [https\://cloud.mongodb.com](https://cloud.mongodb.com)  
2. Left menu **Security \> Network Access \> Add IP Address \> "Allow access from anywhere" (0.0.0.0/0)** \> Confirm. (Without this the server cannot connect.)  
3. That's it. Your connection string is already inside `.env`.

### Option B \- install MongoDB on this PC

1. Download **MongoDB Community Server** ([https\://www\.mongodb.com/try/download/community](https://www.mongodb.com/try/download/community)), run the installer, tick **"Install MongoDB Compass"**, and keep "Run as a Service" ticked.  
2. Open `.env`, put `#` in front of the Atlas `MONGO_URI` line and remove the `#` from the `mongodb://127.0.0.1:27017/civic_snap` line.

## Run it

```
npm install
npm start
```

You should see `Connected to MongoDB: civic_snap` and `CivicSnap running at http://localhost:3000`.

Then open [**http\://localhost:3000**](http://localhost:3000) in your browser. (Do not double-click the .html files. They only work when opened through the server.)

Optional demo data (so the map and dashboard are not empty):

```
npm run seed
```

## Logins

| Who | Username | Password |
| :---- | :---- | :---- |
| Admin (created automatically on first start) | `admin` | `admin123` |
| Citizen (after `npm run seed`) | `priya` / `arjun` | `priya123` / `arjun123` |
| New citizen | click "Register New User" on the citizen login page |  |
| New admin | log in as admin \> dashboard \> "Add New Admin" |  |

## How to VIEW and EDIT the database

**In the browser (Atlas):** cloud.mongodb.com \> your cluster \> **Browse Collections** \> database `civic_snap` \> click `admins`, `citizens` or `reports`.

- Edit: hover a document, click the pencil, change the value, **Update**.  
- Delete: hover a document, click the bin.  
- Add: **Insert Document**.

**On your PC (MongoDB Compass, free app):** download from [https\://www\.mongodb.com/try/download/compass](https://www.mongodb.com/try/download/compass), click **Add new connection**, paste the `MONGO_URI` value from `.env` (or `mongodb://127.0.0.1:27017` for Option B), **Connect**, then open `civic_snap`. Same pencil / bin / Add Data controls.

Notes:

- Passwords are stored **hashed** (long scrambled text starting with `$2a$`). You cannot type a normal password into the database by hand. To reset a user: delete their document and register again.  
- Changing a report's `status` in the database shows up on the My Reports page and dashboard immediately after a refresh.

## What each page does

| Page | Who | What it does |
| :---- | :---- | :---- |
| Community Map (`citizen_report.html`) | citizen | Every report from the `reports` collection as a pin, coloured by status. Click a pin for photo, details, who reported it. |
| My Reports (`my_reports.html`) | citizen | Only the reports **you** submitted, with status, admin note and the geotagged "photo of the fix" once resolved. The server decides who you are from your login token, so nobody can see another citizen's list. |
| Add Issue (`add-issue.html`) | citizen | Category, photo (auto-shrunk), description, address, map pin (app camera with GPS, the geotag of an uploaded photo, device GPS, or tap/drag). Saves to `reports`. |
| Admin Dashboard (`admin_dashboard.html`) | admin | Stats, category chart, searchable table of all reports, change status/category/note, add the "after" photo with the app camera (required to mark Resolved), delete report, add another admin. |

## Geotagged photos (camera + GPS)

The app can take the photo itself and write the GPS location into it, so a report (and the proof that it was fixed) is tied to a real place.

**Citizen: Add Issue**
- **"Take a photo with GPS"** opens the device camera inside the page and asks the device for a GPS fix. When the citizen taps **Capture**, the page:
  1. takes and shrinks the photo,
  2. prints a small stamp (coordinates, date and time) on the bottom of the picture,
  3. writes the same coordinates **inside the JPEG file** (EXIF GPS),
  4. places the map pin at that spot and fills the address. The pin can still be dragged.
- **Uploading an existing photo** also works: if the photo has a GPS tag, the pin is placed from it automatically. (Shrinking a photo erases its tag, so the page reads the tag first and writes it back into the smaller copy.)
- No GPS (permission blocked or indoors)? The camera still works, and the citizen taps the map to mark the spot.
- `location.source` records where each pin came from: `camera`, `photo`, `gps` or `map`.
  The **server double-checks** it: `camera` / `photo` are only kept if the saved photo really contains a GPS location and the pin is within 25 m of it. Otherwise it is stored as `map`.

**Admin: marking a report Resolved**
- To move a report to **Resolved** the admin **must** add a photo of the fixed issue. In the report's View popup: **"Take photo with GPS"** (GPS is required for admins, so Capture stays disabled until there is a GPS fix).
- If there is no camera, the admin can instead upload a photo **that already has a GPS tag**. A photo without a tag is rejected.
- The popup shows where the photo was taken and how far that is from the reported spot (a warning if it is more than 300 m away, but it does not block saving).
- The **server enforces the rule too**, not just the page: `PUT /api/reports/:id` with `status: "Resolved"` is refused (400) unless the report has a JPEG whose GPS location the server can read. The server also stores `afterLocation` (read from the photo itself), `resolvedAt` and `resolvedBy`.
- Re-opening a report (any status other than Resolved) clears `resolvedAt` / `resolvedBy`.
- Reports that were already Resolved before this feature are not affected; their old photos stay as they are.

**What the citizen sees**
- **My Reports:** "Resolved on <date> - photo of the fix", the photo, "GPS-stamped photo, taken at ... (N m from your report)" with an Open location link, plus the admin's note.
- **Community Map:** the pin's popup shows the same photo for resolved reports.

**Good to know**
- The camera and GPS need **HTTPS** (a Vercel link is fine) or `http://localhost`. On a phone opening `http://192.168.x.x:3000` they are blocked.
- Only **JPEG** photos carry the GPS tag this page reads. WhatsApp, Instagram and screenshots strip it. The phone camera app needs "Location tags" on.
- A laptop without GPS uses Wi-Fi positioning, which can be off by hundreds of metres. Phones are much more accurate.
- A live capture proves the photo was taken now at the device's reported location. It is strong evidence, not proof: someone determined could fake a device location.

## API (for your report / viva)

| Method \+ URL | Who can call it | Purpose |
| :---- | :---- | :---- |
| POST `/api/register` | anyone | create a citizen |
| POST `/api/login` | anyone | log in (send `role: "admin"` or `"citizen"`), returns a JWT token |
| POST `/api/admin/create` | admin | create another admin |
| GET `/api/reports` | any logged-in user | all reports (map \+ dashboard) |
| GET `/api/reports/mine` | citizen | only my reports |
| POST `/api/reports` | citizen | submit a report (`location: { address, lat, lng, source }`) |
| PUT `/api/reports/:id` | admin | update status / category / note / after photo. **Resolved is refused unless the report has a photo with a GPS location** |
| DELETE `/api/reports/:id` | admin | delete a report |

## What was changed from the team's original files (so everyone is in the loop)

- **One server on port 3000** serves the pages from `public/`. Before, `server.js` served the whole project folder, which would also have exposed `server.js` and `package.json` in the browser.  
- **3 collections** (`admins`, `citizens`, `reports`) instead of one `users` collection.  
- **Passwords are hashed (bcrypt)** and login uses a **JWT token**. Admin-only actions (update / delete / create admin) are now enforced on the **server**, not just by hiding buttons.  
- Registration always creates a **citizen** (before, anyone could send `role: "admin"` and make themselves an admin).  
- `reportedBy` is taken from the login token, so it cannot be faked.  
- Add Issue now has the **7 categories** the dashboard uses, a **map pin** (so reports appear on the Community Map), and photos are **shrunk** before upload (phone photos can be 5-10 MB).  
- `admin_dashboard.html` now has a login guard and sends the token; it sends only the fields an admin may change.  
- New pages: `my_reports.html`; rewritten `citizen_report.html` (real data instead of the hard-coded list).  
- Express 4 / Mongoose 8 are used (the earlier `package.json` listed Express 5 / Mongoose 9).

## Troubleshooting

| Message | Fix |
| :---- | :---- |
| `Could not connect to MongoDB ... ENOTFOUND / timed out / not authorized` | Atlas: add your IP under Network Access (Option A step 2\) and check the user/password in `.env`. |
| `connect ECONNREFUSED 127.0.0.1:27017` | You chose Option B but MongoDB is not running. Start the "MongoDB" Windows service, or switch to Option A. |
| `Missing JWT_SECRET in .env` | Copy `.env.example` to `.env` and fill it in. |
| `EADDRINUSE :::3000` | Something else uses port 3000\. Change `PORT` in `.env` (e.g. 3001\) and open that port. |
| Map is grey / blank | Needs internet (map tiles \+ Leaflet load from the web). |
| Pin address not auto-filled | Needs internet; you can type the address yourself. |
| "Please log in first" / sent back to login | Your 8-hour login expired. Log in again. |
| The camera does not open | The page must be `https://` or `http://localhost`, and the browser must be allowed to use the camera. |
| Admin: Capture says "GPS needed" | Allow location for the site, switch on the device's location, go near a window, then tap **Retry GPS**. |
| "That photo has no GPS location" | Use the **Take photo with GPS** button, or upload an original photo from the phone gallery (not from WhatsApp). |

## Security notes

- The Atlas password that was in the shared `_env` file has been pasted in plain text in a chat. After your demo, change it: Atlas \> **Database Access** \> Edit user \> **Edit Password**, then update `.env`.  
- `.env` is listed in `.gitignore`. Never upload it to GitHub.  
- Before any real use, replace the default `admin / admin123`: create your own admin from the dashboard, then delete the `admin` document in Atlas/Compass.