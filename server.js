const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { promisify } = require("node:util");
const express = require("express");
const multer = require("multer");

if (fs.existsSync(path.join(__dirname, ".env"))) {
  process.loadEnvFile(path.join(__dirname, ".env"));
}

const { DatabaseSync } = require("node:sqlite");
const scrypt = promisify(crypto.scrypt);
const app = express();
const root = __dirname;
const dataDirectory = path.join(root, "data");
const uploadsDirectory = path.join(root, "uploads");
const databasePath = path.resolve(process.env.DATABASE_PATH || path.join(dataDirectory, "dealership.sqlite"));
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
const sessionLifetime = 8 * 60 * 60 * 1000;
const imageFallback = "https://images.unsplash.com/photo-1503376780353-7e6692767b70?auto=format&fit=crop&w=1000&q=82";
const bodyTypes = new Set(["SUV", "Coupe", "Sedan", "Convertible", "Hatchback", "Pickup", "Wagon", "Van", "Other"]);
const uploadedImagePattern = /^\/uploads\/[a-f0-9-]+\.(?:jpg|png|webp)$/;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireConfiguration() {
  const { ADMIN_USERNAME: username, ADMIN_PASSWORD: password, SESSION_SECRET: secret } = process.env;
  if (!username || username.trim() !== username || username.length > 64 || username.length < 3) {
    throw new Error("Set ADMIN_USERNAME in .env to a 3–64 character username.");
  }
  if (!password || password.length < 12 || password.length > 256) {
    throw new Error("Set ADMIN_PASSWORD in .env to a unique password between 12 and 256 characters.");
  }
  if (!secret || Buffer.byteLength(secret) < 32) {
    throw new Error("Set SESSION_SECRET in .env to a unique secret of at least 32 characters.");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a valid TCP port.");
  }
  return { username, password, secret };
}

function initializeDatabase() {
  fs.mkdirSync(dataDirectory, { recursive: true });
  fs.mkdirSync(uploadsDirectory, { recursive: true });
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS cars (
      id TEXT PRIMARY KEY,
      make TEXT NOT NULL,
      model TEXT NOT NULL,
      year INTEGER NOT NULL,
      price REAL NOT NULL,
      mileage INTEGER NOT NULL,
      engine TEXT NOT NULL DEFAULT '',
      horsepower INTEGER,
      acceleration REAL,
      city_consumption REAL,
      highway_consumption REAL,
      body TEXT NOT NULL,
      fuel TEXT NOT NULL,
      transmission TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      video_url TEXT NOT NULL DEFAULT '',
      featured INTEGER NOT NULL DEFAULT 0,
      label TEXT NOT NULL DEFAULT '',
      available INTEGER NOT NULL DEFAULT 1,
      sold INTEGER NOT NULL DEFAULT 0,
      images TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS cars_available_featured ON cars(available, featured);
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY,
      csrf_token TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS admin_sessions_expiry ON admin_sessions(expires_at);
    CREATE TABLE IF NOT EXISTS dealership_contact_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      phone1 TEXT NOT NULL DEFAULT '',
      phone2 TEXT NOT NULL DEFAULT '',
      whatsapp TEXT NOT NULL DEFAULT '',
      gmail TEXT NOT NULL DEFAULT '',
      instagram_url TEXT NOT NULL DEFAULT '',
      facebook_url TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      working_hours TEXT NOT NULL DEFAULT '',
      map_url TEXT NOT NULL DEFAULT '',
      finance_annual_rate REAL,
      finance_max_term_months INTEGER,
      finance_min_down_payment_percent REAL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS customer_inquiries (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      car_id TEXT NOT NULL DEFAULT '',
      car_title TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'new',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS customer_inquiries_created ON customer_inquiries(created_at DESC);
  `);
  const carColumns = new Set(db.prepare("PRAGMA table_info(cars)").all().map((column) => column.name));
  if (!carColumns.has("sold")) {
    db.exec("ALTER TABLE cars ADD COLUMN sold INTEGER NOT NULL DEFAULT 0");
  }
  const carMigrations = {
    acceleration: "REAL",
    city_consumption: "REAL",
    highway_consumption: "REAL",
    video_url: "TEXT NOT NULL DEFAULT ''"
  };
  for (const [column, definition] of Object.entries(carMigrations)) {
    if (!carColumns.has(column)) db.exec(`ALTER TABLE cars ADD COLUMN ${column} ${definition}`);
  }
  const contactColumns = new Set(db.prepare("PRAGMA table_info(dealership_contact_settings)").all().map((column) => column.name));
  const contactMigrations = {
    whatsapp: "TEXT NOT NULL DEFAULT ''",
    address: "TEXT NOT NULL DEFAULT ''",
    working_hours: "TEXT NOT NULL DEFAULT ''",
    map_url: "TEXT NOT NULL DEFAULT ''",
    finance_annual_rate: "REAL",
    finance_max_term_months: "INTEGER",
    finance_min_down_payment_percent: "REAL"
  };
  for (const [column, definition] of Object.entries(contactMigrations)) {
    if (!contactColumns.has(column)) db.exec(`ALTER TABLE dealership_contact_settings ADD COLUMN ${column} ${definition}`);
  }
  db.prepare(`
    INSERT OR IGNORE INTO dealership_contact_settings (id, updated_at)
    VALUES (1, ?)
  `).run(new Date().toISOString());
  return db;
}

function cookieValue(req, name) {
  const cookies = req.headers.cookie || "";
  for (const part of cookies.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return "";
    }
  }
  return "";
}

function tokenHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `ad1_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(sessionLifetime / 1000)}${secure}`);
}

function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `ad1_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
}

function sameOrigin(req, res, next) {
  const origin = req.get("origin");
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch {
      return next(new HttpError(403, "Request origin is not allowed."));
    }
    if (originHost !== req.get("host")) return next(new HttpError(403, "Request origin is not allowed."));
  }
  next();
}

function currentSession(req) {
  const token = cookieValue(req, "ad1_session");
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const session = db.prepare("SELECT csrf_token, expires_at FROM admin_sessions WHERE token_hash = ?").get(tokenHash(token));
  if (!session) return null;
  if (session.expires_at <= Date.now()) {
    db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").run(tokenHash(token));
    return null;
  }
  return { tokenHash: tokenHash(token), csrfToken: session.csrf_token };
}

function requireAdmin(req, res, next) {
  const session = currentSession(req);
  if (!session) return res.status(401).json({ error: "Please sign in to continue." });
  req.adminSession = session;
  next();
}

function requireCsrf(req, res, next) {
  if (!req.adminSession || req.get("x-csrf-token") !== req.adminSession.csrfToken) {
    return next(new HttpError(403, "Your session has expired. Refresh the page and sign in again."));
  }
  next();
}

function toCar(row) {
  const images = JSON.parse(row.images);
  return {
    id: row.id,
    make: row.make,
    model: row.model,
    year: row.year,
    price: row.price,
    mileage: row.mileage,
    engine: row.engine,
    horsepower: row.horsepower,
    acceleration: row.acceleration,
    cityConsumption: row.city_consumption,
    highwayConsumption: row.highway_consumption,
    body: row.body,
    fuel: row.fuel,
    transmission: row.transmission,
    color: row.color,
    description: row.description,
    videoUrl: row.video_url,
    featured: Boolean(row.featured),
    label: row.label,
    available: Boolean(row.available),
    sold: Boolean(row.sold),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    images,
    image: images[0] || imageFallback
  };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function getCarRows() {
  return db.prepare("SELECT * FROM cars ORDER BY featured DESC, created_at DESC, make COLLATE NOCASE, model COLLATE NOCASE").all();
}

function parseCarPayload(value) {
  let input;
  try {
    input = JSON.parse(value);
  } catch {
    throw new HttpError(400, "Car details are not valid JSON.");
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "Car details are required.");
  }
  const currentYear = new Date().getFullYear();
  const text = (key, label, max, required = false) => {
    const entry = input[key];
    if (typeof entry !== "string") {
      if (required) throw new HttpError(400, `${label} is required.`);
      return "";
    }
    const cleaned = entry.trim();
    if (required && !cleaned) throw new HttpError(400, `${label} is required.`);
    if (cleaned.length > max) throw new HttpError(400, `${label} must be ${max} characters or fewer.`);
    return cleaned;
  };
  const numeric = (key, label, min, max, integer = true) => {
    if (typeof input[key] !== "number") {
      throw new HttpError(400, `${label} is required and must be a number.`);
    }
    const value = input[key];
    if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
      throw new HttpError(400, `${label} must be a valid number between ${min} and ${max}.`);
    }
    return value;
  };
  const horsepower = input.horsepower === "" || input.horsepower === null || input.horsepower === undefined
    ? null
    : numeric("horsepower", "Horsepower", 1, 3000);
  const optionalNumber = (key, label, max) => {
    if (input[key] === "" || input[key] === null || input[key] === undefined) return null;
    return numeric(key, label, 0, max, false);
  };
  const videoUrl = text("videoUrl", "Video URL", 2048);
  if (videoUrl) {
    let url;
    try {
      url = new URL(videoUrl);
    } catch {
      throw new HttpError(400, "Video URL must be a valid HTTPS address.");
    }
    if (url.protocol !== "https:") throw new HttpError(400, "Video URL must be a valid HTTPS address.");
  }
  const body = text("body", "Body type", 32, true);
  if (!bodyTypes.has(body)) throw new HttpError(400, "Choose a supported body type.");
  const boolean = (key) => input[key] === true || input[key] === "true" || input[key] === 1;
  const sold = boolean("sold");
  return {
    make: text("make", "Brand", 80, true),
    model: text("model", "Model", 100, true),
    year: numeric("year", "Year", 1886, currentYear + 1),
    price: numeric("price", "Price", 0, 1000000000, false),
    mileage: numeric("mileage", "Mileage", 0, 10000000),
    engine: text("engine", "Engine", 100),
    horsepower,
    acceleration: optionalNumber("acceleration", "0-100 km/h", 120),
    cityConsumption: optionalNumber("cityConsumption", "City fuel consumption", 100),
    highwayConsumption: optionalNumber("highwayConsumption", "Highway fuel consumption", 100),
    body,
    fuel: text("fuel", "Fuel type", 40, true),
    transmission: text("transmission", "Transmission", 60, true),
    color: text("color", "Color", 60),
    description: text("description", "Description", 5000),
    videoUrl,
    featured: boolean("featured"),
    label: text("label", "Listing label", 40),
    available: sold ? false : input.available === undefined ? true : boolean("available"),
    sold
  };
}

function parseContactPayload(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "Contact settings are invalid.");
  }
  const text = (key, maxLength) => {
    const value = input[key];
    if (typeof value !== "string") throw new HttpError(400, "Contact settings are invalid.");
    const cleaned = value.trim();
    if (cleaned.length > maxLength) throw new HttpError(400, "Contact settings are invalid.");
    return cleaned;
  };
  const phone1 = text("phone1", 40);
  const phone2 = text("phone2", 40);
  const whatsapp = text("whatsapp", 40);
  const gmail = text("gmail", 254);
  const instagramUrl = text("instagramUrl", 2048);
  const facebookUrl = text("facebookUrl", 2048);
  const address = text("address", 500);
  const workingHours = text("workingHours", 200);
  const mapUrl = text("mapUrl", 2048);
  const phonePattern = /^[+()\d.\-\s]*$/;
  if (!phonePattern.test(phone1) || !phonePattern.test(phone2) || !phonePattern.test(whatsapp)) {
    throw new HttpError(400, "Contact settings are invalid.");
  }
  if (gmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(gmail)) {
    throw new HttpError(400, "Contact settings are invalid.");
  }
  for (const value of [instagramUrl, facebookUrl, mapUrl]) {
    if (!value) continue;
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new HttpError(400, "Contact settings are invalid.");
    }
    if (url.protocol !== "https:" || !url.hostname.includes(".")) {
      throw new HttpError(400, "Contact settings are invalid.");
    }
  }
  const optionalNumber = (key, min, max, integer = false) => {
    const raw = input[key];
    if (raw === "" || raw === null || raw === undefined) return null;
    const number = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
      throw new HttpError(400, "Contact settings are invalid.");
    }
    return number;
  };
  return {
    phone1, phone2, whatsapp, gmail, instagramUrl, facebookUrl, address, workingHours, mapUrl,
    financeAnnualRate: optionalNumber("financeAnnualRate", 0, 100),
    financeMaxTermMonths: optionalNumber("financeMaxTermMonths", 1, 360, true),
    financeMinDownPaymentPercent: optionalNumber("financeMinDownPaymentPercent", 0, 100)
  };
}

function parseInquiryPayload(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new HttpError(400, "Inquiry details are invalid.");
  }
  const text = (key, maxLength, required = false) => {
    const value = input[key];
    if (typeof value !== "string") {
      if (required) throw new HttpError(400, "Please complete your name and phone number.");
      return "";
    }
    const cleaned = value.trim();
    if (required && !cleaned) throw new HttpError(400, "Please complete your name and phone number.");
    if (cleaned.length > maxLength) throw new HttpError(400, "Inquiry details exceed the allowed length.");
    return cleaned;
  };
  const name = text("name", 120, true);
  const phone = text("phone", 40, true);
  const email = text("email", 254);
  const carId = text("carId", 80);
  const message = text("message", 3000);
  if (name.length < 2 || phone.replace(/\D/g, "").length < 7 || !/^[+()\d.\-\s]+$/.test(phone)) {
    throw new HttpError(400, "Enter a valid name and phone number.");
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Enter a valid email address.");
  }
  let carTitle = "";
  if (carId) {
    const car = db.prepare("SELECT id, make, model, year FROM cars WHERE id = ? AND (available = 1 OR sold = 1)").get(carId);
    if (!car) throw new HttpError(400, "The selected vehicle is no longer available.");
    carTitle = `${car.year} ${car.make} ${car.model}`;
  }
  return { name, phone, email, carId, carTitle, message };
}

function parseExistingImages(value, currentImages) {
  let images;
  try {
    images = JSON.parse(value || "[]");
  } catch {
    throw new HttpError(400, "The selected existing photos are invalid.");
  }
  if (!Array.isArray(images) || images.length > 50 || images.some((image) =>
    typeof image !== "string" || !currentImages.includes(image))) {
    throw new HttpError(400, "The selected existing photos are invalid.");
  }
  return [...new Set(images)];
}

function safeImageExtension(file) {
  const bytes = file.buffer;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  throw new HttpError(400, "One of the uploaded files is not a valid JPEG, PNG, or WebP image.");
}

async function saveUploads(files) {
  const saved = [];
  try {
    for (const file of files) {
      const extension = safeImageExtension(file);
      const filename = `${crypto.randomUUID()}.${extension}`;
      await fs.promises.writeFile(path.join(uploadsDirectory, filename), file.buffer, { flag: "wx" });
      saved.push(`/uploads/${filename}`);
    }
    return saved;
  } catch (error) {
    await removeUploadedFiles(saved);
    throw error;
  }
}

async function removeUploadedFiles(images) {
  await Promise.all(images.filter((image) => uploadedImagePattern.test(image)).map(async (image) => {
    try {
      await fs.promises.unlink(path.join(uploadsDirectory, path.basename(image)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }));
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 50, fields: 2, fieldSize: 12 * 1024, parts: 52 },
  fileFilter(req, file, callback) {
    if (["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) return callback(null, true);
    callback(new HttpError(400, "Upload JPEG, PNG, or WebP photos only."));
  }
});

function withUploads(req, res, next) {
  upload.array("photos", 50)(req, res, (error) => {
    if (error) return next(error);
    next();
  });
}

function insertCar(car, images) {
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO cars (
      id, make, model, year, price, mileage, engine, horsepower, acceleration, city_consumption,
      highway_consumption, body, fuel, transmission, color, description, video_url, featured,
      label, available, sold, images, created_at, updated_at
    ) VALUES (
      @id, @make, @model, @year, @price, @mileage, @engine, @horsepower, @acceleration, @cityConsumption,
      @highwayConsumption, @body, @fuel, @transmission, @color, @description, @videoUrl, @featured,
      @label, @available, @sold, @images, @now, @now
    )
  `).run({
    id, ...car, featured: car.featured ? 1 : 0, available: car.available ? 1 : 0, sold: car.sold ? 1 : 0,
    images: JSON.stringify(images), now
  });
  return id;
}

const { username: adminUsername, password: adminPassword, secret: sessionSecret } = requireConfiguration();
const db = initializeDatabase();
const passwordSalt = crypto.createHash("sha256").update(sessionSecret).digest();
const passwordHashPromise = scrypt(adminPassword, passwordSalt, 64);
const loginAttempts = new Map();
const loginWindow = 15 * 60 * 1000;
const loginLimit = 5;

setInterval(() => {
  const now = Date.now();
  db.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").run(now);
  for (const [ip, attempt] of loginAttempts) {
    if (now - attempt.firstAt > loginWindow) loginAttempts.delete(ip);
  }
}, 15 * 60 * 1000).unref();

app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy", "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' https://images.unsplash.com blob: data:; media-src 'self' https:; frame-src https://www.youtube-nocookie.com https://www.youtube.com; connect-src 'self'");
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
});
app.use("/api/admin", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "16kb", strict: true }));
app.use("/uploads", express.static(uploadsDirectory, {
  dotfiles: "deny",
  index: false,
  fallthrough: false,
  maxAge: process.env.NODE_ENV === "production" ? "1d" : 0,
  setHeaders(res) {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
  }
}));

app.get("/", (req, res) => res.sendFile(path.join(root, "index.html"), { headers: { "Cache-Control": "no-store" } }));
app.get("/car/:id", (req, res) => {
  const row = db.prepare("SELECT * FROM cars WHERE id = ?").get(req.params.id);
  if (!row || (!row.available && !row.sold)) return res.status(404).sendFile(path.join(root, "404.html"));
  const car = toCar(row);
  const title = `${car.year} ${car.make} ${car.model} | Abu Dhabi Cars №1`;
  const description = (car.description || `${title}. View vehicle specifications, photos and contact Abu Dhabi Cars №1.`).slice(0, 300);
  const pageUrl = new URL(req.originalUrl, `${req.protocol}://${req.get("host")}`).href;
  let html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  html = html.replace(/<title[^>]*>[\s\S]*?<\/title>/, `<title>${escapeHtml(title)}</title>`);
  html = html.replace(/(<meta name="description"[^>]*content=")[^"]*"/, `$1${escapeHtml(description)}"`);
  html = html.replace(/(<meta property="og:title"[^>]*content=")[^"]*"/, `$1${escapeHtml(title)}"`);
  html = html.replace(/(<meta property="og:description"[^>]*content=")[^"]*"/, `$1${escapeHtml(description)}"`);
  html = html.replace(/(<meta property="og:image"[^>]*content=")[^"]*"/, `$1${escapeHtml(new URL(car.image, pageUrl).href)}"`);
  html = html.replace(/(<meta property="og:url"[^>]*content=")[^"]*"/, `$1${escapeHtml(pageUrl)}"`);
  html = html.replace(/(<meta name="twitter:title"[^>]*content=")[^"]*"/, `$1${escapeHtml(title)}"`);
  html = html.replace(/(<meta name="twitter:description"[^>]*content=")[^"]*"/, `$1${escapeHtml(description)}"`);
  html = html.replace(/(<meta name="twitter:image"[^>]*content=")[^"]*"/, `$1${escapeHtml(new URL(car.image, pageUrl).href)}"`);
  html = html.replace(/(<link rel="canonical"[^>]*href=")[^"]*"/, `$1${escapeHtml(pageUrl)}"`);
  res.setHeader("Cache-Control", "no-store");
  res.type("html").send(html);
});
app.get("/admin", (req, res) => res.sendFile(path.join(root, "admin.html"), { headers: { "Cache-Control": "no-store" } }));
app.get("/admin/", (req, res) => res.redirect(301, "/admin"));
app.get("/styles.css", (req, res) => res.sendFile(path.join(root, "styles.css")));
app.get("/app.js", (req, res) => res.sendFile(path.join(root, "app.js")));
app.get("/public-i18n.js", (req, res) => res.sendFile(path.join(root, "public-i18n.js")));
app.get("/admin.css", (req, res) => res.sendFile(path.join(root, "admin.css")));
app.get("/admin.js", (req, res) => res.sendFile(path.join(root, "admin.js")));
app.get("/admin-i18n.js", (req, res) => res.sendFile(path.join(root, "admin-i18n.js")));

app.get("/api/cars", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(getCarRows().filter((car) => car.available || car.sold).map(toCar));
});

app.get("/api/cars/:id", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const row = db.prepare("SELECT * FROM cars WHERE id = ?").get(req.params.id);
  if (!row || (!row.available && !row.sold)) return res.status(404).json({ error: "This vehicle is not available." });
  res.json(toCar(row));
});

app.get("/api/contact", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const settings = db.prepare("SELECT * FROM dealership_contact_settings WHERE id = 1").get();
  res.json({
    phone1: settings.phone1,
    phone2: settings.phone2,
    whatsapp: settings.whatsapp,
    gmail: settings.gmail,
    instagramUrl: settings.instagram_url,
    facebookUrl: settings.facebook_url,
    address: settings.address,
    workingHours: settings.working_hours,
    mapUrl: settings.map_url,
    financeAnnualRate: settings.finance_annual_rate,
    financeMaxTermMonths: settings.finance_max_term_months,
    financeMinDownPaymentPercent: settings.finance_min_down_payment_percent
  });
});

const inquiryAttempts = new Map();
app.post("/api/inquiries", sameOrigin, (req, res) => {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const attempt = inquiryAttempts.get(ip);
  if (attempt && now - attempt.firstAt < 15 * 60 * 1000 && attempt.count >= 8) {
    return res.status(429).json({ error: "Too many inquiries. Please try again later." });
  }
  if (!attempt || now - attempt.firstAt >= 15 * 60 * 1000) {
    inquiryAttempts.set(ip, { firstAt: now, count: 0 });
  }
  const inquiry = parseInquiryPayload(req.body);
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO customer_inquiries (id, name, phone, email, car_id, car_title, message, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, inquiry.name, inquiry.phone, inquiry.email, inquiry.carId, inquiry.carTitle, inquiry.message, new Date(now).toISOString());
  inquiryAttempts.get(ip).count += 1;
  res.status(201).json({ id, submitted: true });
});

app.get("/api/admin/session", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const session = currentSession(req);
  res.json(session ? { authenticated: true, csrfToken: session.csrfToken } : { authenticated: false });
});

const loginAttemptsFor = (ip) => loginAttempts.get(ip);
app.post("/api/admin/login", sameOrigin, async (req, res) => {
  const ip = req.socket.remoteAddress || "unknown";
  const now = Date.now();
  let attempt = loginAttemptsFor(ip);
  if (attempt && now - attempt.firstAt >= loginWindow) {
    loginAttempts.delete(ip);
    attempt = null;
  }
  if (attempt && attempt.count >= loginLimit) {
    return res.status(429).json({ error: "Too many sign-in attempts. Please wait 15 minutes and try again." });
  }
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const suppliedUsername = typeof body.username === "string" ? body.username : "";
  const suppliedPassword = typeof body.password === "string" ? body.password : "";
  const candidateHash = await scrypt(suppliedPassword.slice(0, 256), passwordSalt, 64);
  const passwordHash = await passwordHashPromise;
  const passwordMatches = crypto.timingSafeEqual(passwordHash, candidateHash);
  if (suppliedUsername !== adminUsername || !passwordMatches) {
    if (!attempt) attempt = { count: 0, firstAt: now };
    attempt.count += 1;
    loginAttempts.set(ip, attempt);
    return res.status(401).json({ error: "Username or password is incorrect." });
  }
  loginAttempts.delete(ip);
  const token = crypto.randomBytes(32).toString("hex");
  const csrfToken = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO admin_sessions (token_hash, csrf_token, expires_at) VALUES (?, ?, ?)")
    .run(tokenHash(token), csrfToken, now + sessionLifetime);
  setSessionCookie(res, token);
  res.setHeader("Cache-Control", "no-store");
  res.json({ authenticated: true, csrfToken });
});

app.post("/api/admin/logout", requireAdmin, sameOrigin, requireCsrf, (req, res) => {
  db.prepare("DELETE FROM admin_sessions WHERE token_hash = ?").run(req.adminSession.tokenHash);
  clearSessionCookie(res);
  res.json({ authenticated: false });
});

app.get("/api/admin/cars", requireAdmin, (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json(getCarRows().map(toCar));
});

app.get("/api/admin/dashboard", requireAdmin, (req, res) => {
  const counts = db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN available = 1 AND sold = 0 THEN 1 ELSE 0 END) AS available,
      SUM(CASE WHEN sold = 1 THEN 1 ELSE 0 END) AS sold
    FROM cars
  `).get();
  const recentCars = db.prepare("SELECT * FROM cars ORDER BY created_at DESC LIMIT 5").all()
    .map((row) => ({ ...toCar(row), createdAt: row.created_at }));
  res.json({ total: counts.total, available: counts.available || 0, sold: counts.sold || 0, recentCars });
});

app.get("/api/admin/contact", requireAdmin, (req, res) => {
  const settings = db.prepare("SELECT * FROM dealership_contact_settings WHERE id = 1").get();
  res.json({
    phone1: settings.phone1,
    phone2: settings.phone2,
    whatsapp: settings.whatsapp,
    gmail: settings.gmail,
    instagramUrl: settings.instagram_url,
    facebookUrl: settings.facebook_url,
    address: settings.address,
    workingHours: settings.working_hours,
    mapUrl: settings.map_url,
    financeAnnualRate: settings.finance_annual_rate,
    financeMaxTermMonths: settings.finance_max_term_months,
    financeMinDownPaymentPercent: settings.finance_min_down_payment_percent
  });
});

app.get("/api/admin/inquiries", requireAdmin, (req, res) => {
  const inquiries = db.prepare(`
    SELECT id, name, phone, email, car_id AS carId, car_title AS carTitle,
      message, status, created_at AS createdAt
    FROM customer_inquiries
    ORDER BY created_at DESC
    LIMIT 200
  `).all();
  res.json(inquiries);
});

app.patch("/api/admin/inquiries/:id", requireAdmin, sameOrigin, requireCsrf, (req, res) => {
  const status = req.body && req.body.status;
  if (!["new", "contacted", "closed"].includes(status)) {
    throw new HttpError(400, "Choose a valid inquiry status.");
  }
  const result = db.prepare("UPDATE customer_inquiries SET status = ? WHERE id = ?").run(status, req.params.id);
  if (result.changes !== 1) throw new HttpError(404, "Inquiry not found.");
  res.json({ id: req.params.id, status });
});

app.delete("/api/admin/inquiries/:id", requireAdmin, sameOrigin, requireCsrf, (req, res) => {
  const result = db.prepare("DELETE FROM customer_inquiries WHERE id = ?").run(req.params.id);
  if (result.changes !== 1) throw new HttpError(404, "Inquiry not found.");
  res.status(204).end();
});

app.put("/api/admin/contact", requireAdmin, sameOrigin, requireCsrf, (req, res) => {
  const settings = parseContactPayload(req.body);
  db.prepare(`
    UPDATE dealership_contact_settings
    SET phone1 = ?, phone2 = ?, whatsapp = ?, gmail = ?, instagram_url = ?, facebook_url = ?,
      address = ?, working_hours = ?, map_url = ?, finance_annual_rate = ?,
      finance_max_term_months = ?, finance_min_down_payment_percent = ?, updated_at = ?
    WHERE id = 1
  `).run(
    settings.phone1, settings.phone2, settings.whatsapp, settings.gmail, settings.instagramUrl,
    settings.facebookUrl, settings.address, settings.workingHours, settings.mapUrl,
    settings.financeAnnualRate, settings.financeMaxTermMonths, settings.financeMinDownPaymentPercent,
    new Date().toISOString()
  );
  res.json(settings);
});

app.post("/api/admin/cars", requireAdmin, sameOrigin, requireCsrf, withUploads, async (req, res) => {
  const car = parseCarPayload(req.body.car);
  const images = await saveUploads(req.files || []);
  if (images.length < 1) throw new HttpError(400, "Upload at least one car photo.");
  let id;
  try {
    id = insertCar(car, images);
  } catch (error) {
    await removeUploadedFiles(images);
    throw error;
  }
  res.status(201).json(toCar(db.prepare("SELECT * FROM cars WHERE id = ?").get(id)));
});

app.patch("/api/admin/cars/:id", requireAdmin, sameOrigin, requireCsrf, withUploads, async (req, res) => {
  const current = db.prepare("SELECT * FROM cars WHERE id = ?").get(req.params.id);
  if (!current) throw new HttpError(404, "This car could not be found.");
  const car = parseCarPayload(req.body.car);
  const previousImages = JSON.parse(current.images);
  const retainedImages = parseExistingImages(req.body.existingImages, previousImages);
  const addedImages = await saveUploads(req.files || []);
  const images = [...retainedImages, ...addedImages];
  if (images.length < 1 || images.length > 50) {
    await removeUploadedFiles(addedImages);
    throw new HttpError(400, images.length < 1
      ? "Keep or upload at least one car photo."
      : "A car can have no more than 50 photos.");
  }
  let result;
  try {
    result = db.prepare(`
      UPDATE cars SET
        make = @make, model = @model, year = @year, price = @price, mileage = @mileage,
        engine = @engine, horsepower = @horsepower, acceleration = @acceleration,
        city_consumption = @cityConsumption, highway_consumption = @highwayConsumption,
        body = @body, fuel = @fuel, transmission = @transmission, color = @color,
        description = @description, video_url = @videoUrl,
        featured = @featured, label = @label, available = @available, sold = @sold, images = @images,
        updated_at = @updatedAt
      WHERE id = @id
    `).run({
      ...car,
      featured: car.featured ? 1 : 0,
      available: car.available ? 1 : 0,
      sold: car.sold ? 1 : 0,
      images: JSON.stringify(images),
      updatedAt: new Date().toISOString(),
      id: req.params.id
    });
  } catch (error) {
    await removeUploadedFiles(addedImages);
    throw error;
  }
  if (result.changes !== 1) {
    await removeUploadedFiles(addedImages);
    throw new HttpError(404, "This car could not be found.");
  }
  await removeUploadedFiles(previousImages.filter((image) => !images.includes(image)));
  res.json(toCar(db.prepare("SELECT * FROM cars WHERE id = ?").get(req.params.id)));
});

app.delete("/api/admin/cars/:id", requireAdmin, sameOrigin, requireCsrf, (req, res) => {
  const current = db.prepare("SELECT images FROM cars WHERE id = ?").get(req.params.id);
  if (!current) throw new HttpError(404, "This car could not be found.");
  db.prepare("DELETE FROM cars WHERE id = ?").run(req.params.id);
  removeUploadedFiles(JSON.parse(current.images)).catch((error) => {
    console.error("Could not clean up removed car photos:", error.message);
  });
  res.status(204).end();
});

app.use((req, res) => {
  if (req.path.startsWith("/api/")) return res.status(404).json({ error: "Not found." });
  res.status(404).sendFile(path.join(root, "404.html"));
});
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof multer.MulterError) {
    const message = error.code === "LIMIT_FILE_SIZE"
      ? "Each photo must be 8 MB or smaller."
      : error.code === "LIMIT_FILE_COUNT"
        ? "Upload no more than 50 photos."
        : "The photo upload is too large or contains too many fields.";
    return res.status(400).json({ error: message });
  }
  if (error.status) return res.status(error.status).json({ error: error.message });
  if (error.type === "entity.too.large") return res.status(413).json({ error: "The request is too large." });
  console.error("Request failed:", error.message);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

app.listen(port, host, () => {
  console.log(`Abu Dhabi Cars No. 1 listening on ${host}:${port}.`);
});
