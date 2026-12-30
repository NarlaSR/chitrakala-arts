require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { Resend } = require('resend');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const sharp = require('sharp');
const { initializeDatabase, isDatabaseConfigured, pool } = require('./db');
const { commit } = require('./dbCommit');
const { evaluateSkipDbInit } = require('./startupOptions');
const { releaseInfo, createReadinessCheck, readinessResponse } = require('./deploymentInfo');
const db = require('./dbQueries');
const { statusWords, statusLabel, listingWords, quoteBasisWords, countryName, easternTime } = require('./statusWords');
const { deliverContactMessage, resolveRecipient, mailSetupNotes, sendOnce, describeError } = require('./contactDelivery');
const { locationRoute } = require('./geoCountry');
const { parseShipmentItemInput } = require('./shipmentItemInput');
const { SHIPMENT_TRANSITION_MAP, TERMINAL_SHIPMENT_STATUSES, allowedNextShipmentStatuses } = require('./shipmentTransitions');
const { validateShipmentDates, validateDepartureUnknown } = require('./shipmentDates');
const { parseMovementFilters } = require('./inventoryMovementFilters');
const { parseSizesPayload } = require('./artworkSizes');
const { resolveOrderItemSize } = require('./orderRequestItems');
const { parsePublicationFlag, resolveShowOnWebsite } = require('./publicationFlag');
const { calculateUsdPrice, getPriceForCountry, isInrPriceUnchanged } = require('./priceUtils');
const { maybeGenerateSku } = require('./skuUtils');
const { classifyPublicAvailability } = require('./publicAvailability');
const { computeUnitQuote, lineTotal, requestQuote } = require('./quotePricing');
const { pricingAudience, publicPriceFields, publicOrderRequest, inquiryOnlyEverywhere, pricingModeNote, publicText, withoutAmounts, UNKNOWN_COUNTRY } = require('./publicPricing');
const { accessOf, accessNote } = require('./accessLocation');
const { registerInvoicingRoutes } = require('./invoicing/routes');
const { registerSalesRoutes } = require('./sales/routes');
const { registerFinanceRoutes } = require('./finance/routes');
const { recordingGuard, recordingNote, recordingOn } = require('./recordingSwitch');
const { createAccessControl, isActiveRole, OWNER_ROLE } = require('./accessControl');
const { isAllowedOrigin } = require('./corsPolicy');

const app = express();
const PORT = process.env.PORT || 5000;
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';
const BASE_URL = process.env.BASE_URL || 'http://localhost:5000';

// Security warning for default JWT secret
if (JWT_SECRET === 'your-secret-key-change-in-production') {
  console.warn('⚠️  WARNING: Using default JWT_SECRET! Set JWT_SECRET environment variable in production!');
  if (process.env.NODE_ENV === 'production') {
    console.error('❌ CRITICAL: Cannot run in production with default JWT_SECRET!');
    process.exit(1);
  }
}

// Check if using database or JSON files
const USE_DATABASE = !!process.env.DATABASE_URL;

// Public website maintenance mode. The admin-controlled app_settings value
// ("maintenance_mode" key) is the primary source of truth so the site owner
// can toggle it from the admin UI with no code change or redeploy. The
// MAINTENANCE_MODE env var is only a fallback/default, used if no DB value
// has been set yet or if the DB read itself fails. Only the exact string
// "true" is ever treated as enabled.
const MAINTENANCE_MODE_ENV_DEFAULT = process.env.MAINTENANCE_MODE === 'true';

async function getMaintenanceMode() {
  try {
    const setting = await db.getAppSetting('maintenance_mode');
    if (setting) {
      return setting.value === 'true';
    }
  } catch (error) {
    console.error('Error reading maintenance_mode setting, falling back to env default:', error);
  }
  return MAINTENANCE_MODE_ENV_DEFAULT;
}

// Trust Railway proxy to get correct IP addresses for rate limiting
app.set('trust proxy', 1);

// CORS: which origins may call the API, per environment (see corsPolicy.js)
app.use(cors({
  origin: function (origin, callback) {
    if (isAllowedOrigin(origin)) return callback(null, true);
    const refused = new Error('Not allowed by CORS');
    refused.status = 403;
    refused.code = 'ORIGIN_NOT_ALLOWED';
    return callback(refused);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

// Security headers
app.use((req, res, next) => {
  // Prevent clickjacking
  res.setHeader('X-Frame-Options', 'DENY');
  // Prevent MIME type sniffing
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Enable XSS protection
  res.setHeader('X-XSS-Protection', '1; mode=block');
  // Referrer policy
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Content Security Policy
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: https:; script-src 'self'; style-src 'self' 'unsafe-inline'");
  next();
});

// Body parsing middleware - must be before any routes that read req.body
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Health/status endpoint - always accessible, including during maintenance mode
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Deployment verification (ARCH-CICD-01 Phase 3): the deployed commit, and whether the database answers a read-only
// `SELECT 1`. Both are public and contain no configuration detail; readiness queries the database at most every 5 s.
const SERVER_STARTED_AT = new Date();
const checkReadiness = createReadinessCheck({ query: (sql) => pool.query(sql), configured: isDatabaseConfigured() });
app.get('/api/version', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(releaseInfo(process.env, SERVER_STARTED_AT));
});
app.get('/api/health/ready', async (req, res) => {
  const { status, body } = readinessResponse(await checkReadiness());
  res.set('Cache-Control', 'no-store');
  res.status(status).json(body);
});

// Read-only maintenance mode status for the public frontend to poll.
// Reads the admin-controlled DB setting (falls back to env/default).
// What this request's access location may be shown. The website asks through its relay; asked directly, it answers
// "inquiry" because no location is known.
app.get('/api/config/public-pricing', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const audience = pricingAudience(accessOf(req).country);
  res.json({ mode: audience.mode, country: audience.country, inquiry_only: inquiryOnlyEverywhere() });
});

// Public text that should hold no price: the owner gets it as stored (the edit screens save what they load), everyone else
// without any typed amount. As on the owner routes, the account as it is now decides, not what an older token claims: a
// staff account, a demoted owner or a removed account reads what the public reads.
async function isSignedInOwner(req) {
  const token = (req.headers['authorization'] || '').split(' ')[1];
  if (!token) return false;
  try {
    const user = jwt.verify(token, JWT_SECRET);
    if (user.role !== OWNER_ROLE) return false;
    const row = await db.getUserByUsername(user.username);
    return Boolean(row && String(row.id) === String(user.id) && row.role === OWNER_ROLE);
  } catch {
    return false;
  }
}
const forReader = async (req, data) => ((await isSignedInOwner(req)) ? data : withoutAmounts(data));

app.get('/api/config/maintenance-mode', async (req, res) => {
  const maintenanceMode = await getMaintenanceMode();
  res.json({ maintenanceMode });
});

// Deprecated alias - kept working for backward compatibility with any
// existing callers of the original endpoint name. New code should use
// /api/config/maintenance-mode above.
app.get('/api/config/maintenance', async (req, res) => {
  const maintenanceMode = await getMaintenanceMode();
  res.json({ maintenanceMode });
});

// Access control (see accessControl.js). `authenticateToken` is OWNER ONLY, so every route that uses it is closed to
// staff. A route staff may use must say so by using `authenticateAccount`.
const { requireOwner: authenticateToken, requireAccount: authenticateAccount } = createAccessControl({
  jwt, secret: JWT_SECRET, findUser: (username) => db.getUserByUsername(username),
});

// Admin: read current maintenance mode state and who last changed it
app.get('/api/admin/settings/maintenance-mode', authenticateToken, async (req, res) => {
  try {
    const setting = await db.getAppSetting('maintenance_mode');
    res.json({
      maintenanceMode: setting ? setting.value === 'true' : MAINTENANCE_MODE_ENV_DEFAULT,
      updatedAt: setting ? setting.updated_at : null,
      updatedBy: setting ? setting.updated_by : null
    });
  } catch (error) {
    console.error('Error fetching maintenance mode setting:', error);
    res.status(500).json({ error: 'Failed to fetch maintenance mode setting' });
  }
});

// Admin: turn maintenance mode ON/OFF. Persists to the database and takes
// effect immediately for the public site - no code change or redeploy needed.
app.patch('/api/admin/settings/maintenance-mode', authenticateToken, async (req, res) => {
  try {
    const { maintenanceMode } = req.body;
    if (typeof maintenanceMode !== 'boolean') {
      return res.status(400).json({ error: 'maintenanceMode must be a boolean' });
    }

    const updated = await db.setAppSetting(
      'maintenance_mode',
      maintenanceMode ? 'true' : 'false',
      req.user.username
    );

    res.json({
      maintenanceMode: updated.value === 'true',
      updatedAt: updated.updated_at,
      updatedBy: updated.updated_by
    });
  } catch (error) {
    console.error('Error updating maintenance mode setting:', error);
    res.status(500).json({ error: 'Failed to update maintenance mode setting' });
  }
});

// Update only artwork USD price (admin override)
app.put('/api/artworks/:id/price', authenticateToken, async (req, res) => {
  try {
    const artwork = await db.getArtworkById(req.params.id);
    if (!artwork) return res.status(404).json({ error: 'Artwork not found' });

    const { price_usd, fx_rate_used, multiplier_used } = req.body;
    if (price_usd === undefined || price_usd === null || isNaN(Number(price_usd))) {
      return res.status(400).json({ error: 'Invalid price_usd' });
    }

    const newUsd = parseFloat(price_usd);

    const updated = await db.updateArtworkPriceUsd(req.params.id, newUsd, fx_rate_used || null, multiplier_used || null);
    if (!updated) return res.status(500).json({ error: 'Failed to update artwork price' });

    // Normalize updated_at for frontend
    if (updated && updated.updated_at) {
      updated.updatedAt = updated.updated_at;
      delete updated.updated_at;
    }

    res.json({ message: 'Price updated', artwork: updated });
  } catch (error) {
    console.error('Error updating artwork price:', error);
    res.status(500).json({ error: 'Failed to update artwork price' });
  }
});

// Static file serving
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Ensure uploads directory exists
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadsDir);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
  fileFilter: function (req, file, cb) {
    const filetypes = /jpeg|jpg|png|gif/;
    const mimetype = filetypes.test(file.mimetype);
    const extname = filetypes.test(path.extname(file.originalname).toLowerCase());
    
    if (mimetype && extname) {
      return cb(null, true);
    }
    cb(new Error('Only image files are allowed!'));
  }
});

// Configure Resend for email sending (HTTP-based, bypasses Railway SMTP blocking)
// Lazily initialized so missing RESEND_API_KEY doesn't crash the server on startup
let resend = null;
function getResend() {
  if (!resend) {
    if (!process.env.RESEND_API_KEY) {
      throw new Error('RESEND_API_KEY is not configured');
    }
    resend = new Resend(process.env.RESEND_API_KEY);
  }
  return resend;
}

// Rate limiter for contact form (3 submissions per hour per IP)
const contactLimiter =
  process.env.NODE_ENV === 'production'
    ? rateLimit({
        windowMs: 60 * 60 * 1000, // 1 hour
        max: 3,
        message: { error: 'Too many messages sent. Please try again later.' },
        standardHeaders: true,
        legacyHeaders: false,
        // Relayed messages arrive from the website host's addresses: count the visitor the relay reports.
        keyGenerator: (req) => ipKeyGenerator(accessOf(req).clientIp || req.ip),
      })
    : (req, res, next) => next(); // Disable rate limit in development

// A call that claims to come from the relay and cannot prove it is refused, never treated as a direct one.
const refuseUnprovenRelay = (req, res, next) => (accessOf(req).rejected
  ? res.status(503).json({ error: 'Your request could not be sent this way. Please try again.', code: 'RELAY_REFUSED' })
  : next());

// Rate limiter for login endpoint (prevent brute force attacks)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // 5 attempts per 15 minutes
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Rate limiter for public order request submissions (spam/abuse prevention)
const orderRequestLimiter =
  process.env.NODE_ENV === 'production'
    ? rateLimit({
        windowMs: 60 * 60 * 1000, // 1 hour
        max: 5,
        message: { error: 'Too many order requests submitted. Please try again later.' },
        standardHeaders: true,
        legacyHeaders: false,
        // A relayed request arrives from the website host's address: count it against the visitor it came from, or all
        // visitors would share one allowance. Only an authenticated relay is believed about that address.
        keyGenerator: (req) => ipKeyGenerator(accessOf(req).clientIp || req.ip),
      })
    : (req, res, next) => next(); // Disable rate limit in development

// Initialize default admin user in database
const initializeDefaultAdmin = async () => {
  try {
    const users = await db.getUsers();
    if (users.length === 0) {
      const defaultPassword = process.env.DEFAULT_ADMIN_PASSWORD;
      if (!defaultPassword) {
        throw new Error('DEFAULT_ADMIN_PASSWORD environment variable is required for admin setup.');
      }
      const hashedPassword = await bcrypt.hash(defaultPassword, 10);
      await db.createUser('admin-1', 'admin', hashedPassword, 'admin');
      console.log('✅ Default admin created - username: admin');
      console.warn('⚠️  IMPORTANT: Admin password is set from environment variable. Keep it secure!');
    }
  } catch (error) {
    console.error('Error initializing admin:', error);
  }
};

// Input validation helpers
const validateString = (str, minLength = 1, maxLength = 1000) => {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  return trimmed.length >= minLength && trimmed.length <= maxLength;
};

// ── Inventory-specific validation helpers ──────────────────────────────────

// Shared approved status set — used by both PUT and PATCH endpoints.
const ALLOWED_ARTWORK_STATUSES = new Set([
  'NEEDS_REVIEW', 'IN_STOCK', 'MADE_TO_ORDER', 'OUT_OF_STOCK', 'SOLD', 'ARCHIVED',
]);

// ── Order Request validation helpers (ORD-01) ─────────────────────────────

const ALLOWED_ORDER_REQUEST_STATUSES = new Set([
  'NEW', 'REVIEWING', 'QUOTE_SENT', 'CONFIRMED', 'CANCELLED', 'FULFILLED',
]);

const MAX_ORDER_REQUEST_ITEMS = 50;

// Returns a positive integer quantity, defaulting to 1 when not supplied.
// Returns null (invalid) for anything else.
const validateItemQuantity = (val) => {
  if (val === undefined || val === null || val === '') return 1;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 1 || n > 999) return null;
  return n;
};

// Valid SKU format: CKS-YYYY-(DM|LA|MM|WA|TA|MA|TD)-NNNNN (no size code).
// Rejects old size-based format (CKS-DM-SM-2026-0001) and retired codes (MW).
const VALID_SKU_PATTERN = /^CKS-\d{4}-(DM|LA|MM|WA|TA|MA|TD)-\d{5}$/;

const isValidInventorySku = (sku) => VALID_SKU_PATTERN.test(sku);

// Returns true when the request includes an explicit inventory-readiness override.
// Handles both JSON bodies (boolean true) and multipart/form-data bodies (string 'true').
const isInvOverride = (val) => val === true || val === 'true';

// Returns a 409 warning payload when an artwork has no INSPECTED or AVAILABLE physical
// inventory items, or null when at least one ready item exists and the save can proceed.
function buildInvWarningPayload(piSummary) {
  if (piSummary.some(r => r.status === 'INSPECTED' || r.status === 'AVAILABLE')) return null;
  return {
    warning: true,
    warning_type: 'NO_INSPECTED_OR_AVAILABLE_INVENTORY',
    requires_override: true,
    message: invReadinessMessage(piSummary),
    summary: piSummary,
  };
}

function invReadinessMessage(piSummary) {
  if (!piSummary.length) {
    return 'No physical inventory records exist for this artwork. Publish without verified physical inventory?';
  }
  const s = new Set(piSummary.map(r => r.status));
  if (s.has('IN_TRANSIT')) {
    return "This artwork's inventory is currently in transit. No item has arrived or been inspected yet.";
  }
  if (s.has('RECEIVED') || s.has('INSPECTION_REQUIRED')) {
    return 'This artwork has arrived but has not yet been inspected. Mark at least one item Inspected or Available before publishing.';
  }
  if (s.has('PENDING_SHIPMENT') && !s.has('DAMAGED') && !s.has('ARCHIVED')) {
    return "This artwork's inventory is pending shipment from India. No item has arrived or been inspected yet.";
  }
  if (s.has('DAMAGED') && !s.has('ARCHIVED')) {
    return "This artwork's inventory is marked as damaged. No item is available or inspected.";
  }
  if (s.has('ARCHIVED')) {
    return "This artwork's inventory has been archived. No item is available or inspected.";
  }
  const detail = piSummary.map(r => `${r.count} ${r.status.replace(/_/g, ' ')}`).join(', ');
  return `This artwork has no inspected or available inventory. Current inventory state: ${detail}.`;
}

// Returns the integer value, null if not supplied, or { error } if invalid.
const validateQuantity = (val) => {
  if (val === undefined || val === null || val === '') return null; // not provided
  const n = Number(val);
  if (!Number.isInteger(n)) return { error: 'Quantity must be a whole number.' };
  if (n < 0) return { error: 'Quantity cannot be negative.' };
  return n; // 0 is valid (out-of-stock quantity)
};

const validateEmail = (email) => {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return typeof email === 'string' && email.length <= 254 && emailRegex.test(email);
};

// Escapes user-supplied text before interpolating it into an HTML email body.
const sanitizeHTML = (str) => {
  return String(str).replace(/[&<>"']/g, (match) => {
    const escape = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    };
    return escape[match];
  });
};

const validatePrice = (price) => {
  const num = parseFloat(price);
  return !isNaN(num) && num >= 0 && num <= 999999.99;
};

const validateArtworkId = (id) => {
  return typeof id === 'string' && /^art-\d+$/.test(id);
};

// Helper function to compress and optimize images
const compressImage = async (inputBuffer) => {
  try {
    return await sharp(inputBuffer)
      .resize(1920, 1920, { 
        fit: 'inside', 
        withoutEnlargement: true // Don't upscale smaller images
      })
      .jpeg({ quality: 85, mozjpeg: true }) // High quality JPEG compression
      .toBuffer();
  } catch (error) {
    console.error('Error compressing image:', error);
    // Return original if compression fails
    return inputBuffer;
  }
};

// Auth Routes
app.post('/api/auth/login', loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body;
    
    // Validate input
    if (!validateString(username, 3, 50)) {
      return res.status(400).json({ error: 'Invalid username format' });
    }
    if (!validateString(password, 6, 100)) {
      return res.status(400).json({ error: 'Invalid password format' });
    }

    const user = await db.getUserByUsername(username);

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const validPassword = await bcrypt.compare(password, user.password);
    // Only the owner and active staff can sign in.
    if (!validPassword || !isActiveRole(user.role)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { id: user.id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        role: user.role
      }
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

app.get('/api/auth/verify', authenticateAccount, (req, res) => {
  res.json({ valid: true, user: req.user });
});

// Image serving routes (serve images from database)
app.get('/api/images/artworks/:id', async (req, res) => {
  try {
    const imageData = await db.getArtworkImage(req.params.id);
    if (!imageData || !imageData.image_data) {
      return res.status(404).json({ error: 'Image not found' });
    }
    // Set CORS headers for cross-origin image requests
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET');
    res.setHeader('Content-Type', imageData.image_mime_type || 'image/jpeg');
    // Disable browser caching so cache-busting works
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.send(imageData.image_data);
  } catch (error) {
    console.error('Error serving artwork image:', error);
    res.status(500).json({ error: 'Failed to serve image' });
  }
});

app.get('/api/images/about', async (req, res) => {
  try {
    const imageData = await db.getAboutImage();
    if (!imageData || !imageData.story_image_data) {
      return res.status(404).json({ error: 'Image not found' });
    }
    // Set CORS headers for cross-origin image requests
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET');
    res.setHeader('Content-Type', imageData.story_image_mime_type || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=31536000');
    res.send(imageData.story_image_data);
  } catch (error) {
    console.error('Error serving about image:', error);
    res.status(500).json({ error: 'Failed to serve image' });
  }
});

app.get('/api/images/logo', async (req, res) => {
  try {
    const imageData = await db.getLogoImage();
    if (!imageData || !imageData.logo_data) {
      return res.status(404).json({ error: 'Image not found' });
    }
    res.setHeader('Content-Type', imageData.logo_mime_type || 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=31536000');
    res.send(imageData.logo_data);
  } catch (error) {
    console.error('Error serving logo image:', error);
    res.status(500).json({ error: 'Failed to serve image' });
  }
});

// Artwork Routes

// Public-safe artwork size shape (WEB-PUB-01) — only fields the public UI
// needs/displays. No admin-only fields (artwork_id, created_at) exist on
// this nested object today, but shaping it explicitly keeps that true.
function shapePublicArtworkSize(size, availability, audience) {
  return {
    id: size.id,
    size_label: publicText(size.size_label, audience),
    ...publicPriceFields(size, audience),
    // D6: IN_STOCK | MADE_TO_ORDER | UNAVAILABLE — classification only, never counts or unit ids.
    availability: availability || undefined,
  };
}

// Public-safe artwork shape (WEB-PUB-01). Explicit whitelist so admin-only/
// internal fields (show_on_website, sku, quantity, fx_rate_used,
// multiplier_used, created_at, image_mime_type) are never sent to public
// clients — confirmed via investigation that none of these are read by any
// public-facing frontend code (see docs/public-catalog/WEB-PUB-01-*.md).
//
// Applied ONLY to the two public GET route responses below — never inside
// dbQueries.js — because db.getArtworkById()/db.getArtworks() are also
// called internally by POST /api/order-requests, which needs the full
// (unshaped) object (e.g. artwork.sku) to build its order_request_items
// snapshot. Shaping the shared DB functions instead of the HTTP response
// here would have silently broken that snapshot capture.
function shapePublicArtwork(artwork, classification, audience) {
  const sizeStates = new Map(((classification && classification.sizes) || []).map((s) => [s.id, s.availability]));
  return {
    id: artwork.id,
    title: publicText(artwork.title, audience),
    category: artwork.category,
    description: publicText(artwork.description, audience),
    dimensions: publicText(artwork.dimensions, audience),
    materials: publicText(artwork.materials, audience),
    image: artwork.image,
    featured: artwork.featured,
    ...publicPriceFields(artwork, audience),
    // What was decided about amounts in this response, and for which access country (see publicPricing.js).
    public_pricing: audience.mode,
    pricing_for: audience.country,
    status: artwork.status,
    // D6: inventory-aware public availability (see publicAvailability.js); `status` above stays the catalog status.
    availability: classification ? classification.availability : undefined,
    sizes: Array.isArray(artwork.sizes) ? artwork.sizes.map((s) => shapePublicArtworkSize(s, sizeStates.get(s.id), audience)) : [],
    updatedAt: artwork.updated_at || artwork.updatedAt || null,
  };
}

// Shapes public artworks WITH inventory-aware availability: one grouped query for all of them, then a pure
// classification per artwork. Read-only — it never changes a status or an inventory record.
async function shapePublicArtworksWithAvailability(artworks, audience) {
  const units = await db.getPublicAvailableUnitCounts(artworks.map((a) => a.id));
  const byArtwork = new Map();
  for (const u of units) {
    if (!byArtwork.has(u.artwork_id)) byArtwork.set(u.artwork_id, []);
    byArtwork.get(u.artwork_id).push(u);
  }
  return artworks.map((a) => shapePublicArtwork(a, classifyPublicAvailability(a, byArtwork.get(a.id) || []), audience));
}

// Get all artworks (public). Optional ?category=<slug> filters server-side
// (WEB-CAT-02) — omitted, empty, or non-string values behave exactly as
// before (all public artworks, no filter).
app.get('/api/artworks', async (req, res) => {
  try {
    const categorySlug = typeof req.query.category === 'string' && req.query.category.trim() !== ''
      ? req.query.category.trim()
      : null;
    const artworks = await db.getArtworks(categorySlug);
    res.set('Cache-Control', 'no-store'); // the amounts depend on the access location and must not be replayed
    res.json(await shapePublicArtworksWithAvailability(artworks, pricingAudience(accessOf(req).country)));
  } catch (error) {
    console.error('Error reading artworks:', error);
    res.status(500).json({ error: 'Failed to fetch artworks' });
  }
});

// Get artwork by ID (public — only IN_STOCK or MADE_TO_ORDER with show_on_website=true)
app.get('/api/artworks/:id', async (req, res) => {
  try {
    const artwork = await db.getArtworkById(req.params.id, true);
    if (!artwork) {
      return res.status(404).json({ error: 'Artwork not found' });
    }
    res.set('Cache-Control', 'no-store');
    res.json((await shapePublicArtworksWithAvailability([artwork], pricingAudience(accessOf(req).country)))[0]);
  } catch (error) {
    console.error('Error reading artwork:', error);
    res.status(500).json({ error: 'Failed to fetch artwork' });
  }
});

// Get all artworks — admin only, returns all statuses including NEEDS_REVIEW
app.get('/api/admin/artworks', authenticateToken, async (req, res) => {
  try {
    const artworks = await db.getArtworksAdmin();
    const transformed = artworks.map(artwork => {
      if ('image_data' in artwork) delete artwork.image_data;
      artwork.updatedAt = artwork.updated_at || null;
      delete artwork.updated_at;
      return artwork;
    });
    res.json(transformed);
  } catch (error) {
    console.error('Error reading artworks (admin):', error);
    res.status(500).json({ error: 'Failed to fetch artworks' });
  }
});

// Create new artwork (admin only)
app.post('/api/artworks', authenticateToken, upload.single('image'), async (req, res) => {
  try {
    // Debug: log incoming request body
    console.log('POST /api/artworks request body:', req.body);
    // Validate required fields
    if (!validateString(req.body.title, 2, 255)) {
      console.error('Validation failed: title');
      return res.status(400).json({ error: 'Title must be between 2 and 255 characters' });
    }
    if (!validateString(req.body.category, 2, 50)) {
      console.error('Validation failed: category');
      return res.status(400).json({ error: 'Category must be between 2 and 50 characters' });
    }
    if (!validateString(req.body.description, 10, 5000)) {
      console.error('Validation failed: description');
      return res.status(400).json({ error: 'Description must be between 10 and 5000 characters' });
    }
    if (req.body.price && !validatePrice(req.body.price)) {
      console.error('Validation failed: price', req.body.price);
      return res.status(400).json({ error: 'Invalid price format' });
    }
    if (req.body.size && !validateString(req.body.size, 0, 100)) {
      console.error('Validation failed: size');
      return res.status(400).json({ error: 'Dimensions must be less than 100 characters' });
    }
    if (req.body.materials && !validateString(req.body.materials, 0, 255)) {
      console.error('Validation failed: materials');
      return res.status(400).json({ error: 'Materials must be less than 255 characters' });
    }

    const artworkId = `art-${Date.now()}`;
    
    // Get current pricing settings for USD calculation
    const pricingSettings = await db.getPricingSettings();
    const fxRate = parseFloat(pricingSettings.fx_rate || 83);
    const multiplier = parseFloat(pricingSettings.usd_multiplier || 1.75);
    
    // Parse sizes array from request (INV-SIZE-01: malformed input is rejected, never treated as "no sizes")
    const parsedSizes = parseSizesPayload(req.body.sizes);
    if (!parsedSizes.ok) {
      return res.status(400).json({ error: parsedSizes.error, code: parsedSizes.code });
    }
    const sizes = parsedSizes.provided ? parsedSizes.sizes : [];

    // Calculate INR and USD prices (null when price not provided = "Price on request")
    const priceInr = req.body.price ? parseFloat(req.body.price) : null;
    const priceUsd = priceInr !== null ? calculateUsdPrice(priceInr, fxRate, multiplier) : null;

    // Validate status (if provided)
    const initialStatus = req.body.status && ALLOWED_ARTWORK_STATUSES.has(req.body.status)
      ? req.body.status
      : 'IN_STOCK';

    // New artworks are hidden unless the admin explicitly asks otherwise (omitted = hidden).
    const createFlag = parsePublicationFlag(req.body.show_on_website);
    if (!createFlag.ok) {
      return res.status(400).json({ error: createFlag.error, code: 'INVALID_SHOW_ON_WEBSITE' });
    }
    const initialShowOnWebsite = resolveShowOnWebsite(createFlag, false);
    const autoSku = await maybeGenerateSku(pool, {
      category: req.body.category.trim(),
      status: initialStatus,
      show_on_website: initialShowOnWebsite,
      existingSku: null,
    }).catch(() => null); // unapproved category → no SKU; admin can address later

    const newArtwork = {
      id: artworkId,
      title: req.body.title.trim(),
      category: req.body.category.trim(),
      description: req.body.description.trim(),
      price: priceInr,
      price_inr: priceInr,
      price_usd: priceUsd,
      fx_rate_used: priceInr !== null ? fxRate : null,
      multiplier_used: priceInr !== null ? multiplier : null,
      dimensions: req.body.size?.trim() || '',
      materials: req.body.materials?.trim() || '',
      image: req.file ? `${BASE_URL}/api/images/artworks/${artworkId}` : '',
      featured: req.body.featured === 'true',
      status: initialStatus,
      show_on_website: initialShowOnWebsite,
      sku: autoSku,
      sizes
    };
    const artwork = await db.createArtwork(newArtwork);
    // Store image in database if uploaded
    if (req.file) {
      const imageBuffer = fs.readFileSync(req.file.path);
      const compressedBuffer = await compressImage(imageBuffer);
      await db.storeArtworkImage(artworkId, compressedBuffer, 'image/jpeg');
      // Delete temporary file
      fs.unlinkSync(req.file.path);
    }
    res.status(201).json(artwork);
  } catch (error) {
    if (error.isArtworkSizeError) {
      return res.status(error.httpStatus).json({ error: error.message, code: error.code });
    }
    console.error('Error creating artwork:', error);
    console.error('Request body at error:', req.body);
    res.status(500).json({ error: 'Failed to create artwork' });
  }
});

// Update artwork (admin only)
app.put('/api/artworks/:id', authenticateToken, upload.single('image'), async (req, res) => {
  try {
    const existingArtwork = await db.getArtworkById(req.params.id);
    
    if (!existingArtwork) {
      return res.status(404).json({ error: 'Artwork not found' });
    }

    // Validate updated fields
    if (req.body.title && !validateString(req.body.title, 2, 255)) {
      return res.status(400).json({ error: 'Title must be between 2 and 255 characters' });
    }
    if (req.body.category && !validateString(req.body.category, 2, 50)) {
      return res.status(400).json({ error: 'Category must be between 2 and 50 characters' });
    }
    if (req.body.description && !validateString(req.body.description, 10, 5000)) {
      return res.status(400).json({ error: 'Description must be between 10 and 5000 characters' });
    }
    if (req.body.price && !validatePrice(req.body.price)) {
      return res.status(400).json({ error: 'Invalid price format' });
    }
    if (req.body.size && !validateString(req.body.size, 0, 100)) {
      return res.status(400).json({ error: 'Dimensions must be less than 100 characters' });
    }
    if (req.body.materials && !validateString(req.body.materials, 0, 255)) {
      return res.status(400).json({ error: 'Materials must be less than 255 characters' });
    }

    // Get current pricing settings for USD calculation
    const pricingSettings = await db.getPricingSettings();
    const fxRate = parseFloat(pricingSettings.fx_rate || 83);
    const multiplier = parseFloat(pricingSettings.usd_multiplier || 1.75);

    // Parse sizes array from request (INV-SIZE-01).
    //   - sizes omitted  => leave the artwork's existing sizes completely alone (NOT "delete all sizes")
    //   - malformed JSON => 400 (never silently an empty list)
    // Size rows keep their ids (inventory, shipments and orders reference them); see
    // dbQueries.reconcileArtworkSizes. A change that would remove a referenced size is rejected (409)
    // here, before an uploaded image is stored or anything else is written.
    const parsedSizes = parseSizesPayload(req.body.sizes);
    if (!parsedSizes.ok) {
      return res.status(400).json({ error: parsedSizes.error, code: parsedSizes.code });
    }
    const sizes = parsedSizes.provided ? parsedSizes.sizes : undefined;
    if (sizes !== undefined) {
      await db.validateArtworkSizesChange(req.params.id, sizes);
    }

    // Calculate INR and USD prices if price is being updated
    let priceInr = existingArtwork.price_inr ?? existingArtwork.price ?? null;
    let priceUsd = existingArtwork.price_usd ?? null;
    let fxRateUsed = existingArtwork.fx_rate_used ?? null;
    let multiplierUsed = existingArtwork.multiplier_used ?? null;

    if (req.body.price !== undefined) {
      if (req.body.price === '' || req.body.price === null) {
        // Explicit clear → "Price on request"
        priceInr = null; priceUsd = null; fxRateUsed = null; multiplierUsed = null;
      } else {
        const incomingInr = parseFloat(req.body.price);
        // Gate 3A (W4.9): the admin form re-sends `price` on every save. If the INR price is numerically
        // unchanged and a USD price already exists, the stored USD / FX / multiplier snapshot is kept
        // exactly as it is — a save must never silently reprice USD at today's pricing settings.
        // USD is recomputed only when the INR price really changes (or USD was never stored).
        // Bulk recalculation and "Adjust USD" remain the deliberate ways to reprice.
        if (isInrPriceUnchanged(existingArtwork, incomingInr)) {
          priceInr = incomingInr;
        } else {
          priceInr = incomingInr;
          priceUsd = calculateUsdPrice(priceInr, fxRate, multiplier);
          fxRateUsed = fxRate;
          multiplierUsed = multiplier;
        }
      }
    }
    
    // Validate status (if provided)
    if (req.body.status && !ALLOWED_ARTWORK_STATUSES.has(req.body.status)) {
      return res.status(400).json({
        error: `Invalid status. Allowed values: ${[...ALLOWED_ARTWORK_STATUSES].join(', ')}`,
      });
    }

    // Resolve final status and visibility once — used by both the inventory check and SKU logic.
    const finalStatus = req.body.status || existingArtwork.status;
    // CP2.6: an omitted publication flag keeps the artwork's current state (never read as false);
    // 'true'/'false'/booleans are honoured; anything else is rejected rather than guessed.
    const showFlag = parsePublicationFlag(req.body.show_on_website);
    if (!showFlag.ok) {
      return res.status(400).json({ error: showFlag.error, code: 'INVALID_SHOW_ON_WEBSITE' });
    }
    const finalShowOnWebsite = resolveShowOnWebsite(showFlag, existingArtwork.show_on_website);

    // Inventory readiness warning (ARCH-INV-07): fires only when transitioning from
    // non-publicly-orderable to IN_STOCK + show_on_website=true. Not triggered for
    // MADE_TO_ORDER (no physical inventory required). Skipped when override is explicit.
    const currentlyOrderable = (existingArtwork.status === 'IN_STOCK' || existingArtwork.status === 'MADE_TO_ORDER') && existingArtwork.show_on_website === true;
    const requestedInStockPublic = finalStatus === 'IN_STOCK' && finalShowOnWebsite === true;
    if (!currentlyOrderable && requestedInStockPublic && !isInvOverride(req.body.override_no_inventory)) {
      const piSummary = await db.getPhysicalInventorySummaryForArtwork(req.params.id);
      const warningPayload = buildInvWarningPayload(piSummary);
      if (warningPayload) return res.status(409).json(warningPayload);
    }

    // Resolve SKU: preserve existing (immutable once set), validate if admin explicitly provides one,
    // or auto-generate when the artwork is saved into a public/orderable state with no SKU yet.
    let finalSku = existingArtwork.sku ?? null; // default: preserve
    if (req.body.sku !== undefined) {
      const rawSku = req.body.sku?.trim() || null;
      if (rawSku) {
        if (!isValidInventorySku(rawSku)) {
          return res.status(400).json({
            error: 'Invalid SKU format. Expected CKS-YYYY-CODE-00001 with a valid ArtCode (DM, LA, MM, WA, TA, MA, TD). SKU does not include a size code.',
          });
        }
        const skuOwner = await db.getArtworkBySku(rawSku);
        if (skuOwner && skuOwner.id !== req.params.id) {
          return res.status(409).json({ error: 'SKU already exists on another artwork.' });
        }
      }
      finalSku = rawSku; // null = explicitly clear; non-null = validated value
    }
    // Auto-generate SKU if the save results in a public/orderable state and no SKU exists yet.
    if (!finalSku) {
      const finalCategory = req.body.category?.trim() || existingArtwork.category;
      finalSku = await maybeGenerateSku(pool, {
        category:        finalCategory,
        status:          finalStatus,
        show_on_website: finalShowOnWebsite,
        existingSku:     null,
      }).catch(() => null);
    }

    // Validate quantity (if provided).
    // Blank/missing = preserve existing. Explicit value = validate and use.
    let finalQuantity = existingArtwork.quantity ?? null;
    if (req.body.quantity !== undefined && req.body.quantity !== '') {
      const qResult = validateQuantity(req.body.quantity);
      if (qResult && typeof qResult === 'object' && qResult.error) {
        return res.status(400).json({ error: qResult.error });
      }
      finalQuantity = qResult;
    }

    const updatedArtwork = {
      title:          req.body.title?.trim()       || existingArtwork.title,
      category:       req.body.category?.trim()    || existingArtwork.category,
      description:    req.body.description?.trim() || existingArtwork.description,
      price:          priceInr,
      price_inr:      priceInr,
      price_usd:      priceUsd,
      fx_rate_used:   fxRateUsed,
      multiplier_used: multiplierUsed,
      dimensions:     req.body.size?.trim()        || existingArtwork.dimensions,
      materials:      req.body.materials?.trim()   || existingArtwork.materials,
      featured:       req.body.featured !== undefined ? req.body.featured === 'true' : existingArtwork.featured,
      image:          existingArtwork.image,
      sizes,
      // New fields: server resolves final value (merge with existing), no DB-level COALESCE ambiguity
      status:         req.body.status || existingArtwork.status || null,
      quantity:       finalQuantity,
      sku:            finalSku,
      image_filename: req.body.image_filename !== undefined
                        ? (req.body.image_filename?.trim() || null)
                        : (existingArtwork.image_filename ?? null),
      notes:          req.body.notes !== undefined
                        ? (req.body.notes?.trim() || null)
                        : (existingArtwork.notes ?? null),
      show_on_website: finalShowOnWebsite,
    };

    // Update image if new one is uploaded
    if (req.file) {
      updatedArtwork.image = `${BASE_URL}/api/images/artworks/${req.params.id}`;
      
      // Store new image in database with compression
      const imageBuffer = fs.readFileSync(req.file.path);
      const compressedBuffer = await compressImage(imageBuffer);
      await db.storeArtworkImage(req.params.id, compressedBuffer, 'image/jpeg');
      
      // Delete temporary file
      fs.unlinkSync(req.file.path);
    }

    const artwork = await db.updateArtwork(req.params.id, updatedArtwork);
    // Convert updated_at to updatedAt for frontend cache-busting
    if (artwork && artwork.updated_at) {
      artwork.updatedAt = artwork.updated_at;
      delete artwork.updated_at;
    }
    res.json(artwork);
  } catch (error) {
    if (error.isArtworkSizeError) {
      return res.status(error.httpStatus).json({ error: error.message, code: error.code, details: error.details });
    }
    console.error('Error updating artwork:', error);
    res.status(500).json({ error: 'Failed to update artwork' });
  }
});

// Delete artwork (admin only)
app.delete('/api/artworks/:id', authenticateToken, async (req, res) => {
  try {
    const artwork = await db.getArtworkById(req.params.id);
    
    if (!artwork) {
      return res.status(404).json({ error: 'Artwork not found' });
    }

    // Refused (409) when the artwork is part of any record; nothing, the image included, is touched then.
    await db.deleteArtwork(req.params.id);

    // Delete associated image file
    if (artwork.image) {
      const imageUrl = artwork.image;
      const filename = imageUrl.includes('/uploads/') 
        ? imageUrl.split('/uploads/')[1] 
        : imageUrl.replace('/uploads/', '');
      
      // Prevent path traversal attacks
      const sanitizedFilename = path.basename(filename);
      const imagePath = path.join(__dirname, 'uploads', sanitizedFilename);
      
      // Ensure the resolved path is within uploads directory
      const uploadsPath = path.join(__dirname, 'uploads');
      if (imagePath.startsWith(uploadsPath) && fs.existsSync(imagePath)) {
        fs.unlinkSync(imagePath);
      }
    }

    res.json({ message: 'Artwork deleted successfully' });
  } catch (error) {
    if (error.code === 'ARTWORK_HAS_HISTORY') {
      return res.status(409).json({ error: error.message, code: error.code, history: error.history });
    }
    console.error('Error deleting artwork:', error);
    res.status(500).json({ error: 'Failed to delete artwork' });
  }
});

// PATCH /api/admin/artworks/:id/status — update artwork status only (admin only)
app.patch('/api/admin/artworks/:id/status', authenticateToken, async (req, res) => {
  const { status } = req.body;
  if (!status || !ALLOWED_ARTWORK_STATUSES.has(status)) {
    return res.status(400).json({
      error: `Invalid or missing status. Allowed values: ${[...ALLOWED_ARTWORK_STATUSES].join(', ')}`,
    });
  }
  try {
    // Fetch existing artwork for the inventory readiness transition check (ARCH-INV-07).
    const existingArtwork = await db.getArtworkById(req.params.id);
    if (!existingArtwork) return res.status(404).json({ error: 'Artwork not found' });

    // Inventory readiness warning (ARCH-INV-07): fires only when transitioning from
    // non-publicly-orderable to IN_STOCK + show_on_website=true. PATCH does not change
    // show_on_website, so the existing value is used on both sides of the check.
    const currentlyOrderable = (existingArtwork.status === 'IN_STOCK' || existingArtwork.status === 'MADE_TO_ORDER') && existingArtwork.show_on_website === true;
    const requestedInStockPublic = status === 'IN_STOCK' && existingArtwork.show_on_website === true;
    if (!currentlyOrderable && requestedInStockPublic && !isInvOverride(req.body.override_no_inventory)) {
      const piSummary = await db.getPhysicalInventorySummaryForArtwork(req.params.id);
      const warningPayload = buildInvWarningPayload(piSummary);
      if (warningPayload) return res.status(409).json(warningPayload);
    }

    const artwork = await db.updateArtworkStatus(req.params.id, status);
    if (!artwork) return res.status(404).json({ error: 'Artwork not found' });

    // Auto-generate SKU if this status change makes the artwork public/orderable and it has no SKU yet.
    if (!artwork.sku) {
      const generatedSku = await maybeGenerateSku(pool, {
        category:        artwork.category,
        status:          artwork.status,
        show_on_website: artwork.show_on_website,
        existingSku:     null,
      }).catch(() => null);
      if (generatedSku) {
        const withSku = await db.updateArtworkSku(artwork.id, generatedSku);
        if (withSku) return res.json(withSku);
      }
    }

    res.json(artwork);
  } catch (err) {
    console.error('Error updating artwork status:', err);
    res.status(500).json({ error: 'Failed to update artwork status' });
  }
});

// ─── Category Routes ────────────────────────────────────────────────────────

// GET /api/categories — public
// ?publicOnly=true returns only categories with at least one public artwork
// (status IN_STOCK/MADE_TO_ORDER, show_on_website=true). Admin callers omit the param.
app.get('/api/categories', async (req, res) => {
  try {
    const categories = req.query.publicOnly === 'true'
      ? await db.getPublicCategories()
      : await db.getCategories();
    res.json(await forReader(req, categories));
  } catch (error) {
    console.error('Error fetching categories:', error);
    res.status(500).json({ error: 'Failed to fetch categories' });
  }
});

// GET /api/categories/:id — public
app.get('/api/categories/:id', async (req, res) => {
  try {
    const category = await db.getCategoryById(req.params.id);
    if (!category) return res.status(404).json({ error: 'Category not found' });
    res.json(await forReader(req, category));
  } catch (error) {
    console.error('Error fetching category:', error);
    res.status(500).json({ error: 'Failed to fetch category' });
  }
});

// POST /api/categories — admin only
app.post('/api/categories', authenticateToken, async (req, res) => {
  try {
    const { id, name, description, display_order, image } = req.body;
    if (!id || !name) return res.status(400).json({ error: 'id and name are required' });
    // Validate slug format
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      return res.status(400).json({ error: 'id must be a lowercase slug (e.g. "my-category")' });
    }
    const category = await db.createCategory({ id, name, description, display_order, image });
    res.status(201).json(category);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A category with that id already exists' });
    }
    console.error('Error creating category:', error);
    res.status(500).json({ error: 'Failed to create category' });
  }
});

// PUT /api/categories/:id — admin only
app.put('/api/categories/:id', authenticateToken, async (req, res) => {
  try {
    const { name, description, display_order, image } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const category = await db.updateCategory(req.params.id, { name, description, display_order, image });
    if (!category) return res.status(404).json({ error: 'Category not found' });
    res.json(category);
  } catch (error) {
    console.error('Error updating category:', error);
    res.status(500).json({ error: 'Failed to update category' });
  }
});

// DELETE /api/categories/:id — admin only
app.delete('/api/categories/:id', authenticateToken, async (req, res) => {
  try {
    await db.deleteCategory(req.params.id);
    res.json({ message: 'Category deleted successfully' });
  } catch (error) {
    if (error.code === 'CATEGORY_IN_USE') {
      return res.status(409).json({ error: error.message });
    }
    console.error('Error deleting category:', error);
    res.status(500).json({ error: 'Failed to delete category' });
  }
});

// Contact Page Routes

// Get contact info (public)
app.get('/api/contact', async (req, res) => {
  try {
    const contact = await db.getContact();
    if (!contact) {
      return res.status(404).json({ error: 'Contact information not found' });
    }
    res.json(await forReader(req, contact));
  } catch (error) {
    console.error('Error reading contact info:', error);
    res.status(500).json({ error: 'Failed to fetch contact information' });
  }
});

// Get site settings (for footer and general site info - public)
app.get('/settings', async (req, res) => {
  try {
    const settings = await db.getSettings();
    if (!settings) {
      return res.status(404).json({ error: 'Settings not found' });
    }
    res.json(await forReader(req, settings));
  } catch (error) {
    console.error('Error fetching settings:', error);
    res.status(500).json({ error: 'Failed to fetch settings' });
  }
});

// Update contact info (admin only)
app.put('/api/contact', authenticateToken, async (req, res) => {
  try {
    const contactData = req.body;
    await db.updateContact(contactData);
    res.json({ message: 'Contact information updated successfully', data: contactData });
  } catch (error) {
    console.error('Error updating contact info:', error);
    res.status(500).json({ error: 'Failed to update contact information' });
  }
});


// Profanity filter
const Filter = require('bad-words').default || require('bad-words').Filter || require('bad-words');
const profanityFilter = new Filter();

// Send contact form message with spam prevention and profanity filter
app.post('/api/contact/send-message', refuseUnprovenRelay, contactLimiter, async (req, res) => {
  try {
    const { name, email, subject, message, honeypot, timestamp } = req.body;

    // Spam prevention checks
    if (honeypot) {
      return res.status(400).json({ error: 'Spam detected' });
    }

    const submissionTime = Date.now();
    if (timestamp && (submissionTime - timestamp < 3000)) {
      return res.status(400).json({ error: 'Form submitted too quickly' });
    }

    // Enhanced validation
    if (!validateString(name, 2, 100)) {
      return res.status(400).json({ error: 'Name must be between 2 and 100 characters' });
    }
    if (!validateEmail(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }
    if (!validateString(subject, 3, 200)) {
      return res.status(400).json({ error: 'Subject must be between 3 and 200 characters' });
    }
    if (!validateString(message, 20, 5000)) {
      return res.status(400).json({ error: 'Message must be between 20 and 5000 characters' });
    }

    // Profanity check
    if (profanityFilter.isProfane(name) || profanityFilter.isProfane(subject) || profanityFilter.isProfane(message)) {
      return res.status(400).json({ error: 'Inappropriate language is not allowed.' });
    }

    // Test/staging safeguard: with CONTACT_FORM_DRY_RUN=true the fully validated message is acknowledged but NOT
    // emailed, so the form can be exercised end to end without sending real mail. It is ignored when
    // NODE_ENV=production, so it can never silently swallow real customer inquiries.
    if (process.env.CONTACT_FORM_DRY_RUN === 'true' && process.env.NODE_ENV !== 'production') {
      console.warn('CONTACT_FORM_DRY_RUN is on: the validated contact message was NOT emailed.');
      return res.json({ message: 'Message sent successfully!' });
    }

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <h2 style="color: #8b5a3c;">New Contact Form Submission</h2>
          <div style="background-color: #f5f5f5; padding: 20px; border-radius: 5px; margin: 20px 0;">
            <p><strong>Name:</strong> ${sanitizeHTML(name.trim())}</p>
            <p><strong>Email:</strong> ${sanitizeHTML(email)}</p>
            <p><strong>Subject:</strong> ${sanitizeHTML(subject.trim())}</p>
          </div>
          <div style="background-color: #fff; padding: 20px; border: 1px solid #ddd; border-radius: 5px;">
            <p><strong>Message:</strong></p>
            <p style="white-space: pre-wrap;">${sanitizeHTML(message.trim())}</p>
          </div>
          <div style="margin-top: 20px; padding: 10px; background-color: #f9f9f9; border-radius: 5px; font-size: 12px; color: #666;">
            <p><strong>Submission Details:</strong></p>
            <p>Received (US Eastern time): ${easternTime()}</p>
            <p>Country of the sender's connection: ${sanitizeHTML(countryName(accessOf(req).country))} (not proof of where the sender is)</p>
          </div>
        </div>
      `;

    const { status, body } = await deliverContactMessage({
      env: process.env,
      isValidEmail: validateEmail,
      send: (mail) => getResend().emails.send(mail),
      message: {
        from: 'Chitrakala Arts <info@chitrakala-arts.com>',
        replyTo: email,
        subject: `New Contact Form: ${subject.trim()}`,
        html,
      },
    });
    res.status(status).json(body);
  } catch (error) {
    console.error('Error sending message:', describeError(error));
    res.status(500).json({ error: 'Failed to send message. Please try again later.' });
  }
});

// Site Settings Routes

// Get site settings (public)
app.get('/api/settings', async (req, res) => {
  try {
    const settings = await db.getSettings();
    if (!settings) {
      return res.status(404).json({ error: 'Site settings not found' });
    }
    res.json(await forReader(req, settings));
  } catch (error) {
    console.error('Error reading settings:', error);
    res.status(500).json({ error: 'Failed to fetch site settings' });
  }
});

// Update site settings (admin only)
app.put('/api/settings', authenticateToken, upload.single('developerLogo'), async (req, res) => {
  try {
    const settingsData = JSON.parse(req.body.settings || '{}');
    
    // If a new developer logo was uploaded, store in database
    if (req.file) {
      settingsData.developer.logo = `${BASE_URL}/api/images/logo`;
      
      // Store logo in database with compression
      const imageBuffer = fs.readFileSync(req.file.path);
      const compressedBuffer = await compressImage(imageBuffer);
      await db.storeLogoImage(compressedBuffer, 'image/jpeg');
      
      // Delete temporary file
      fs.unlinkSync(req.file.path);
    }
    
    await db.updateSettings(settingsData);
    res.json({ message: 'Site settings updated successfully', data: settingsData });
  } catch (error) {
    console.error('Error updating settings:', error);
    res.status(500).json({ error: 'Failed to update site settings' });
  }
});

// Pricing Settings Routes (Admin only)

// Get pricing settings (admin only)
app.get('/api/pricing-settings', authenticateToken, async (req, res) => {
  try {
    const settings = await db.getPricingSettings();
    res.json(settings);
  } catch (error) {
    console.error('Error fetching pricing settings:', error);
    res.status(500).json({ error: 'Failed to fetch pricing settings' });
  }
});

// Update pricing settings (admin only)
app.put('/api/pricing-settings', authenticateToken, async (req, res) => {
  try {
    const { fx_rate, usd_multiplier } = req.body;
    
    // Validate input
    if (!fx_rate || !usd_multiplier) {
      return res.status(400).json({ error: 'FX rate and USD multiplier are required' });
    }
    
    const fxRateNum = parseFloat(fx_rate);
    const multiplierNum = parseFloat(usd_multiplier);
    
    if (isNaN(fxRateNum) || fxRateNum <= 0) {
      return res.status(400).json({ error: 'Invalid FX rate' });
    }
    
    if (isNaN(multiplierNum) || multiplierNum <= 0) {
      return res.status(400).json({ error: 'Invalid USD multiplier' });
    }
    
    await db.updatePricingSettings({
      fx_rate: fxRateNum.toString(),
      usd_multiplier: multiplierNum.toString()
    });
    
    res.json({ 
      message: 'Pricing settings updated successfully',
      fx_rate: fxRateNum,
      usd_multiplier: multiplierNum
    });
  } catch (error) {
    console.error('Error updating pricing settings:', error);
    res.status(500).json({ error: 'Failed to update pricing settings' });
  }
});

// Fetch latest FX rate from external API (admin only)
app.post('/api/pricing-settings/fetch-fx-rate', authenticateToken, async (req, res) => {
  try {
    // Using exchangerate-api.com (free tier available)
    const response = await fetch('https://api.exchangerate-api.com/v4/latest/USD');
    if (!response.ok) {
      throw new Error('Failed to fetch exchange rate');
    }
    
    const data = await response.json();
    const usdToInrRate = data.rates.INR;
    
    if (!usdToInrRate) {
      throw new Error('INR rate not found in response');
    }
    
    // Return the rate (we store INR to USD, so we need the inverse)
    const inrToUsdRate = 1 / usdToInrRate;
    const fxRate = Math.round(usdToInrRate * 100) / 100; // Round to 2 decimals
    
    res.json({ 
      fx_rate: fxRate,
      source: 'exchangerate-api.com',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error fetching FX rate:', error);
    res.status(500).json({ error: 'Failed to fetch latest FX rate' });
  }
});

// Recalculate USD prices for all artworks (admin only)
app.post('/api/artworks/recalculate-prices', authenticateToken, async (req, res) => {
  try {
    const settings = await db.getPricingSettings();
    const fxRate = parseFloat(settings.fx_rate);
    const multiplier = parseFloat(settings.usd_multiplier);
    
    if (!fxRate || !multiplier) {
      return res.status(400).json({ error: 'Pricing settings not configured' });
    }
    
    // FIX-06: a preview shows exactly what would change (nothing is written). A real run that would move any artwork
    // price by more than the material threshold needs the explicit acknowledgement the admin screen sends after showing
    // the preview. Artworks that still have legacy size prices are never recalculated (see legacySizedArtworkCounts).
    const plan = await db.getUsdRecalculationPlan({ fxRate, multiplier });
    if (req.body && req.body.preview === true) {
      return res.json({ preview: true, fx_rate: fxRate, multiplier, ...plan, changes: plan.changes.slice(0, 100) });
    }
    if (plan.material_count > 0 && !(req.body && req.body.acknowledge_material_change === true)) {
      return res.status(409).json({
        error: `This recalculation would change ${plan.material_count} artwork price(s) by more than ${plan.material_threshold_percent}%. Review the preview and confirm.`,
        code: 'MATERIAL_REPRICE_CONFIRMATION_REQUIRED',
        material_count: plan.material_count, max_increase_percent: plan.max_increase_percent, max_decrease_percent: plan.max_decrease_percent,
        skipped_legacy_sizes: plan.skipped_legacy_sizes,
      });
    }

    // INV-SIZE-01: a targeted, transactional update of ONLY price_usd / fx_rate_used / multiplier_used.
    // It no longer round-trips whole artwork rows through updateArtwork (which rewrote unrelated
    // columns such as image from an enriched query result, and used to rebuild size rows).
    const updatedCount = await db.recalculateUsdPrices({ fxRate, multiplier });

    res.json({ 
      message: `Successfully recalculated prices for ${updatedCount} artworks`,
      count: updatedCount,
      skipped_legacy_sizes: plan.skipped_legacy_sizes,
      skipped: plan.skipped,
      fx_rate: fxRate,
      multiplier: multiplier
    });
  } catch (error) {
    console.error('Error recalculating prices:', error);
    res.status(500).json({ error: 'Failed to recalculate prices' });
  }
});

// About Page Routes

// Get about page content (public)
app.get('/api/about', async (req, res) => {
  try {
    const about = await db.getAbout();
    if (!about) {
      return res.status(404).json({ error: 'About page content not found' });
    }
    res.json(await forReader(req, about));
  } catch (error) {
    console.error('Error reading about page:', error);
    res.status(500).json({ error: 'Failed to fetch about page' });
  }
});

// Update about page content (admin only)
app.put('/api/about', authenticateToken, async (req, res) => {
  try {
    const aboutData = req.body;
    await db.updateAbout(aboutData);
    res.json({ message: 'About page updated successfully', data: aboutData });
  } catch (error) {
    console.error('Error updating about page:', error);
    res.status(500).json({ error: 'Failed to update about page' });
  }
});

// Upload story image (admin only)
app.post('/api/about/upload-image', authenticateToken, upload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No image file provided' });
    }
    
    // Store image in database with compression
    const imageBuffer = fs.readFileSync(req.file.path);
    const compressedBuffer = await compressImage(imageBuffer);
    await db.storeAboutImage(compressedBuffer, 'image/jpeg');
    
    // Delete temporary file
    fs.unlinkSync(req.file.path);
    
    const imageUrl = `${BASE_URL}/api/images/about`;
    res.json({ imageUrl });
  } catch (error) {
    console.error('Error uploading story image:', error);
    res.status(500).json({ error: 'Failed to upload image' });
  }
});

// Global error handler - must be after all routes
app.use((err, req, res, next) => {
  if (err.code === 'ORIGIN_NOT_ALLOWED') {
    console.warn(`Refused a call from another website on ${req.method} ${req.path}`);
    return res.status(403).json({ error: 'Not allowed.' });
  }
  // A request body that could not be read: the parser's error carries the whole body, which may hold a visitor's message
  // and address, or a password. Only the kind of failure is logged, and nothing of the body is sent back.
  if (typeof err.type === 'string' && err.status >= 400 && err.status < 500) {
    console.error(`Request body refused (${err.type}) on ${req.method} ${req.path}`);
    return res.status(err.status).json({ error: err.type === 'entity.too.large' ? 'That is too large to send.' : 'The request could not be read.' });
  }
  console.error('Global error handler:', err);
  
  // Don't leak error details in production
  const isDevelopment = process.env.NODE_ENV !== 'production';
  
  res.status(err.status || 500).json({
    error: isDevelopment ? err.message : 'Internal server error',
    ...(isDevelopment && { stack: err.stack })
  });
});

// No country is detected (D-11): see geoCountry.js.
app.get('/api/user/location', locationRoute());

// --- Inventory Sync ---
const { parseInventoryBuffer, ARTWORK_CATEGORY_MAP } = require('./inventoryParser');
const AdmZip = require('adm-zip');

// Converts an inventory SKU to a clean, lowercase database artwork ID.
function buildInventoryArtworkId(sku) {
  const s = String(sku || '').trim().toLowerCase();
  if (!s) throw new Error('Cannot build artwork id: SKU is empty');
  return s.startsWith('cks-') ? s : `cks-${s}`;
}

const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

// Multer config accepts workbook + optional ZIP or individual image files (all in memory).
const inventoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB — ZIP with images can be large
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (file.fieldname === 'file'     && ['.xlsx', '.xls'].includes(ext)) return cb(null, true);
    if (file.fieldname === 'imageZip' && ext === '.zip')                   return cb(null, true);
    if (file.fieldname === 'images'   && ALLOWED_IMAGE_EXTS.has(ext))      return cb(null, true);
    cb(new Error(`File type "${ext}" not accepted for field "${file.fieldname}"`));
  },
});

/**
 * Build a Map<lowercaseFilename, Buffer> from uploaded image files and/or a ZIP.
 * Returns { imageMap, errors } where errors are blocking issues (duplicate filenames).
 */
function buildImageMap(reqFiles) {
  const imageMap = new Map(); // key: lowercase basename, value: Buffer
  const errors   = [];

  // Direct image uploads (field: images)
  for (const f of reqFiles?.images || []) {
    const name = path.basename(f.originalname).toLowerCase().trim();
    if (!name || !ALLOWED_IMAGE_EXTS.has(path.extname(name))) continue;
    if (imageMap.has(name)) {
      errors.push(`Duplicate uploaded image filename "${name}" — match would be ambiguous. Remove one and re-upload.`);
    } else {
      imageMap.set(name, f.buffer);
    }
  }

  // ZIP upload (field: imageZip)
  for (const zipFile of reqFiles?.imageZip || []) {
    let zip;
    try { zip = new AdmZip(zipFile.buffer); } catch { continue; }
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      const rawName  = entry.entryName;
      // Zip-slip protection: reject entries with path traversal or absolute paths
      if (rawName.includes('..') || rawName.startsWith('/') || rawName.startsWith('\\')) {
        errors.push(`ZIP entry "${rawName}" rejected — unsafe path.`);
        continue;
      }
      const name = path.basename(rawName).toLowerCase().trim();
      if (!name || !ALLOWED_IMAGE_EXTS.has(path.extname(name))) continue;
      if (imageMap.has(name)) {
        errors.push(`Duplicate image filename "${name}" in ZIP — match would be ambiguous. Remove one and re-upload.`);
      } else {
        imageMap.set(name, entry.getData());
      }
    }
  }

  return { imageMap, errors };
}

app.post(
  '/api/admin/inventory-sync/preview',
  authenticateToken,
  inventoryUpload.fields([
    { name: 'file',     maxCount: 1   },
    { name: 'imageZip', maxCount: 1   },
    { name: 'images',   maxCount: 200 },
  ]),
  async (req, res) => {
    try {
      const workbookFile = req.files?.file?.[0];
      if (!workbookFile) {
        return res.status(400).json({ error: 'No workbook uploaded. Field name must be "file".' });
      }

      const { rows, detectedColumns, missingColumns, sheetUsed } =
        parseInventoryBuffer(workbookFile.buffer, workbookFile.originalname);

      // Build image map from optional uploaded images/ZIP (no writes during preview)
      const { imageMap, errors: imageMapErrors } = buildImageMap(req.files);

      const batchWarnings = [];

      // Warn if sheet fallback was used (workbook lacked an 'Inventory_Import' sheet)
      if (sheetUsed && sheetUsed !== 'Inventory_Import') {
        batchWarnings.push(
          `No "Inventory_Import" sheet found — parsed "${sheetUsed}" instead. ` +
          'Rename the import sheet to "Inventory_Import" for reliable multi-sheet workbook support.'
        );
      }

      // For UPDATE rows: verify that Existing Artwork ID values exist in the DB (read-only).
      // No writes occur — this is purely a validation lookup.
      const foundArtworkIds = new Set();
      if (isDatabaseConfigured()) {
        const updateIds = rows
          .filter(r => r.action === 'UPDATE' && r.existingArtworkId && r.errors.length === 0)
          .map(r => r.existingArtworkId);
        if (updateIds.length > 0) {
          try {
            const found = await pool.query(
              'SELECT id FROM artworks WHERE id = ANY($1)',
              [updateIds]
            );
            found.rows.forEach(r => foundArtworkIds.add(r.id));
          } catch (_) {
            batchWarnings.push(
              'Database unavailable — UPDATE artwork ID verification skipped. ' +
              'UPDATE rows are classified as UPDATE_CANDIDATE.'
            );
          }
        }
      } else {
        const hasUpdateRows = rows.some(r => r.action === 'UPDATE' && r.errors.length === 0);
        if (hasUpdateRows) {
          batchWarnings.push(
            'Database not configured — UPDATE artwork ID verification skipped. ' +
            'UPDATE rows are classified as UPDATE_CANDIDATE.'
          );
        }
      }

      // Block preview if duplicate image filenames make matching ambiguous
      if (imageMapErrors.length > 0) {
        return res.status(400).json({ error: imageMapErrors.join('; ') });
      }

      // Classify each row and compute image status.
      // Classification is based on the Action field from the workbook (not SKU matching).
      const referencedImageNames = new Set();
      const classifiedRows = rows.map(row => {
        // Accumulate any DB-level errors alongside parser errors
        const allErrors = [...row.errors];

        if (row.action === 'UPDATE' && row.existingArtworkId && row.errors.length === 0) {
          if (isDatabaseConfigured() && !foundArtworkIds.has(row.existingArtworkId)) {
            allErrors.push(
              `Artwork ID "${row.existingArtworkId}" not found in the database — ` +
              'verify the Existing Artwork ID matches a real artwork record'
            );
          }
        }

        let classification;
        if (allErrors.length > 0) {
          classification = 'ERROR';
        } else if (row.action === 'CREATE') {
          classification = row.warnings.length > 0 ? 'REVIEW' : 'CREATE';
        } else if (row.action === 'UPDATE') {
          if (!isDatabaseConfigured()) {
            classification = 'UPDATE_CANDIDATE';
          } else {
            classification = row.warnings.length > 0 ? 'REVIEW' : 'UPDATE';
          }
        } else {
          classification = 'ERROR';
        }

        // Image match status per row
        let imageStatus = 'not_provided';
        if (row.imageFilename) {
          const key = row.imageFilename.toLowerCase();
          if (imageMap.has(key)) {
            imageStatus = 'matched';
            referencedImageNames.add(key);
          } else {
            imageStatus = 'missing';
          }
        }

        return { ...row, errors: allErrors, classification, imageStatus };
      });

      // Find uploaded images not referenced by any workbook row
      const unreferencedImages = [...imageMap.keys()].filter(k => !referencedImageNames.has(k));
      if (unreferencedImages.length > 0) {
        batchWarnings.push(
          `${unreferencedImages.length} uploaded image(s) not referenced by any workbook row: ${unreferencedImages.join(', ')}`
        );
      }

      const summary = {
        totalRows:         classifiedRows.length,
        createCount:       classifiedRows.filter(r => r.classification === 'CREATE').length,
        updateCount:       classifiedRows.filter(r => r.classification === 'UPDATE').length,
        updateCandidates:  classifiedRows.filter(r => r.classification === 'UPDATE_CANDIDATE').length,
        reviewCount:       classifiedRows.filter(r => r.classification === 'REVIEW').length,
        errorCount:        classifiedRows.filter(r => r.classification === 'ERROR').length,
      };

      const imageSummary = {
        rowsWithImageFilename: classifiedRows.filter(r => r.imageFilename).length,
        matched:               classifiedRows.filter(r => r.imageStatus === 'matched').length,
        missing:               classifiedRows.filter(r => r.imageStatus === 'missing').length,
        notProvided:           classifiedRows.filter(r => r.imageStatus === 'not_provided').length,
        unreferencedUploaded:  unreferencedImages.length,
      };

      return res.json({
        summary,
        imageSummary,
        rows: classifiedRows,
        warnings: batchWarnings,
        detectedColumns,
        missingColumns,
        sheetUsed,
      });
    } catch (err) {
      console.error('Inventory preview error:', err);
      return res.status(500).json({ error: 'Failed to process inventory file' });
    }
  }
);

// --- Inventory Sync: apply/import (local dev only — no production use) ---
app.post(
  '/api/admin/inventory-sync/apply',
  authenticateToken,
  inventoryUpload.fields([
    { name: 'file',     maxCount: 1   },
    { name: 'imageZip', maxCount: 1   },
    { name: 'images',   maxCount: 200 },
  ]),
  async (req, res) => {
    const workbookFile = req.files?.file?.[0];
    if (!workbookFile) {
      return res.status(400).json({ error: 'No workbook uploaded. Field name must be "file".' });
    }

    // A damaged file is refused here. An error thrown in this handler outside a catch would end the server.
    let imageMap;
    let rows;
    try {
      // Build image map from optional image uploads — block on duplicate filenames
      const built = buildImageMap(req.files);
      if (built.errors.length > 0) {
        return res.status(400).json({ error: built.errors.join('; ') });
      }
      imageMap = built.imageMap;

      // 1. Parse workbook — always revalidate server-side (uses ISYNC-16 aligned parser)
      ({ rows } = parseInventoryBuffer(workbookFile.buffer, workbookFile.originalname));
    } catch (err) {
      console.error('Inventory apply — the file could not be read:', err.message);
      return res.status(400).json({ error: 'The workbook or image file could not be read, so nothing was imported. Save the file again and preview it before importing.' });
    }

    // 2. Apply-level category resolution.
    //    Try ARTWORK_CATEGORY_MAP[artWorkCode] first; fall back to row.category slug.
    //    Error if neither resolves — category is NOT NULL in the DB.
    for (const row of rows) {
      if (row.errors.length > 0) continue;
      const resolvedCategory = ARTWORK_CATEGORY_MAP[row.artWorkCode] || row.category || null;
      if (!resolvedCategory) {
        row.errors.push(
          `Cannot determine category — ArtCode "${row.artWorkCode || '(blank)'}" is not recognised ` +
          `and no Category slug was provided. Known ArtCodes: ${Object.keys(ARTWORK_CATEGORY_MAP).join(', ')}.`
        );
      }
      row._resolvedCategory = resolvedCategory;
    }

    // 3. Block entire batch if any row has errors
    const errorRows = rows.filter(r => r.errors.length > 0);
    if (errorRows.length > 0) {
      return res.status(422).json({
        error: 'Batch blocked — fix all errors before applying.',
        summary: {
          totalRows:    rows.length,
          createdCount: 0,
          updatedCount: 0,
          skippedCount: 0,
          errorCount:   errorRows.length,
        },
        errorRows: errorRows.map(r => ({ rowNumber: r.rowNumber, errors: r.errors })),
      });
    }

    // 4. Split rows: REVIEW rows are skipped — not written.
    //    A row is REVIEW only when the parser flagged isReview (CREATE with prefilled SKU or Existing Artwork ID).
    //    Rows with only informational warnings (unknown category slug, etc.) are still applied.
    const reviewRows = rows.filter(r => r.isReview);
    const applyRows  = rows.filter(r => !r.isReview);

    // 5. Fetch pricing settings once for this batch
    let fxRate, multiplier;
    try {
      const settings = await db.getPricingSettings();
      fxRate     = parseFloat(settings.fx_rate       || 83);
      multiplier = parseFloat(settings.usd_multiplier || 1.75);
    } catch (err) {
      return res.status(500).json({ error: 'Cannot read pricing settings — DB may be unavailable.' });
    }

    // 6. Classify by Action and prepare payloads.
    //    CREATE: generate a batch-safe non-SKU artwork ID (art-{timestamp}-{index}).
    //    UPDATE: use existingArtworkId as the DB lookup key.
    //    Status always NEEDS_REVIEW; show_on_website always false (Option A — conservative import).
    //    SKU is never generated here — app generates it on first admin save when public/orderable.
    const toCreate = [];
    const toUpdate = [];
    for (let i = 0; i < applyRows.length; i++) {
      const row      = applyRows[i];
      const category = row._resolvedCategory;
      const priceUsd = calculateUsdPrice(row.priceInr, fxRate, multiplier);

      const basePayload = {
        title:          row.itemDescription,
        category,
        priceInr:       row.priceInr,
        priceUsd,
        fxRateUsed:     fxRate,
        multiplierUsed: multiplier,
        description:    row.notes         || null,
        dimensions:     row.dimensions    || null,
        materials:      row.materials     || null,
        imageFilename:  row.imageFilename || null,
        notes:          row.notes         || null,
        quantity:       row.quantity,
      };

      if (row.action === 'CREATE') {
        const artworkId = `art-${Date.now()}-${i}`;
        toCreate.push({
          rowNumber: row.rowNumber,
          artworkId,
          payload:   { id: artworkId, sku: null, ...basePayload },
        });
      } else if (row.action === 'UPDATE' && row.existingArtworkId) {
        toUpdate.push({
          rowNumber:  row.rowNumber,
          artworkId:  row.existingArtworkId,
          payload:    basePayload,
        });
      }
    }

    // 7. Single transaction — all-or-nothing for row data
    let client;
    const created = [];
    const updated = [];
    try {
      client = await pool.connect();
      await client.query('BEGIN');

      for (const { rowNumber, artworkId, payload } of toCreate) {
        const inserted = await db.createArtworkFromInventory(payload, client);
        created.push({ rowNumber, artworkId: inserted.id, sku: inserted.sku, title: inserted.title });
      }

      for (const { rowNumber, artworkId, payload } of toUpdate) {
        const patched = await db.updateArtworkFromInventoryById(artworkId, payload, client);
        updated.push({ rowNumber, artworkId: patched?.id, sku: patched?.sku, title: patched?.title });
      }

      await commit(client);
    } catch (err) {
      // On a lost connection the rollback fails too; the database rolls back by itself, and the server must carry on.
      if (client) await client.query('ROLLBACK').catch(() => {});
      if (err.outcomeUnknown) {
        console.error('Inventory apply — outcome unknown:', err.code || err.message);
        return res.status(503).json({ error: 'The connection to the database was lost while the import was being saved, so it is not known whether it was saved. Check the Review Queue and the artwork list before importing the file again.', code: 'UNCONFIRMED' });
      }
      console.error('Inventory apply error — rolled back:', err);
      return res.status(500).json({ error: 'Import failed — transaction rolled back. No data was changed.' });
    } finally {
      if (client) client.release();
    }

    // 8. Process matched images (outside the row-data transaction — images are best-effort).
    //    Matched by rowNumber so blank-SKU CREATE rows are handled correctly.
    //    Image failures do NOT roll back artwork rows — the row is visible in NEEDS_REVIEW
    //    and the admin can upload the image manually via the Review Queue.
    const allProcessed = [...created, ...updated];
    const imageResults = {
      stored:  0,
      skipped: 0,   // no filename / no matching upload — expected, not an error
      failed:  [],  // tried to store but threw — reported in response
    };
    for (const { artworkId, rowNumber } of allProcessed) {
      const row = rows.find(r => r.rowNumber === rowNumber && r.imageFilename);
      if (!row?.imageFilename) { imageResults.skipped++; continue; }
      const imageKey = row.imageFilename.toLowerCase();
      if (!imageMap.has(imageKey)) { imageResults.skipped++; continue; }
      try {
        const rawBuffer        = imageMap.get(imageKey);
        const compressedBuffer = await compressImage(rawBuffer);
        await db.storeArtworkImage(artworkId, compressedBuffer, 'image/jpeg');
        await pool.query(
          'UPDATE artworks SET image = $1 WHERE id = $2',
          [`${BASE_URL}/api/images/artworks/${artworkId}`, artworkId]
        );
        imageResults.stored++;
      } catch (imgErr) {
        const msg = imgErr.message || 'Unknown error';
        console.error(`Image store failed for ${artworkId} (row ${rowNumber}):`, msg);
        imageResults.failed.push({ artworkId, rowNumber, imageFilename: row.imageFilename, error: msg });
      }
    }

    return res.json({
      summary: {
        totalRows:    rows.length,
        createdCount: created.length,
        updatedCount: updated.length,
        skippedCount: reviewRows.length,
        errorCount:   0,
        imagesStored: imageResults.stored,
        imagesFailed: imageResults.failed.length,
      },
      created,
      updated,
      skipped:      reviewRows.map(r => ({ rowNumber: r.rowNumber, reason: 'REVIEW', warnings: r.warnings })),
      errors:       [],
      imageFailures: imageResults.failed.length > 0 ? imageResults.failed : undefined,
    });
  }
);

// ─── Order Request Routes (ORD-01) ──────────────────────────────────────────
//
// Foundation for customer artwork inquiries/order requests. This is NOT a
// checkout flow: no payment, shipping, tax, or fulfillment logic lives here.
// Creating a request never modifies artwork records (no quantity decrement,
// no automatic status change) — it only reads artwork data to validate the
// request and snapshot it at request time.

// Best-effort business-owner notification for a newly created order request
// (ORD-02, hardened for reliability in ORD-04). Never throws — a failure
// here must not lose the order request, which has already been committed
// to the database by the time this runs.
//
// ARCH-POS-14 (D-5): the only recipient is INQUIRY_EMAIL (see
// contactDelivery.js). If it is missing or unusable, or the mail provider
// isn't configured, this logs a clear warning identifying the request and
// the reason, and sends nothing. One send at most, with a time limit so a
// silent mail service cannot hold the visitor's request open. The customer-facing request
// creation flow is unaffected either way.
async function sendOrderRequestNotificationEmail(orderRequest, inquiryCountry) {
  try {
    if (!process.env.RESEND_API_KEY) {
      console.warn(`Order request #${orderRequest.id}: admin notification not sent — RESEND_API_KEY is not configured.`);
      return;
    }

    const { recipient, problem } = resolveRecipient({ env: process.env, isValidEmail: validateEmail });
    if (problem) {
      console.warn(`Order request #${orderRequest.id}: admin notification not sent (order request was still saved): ${problem}.`);
      return;
    }

    // An inquiry-only request was given no price, and its notice carries no amount either.
    const inquiryFrom = inquiryCountry === 'IN' ? 'India inquiry'
      : inquiryCountry === UNKNOWN_COUNTRY ? 'Inquiry (visitor location not confirmed)' : `Inquiry from ${sanitizeHTML(countryName(inquiryCountry))}`;
    const inquiryHtml = inquiryCountry
      ? `<p><strong style="color:#8a2a1f;">${inquiryFrom}: no price was quoted to the customer. Send pricing.</strong></p>`
      : '';

    const itemsHtml = orderRequest.items.map(item => `
      <li>
        ${item.quantity} × ${sanitizeHTML(item.snapshot_title)}
        ${item.snapshot_size_label ? ` (${sanitizeHTML(item.snapshot_size_label)})` : ''}
        — ${item.snapshot_sku ? sanitizeHTML(item.snapshot_sku) : 'no SKU yet'} —
        ${inquiryCountry ? 'no quote' : item.snapshot_price_inr != null ? `₹${item.snapshot_price_inr}` : 'Price on request'}
        — listing type: ${sanitizeHTML(listingWords(item.snapshot_availability))}
        ${item.quoted_unit_price != null
          ? `<br/><strong>Quoted to customer:</strong> ${sanitizeHTML(item.quoted_currency)} ${sanitizeHTML(item.quoted_unit_price)} × ${item.quantity} = ${sanitizeHTML(item.quoted_line_total)} (${sanitizeHTML(quoteBasisWords(item.quote_basis))}; connection country: ${sanitizeHTML(countryName(item.quote_country_code))})`
          : !inquiryCountry && item.quoted_unit_price === null ? '<br/><strong>No price was quoted to the customer for this item.</strong>' : ''}
        ${item.inquiry_type === 'AVAILABILITY'
          ? '<br/><strong style="color:#8a2a1f;">AVAILABILITY REQUEST — currently unavailable; not a reservation.</strong>'
          : ''}
      </li>`).join('');
    const quoteTotalHtml = orderRequest.quote_total != null
      ? `<p><strong>Quoted total:</strong> ${sanitizeHTML(orderRequest.quote_currency)} ${sanitizeHTML(orderRequest.quote_total)}</p>`
      : '';

    const html = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <h2 style="color: #8b5a3c;">New Artwork Order Request #${orderRequest.id}</h2>
        <div style="background-color: #f5f5f5; padding: 20px; border-radius: 5px; margin: 20px 0;">
          <p><strong>Status:</strong> ${sanitizeHTML(statusLabel(orderRequest.status))}</p>
          <p><strong>Name:</strong> ${sanitizeHTML(orderRequest.customer_name)}</p>
          <p><strong>Email:</strong> ${sanitizeHTML(orderRequest.customer_email)}</p>
          <p><strong>Phone:</strong> ${orderRequest.customer_phone ? sanitizeHTML(orderRequest.customer_phone) : '—'}</p>
          ${orderRequest.customer_message ? `<p><strong>Message:</strong> ${sanitizeHTML(orderRequest.customer_message)}</p>` : ''}
        </div>
        ${inquiryHtml}
        <div style="background-color: #fff; padding: 20px; border: 1px solid #ddd; border-radius: 5px;">
          <p><strong>Requested items:</strong></p>
          <ul>${itemsHtml}</ul>
          ${quoteTotalHtml}
        </div>
        <div style="margin-top: 20px; padding: 10px; background-color: #f9f9f9; border-radius: 5px; font-size: 12px; color: #666;">
          <p>Review and update this request in the admin Order Requests screen.</p>
        </div>
      </div>`;

    const outcome = await sendOnce((mail) => getResend().emails.send(mail), {
      from: 'Chitrakala Arts <info@chitrakala-arts.com>',
      to: [recipient],
      replyTo: orderRequest.customer_email,
      subject: `New Artwork Order Request #${orderRequest.id} from ${orderRequest.customer_name}`,
      html,
    });
    if (outcome.accepted) {
      console.log(`Order request #${orderRequest.id}: admin notification accepted by the email service (id ${outcome.id}).`);
    } else {
      console.warn(`Order request #${orderRequest.id}: admin notification ${outcome.refused ? 'refused' : 'not confirmed'} by the email service (order request was still saved):`, outcome.detail);
    }
  } catch (error) {
    // Logged only — never surfaced to the public submitter, and never blocks the response.
    console.error(`Order request #${orderRequest.id}: admin notification failed (order request was still saved):`, describeError(error));
  }
}

// POST /api/order-requests — public. Customers submit an inquiry for one or
// more artworks/sizes. Every item is validated against the CURRENT public/
// orderable artwork state; nothing here mutates artworks.
// A request that claims to come through the relay but cannot prove it is refused before anything is counted or saved;
// the website then sends it directly, without a location.
const NOTICE_WAIT_MS = 4000; // how long an artwork request's answer waits for its staff notice

app.post('/api/order-requests', refuseUnprovenRelay, orderRequestLimiter, async (req, res) => {
  try {
    // Block new public submissions while the site is in maintenance mode.
    // Checked first, before any validation or database access, using the
    // same admin-controlled source of truth as the rest of the site
    // (getMaintenanceMode() / app_settings.maintenance_mode).
    if (await getMaintenanceMode()) {
      return res.status(503).json({
        error: 'Site is temporarily under maintenance. Please try again later.',
      });
    }

    // A country in the body (sent by an earlier copy of the website) is not read: the access location decides.
    const { name, email, phone, message, items } = req.body;

    if (!validateString(name, 2, 255)) {
      return res.status(400).json({ error: 'Name must be between 2 and 255 characters' });
    }
    if (!validateEmail(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }
    if (phone !== undefined && phone !== null && phone !== '' && !validateString(phone, 1, 50)) {
      return res.status(400).json({ error: 'Phone must be less than 50 characters' });
    }
    if (message !== undefined && message !== null && message !== '' && !validateString(message, 1, 5000)) {
      return res.status(400).json({ error: 'Message must be less than 5000 characters' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required' });
    }
    if (items.length > MAX_ORDER_REQUEST_ITEMS) {
      return res.status(400).json({ error: `A single request cannot include more than ${MAX_ORDER_REQUEST_ITEMS} items` });
    }

    // Validate and snapshot each item against the CURRENT public/orderable
    // artwork state. status IN_STOCK/MADE_TO_ORDER + show_on_website=true
    // (enforced by db.getArtworkById(id, publicOnly=true)) is the only
    // definition of "public/orderable" used anywhere in this endpoint.
    const resolvedItems = [];
    // D1-Q and the 2026-12-27 decision: the quote country is the country of the access location. No quote for India,
    // for a location that is not known, or in the emergency setting: the request is saved and priced by the business.
    const audience = pricingAudience(accessOf(req).country);
    const quoteCountry = audience.mode === 'shown' ? audience.country : null;
    // The country kept on the request even without a quote, so that staff can see that nothing was quoted.
    const statedCountry = audience.country || UNKNOWN_COUNTRY;
    const inquiryCountry = audience.mode === 'inquiry' ? statedCountry : null;
    const availabilityByArtwork = new Map();
    for (let i = 0; i < items.length; i++) {
      const rawItem = items[i] || {};
      const artworkId = rawItem.artwork_id;
      if (!validateString(artworkId, 1, 50)) {
        return res.status(400).json({ error: `Item ${i + 1}: artwork_id is required` });
      }

      const quantity = validateItemQuantity(rawItem.quantity);
      if (quantity === null) {
        return res.status(400).json({ error: `Item ${i + 1}: quantity must be a whole number between 1 and 999` });
      }

      const artwork = await db.getArtworkById(artworkId, true); // publicOnly=true
      if (!artwork) {
        return res.status(400).json({
          error: `Item ${i + 1}: artwork "${artworkId}" is not a valid public/orderable artwork`,
        });
      }

      // INV-SIZE-01: a sized artwork needs a valid selected size of THAT artwork; an unsized artwork
      // takes none. Validated here (before anything is written) against the artwork's current size
      // rows — never trusted from the browser.
      const sizeResult = resolveOrderItemSize(artwork, rawItem.artwork_size_id, i + 1);
      if (!sizeResult.ok) {
        // The message quotes the artwork's title and size labels, so it is filtered like the rest of the public text.
        return res.status(sizeResult.status).json({ error: publicText(sizeResult.error, audience), code: sizeResult.code });
      }
      // artwork.sizes (enriched) already carries price_usd per size.
      const sizeMatch = sizeResult.size;
      const enrichedSize = sizeMatch;

      // D1-Q: the exact quote for this line, computed here from the stored base prices and the customer's
      // pricing country. A client-displayed amount is only COMPARED with the server's (never trusted): if the
      // price the customer saw no longer matches, the request is refused so nothing wrong is ever recorded.
      // An older unsized artwork may hold its rupee price only in `price`, which is what its page shows.
      const basePriceInr = artwork.price_inr ?? artwork.price ?? null;
      const priceInr = sizeMatch ? sizeMatch.price : basePriceInr;
      const priceUsd = sizeMatch ? (enrichedSize?.price_usd ?? null) : artwork.price_usd;
      const unitQuote = computeUnitQuote(quoteCountry, { priceUsd });
      // Both directions count as out of date: an amount that changed or is no longer offered (including to an access
      // location that is shown no price), and a price added where the visitor was shown none (sent as null). A line that
      // does not say what was shown is saved without a quote: nothing is recorded that the visitor may never have seen.
      // No message here carries an amount.
      const shown = rawItem.displayed_unit_price;
      const saidWhatWasShown = quoteCountry && shown !== undefined;
      if (!quoteCountry && shown !== undefined && shown !== null) {
        return res.status(409).json({
          error: `Item ${i + 1}: prices are not shown for your current connection. Please remove the item, add it again from its artwork page, and send your request.`,
          code: 'QUOTE_MISMATCH',
          reason: 'PRICE_NOT_SHOWN',
        });
      }
      if (saidWhatWasShown) {
        const matches = !unitQuote ? shown === null
          : shown !== null && Math.abs(Number(shown) - unitQuote.unit_price) < 0.005 &&
            (!rawItem.displayed_currency || rawItem.displayed_currency === unitQuote.currency);
        if (!matches) {
          return res.status(409).json({
            error: `Item ${i + 1}: the price shown is out of date. Please refresh the artwork page and try again.`,
            code: 'QUOTE_MISMATCH',
          });
        }
      }

      // D6-R: classify the line from the stock that is eligible RIGHT NOW. A currently unavailable artwork or
      // size is recorded as an availability inquiry (not a reservation, no inventory change); everything else
      // is an ordinary request. Server-determined, so an administrator always sees the truth.
      if (!availabilityByArtwork.has(artwork.id)) {
        availabilityByArtwork.set(artwork.id, classifyPublicAvailability(
          artwork, await db.getPublicAvailableUnitCounts([artwork.id])));
      }
      const classification = availabilityByArtwork.get(artwork.id);
      const lineAvailability = sizeMatch
        ? (classification.sizes.find((s) => s.id === sizeMatch.id)?.availability || classification.availability)
        : classification.availability;

      resolvedItems.push({
        quote: saidWhatWasShown && unitQuote ? { ...unitQuote, line_total: lineTotal(unitQuote.unit_price, quantity) } : null,
        inquiry_type: lineAvailability === 'UNAVAILABLE' ? 'AVAILABILITY' : 'ORDER',
        artwork_id: artwork.id,
        artwork_size_id: sizeMatch ? sizeMatch.id : null,
        quantity,
        snapshot_sku: artwork.sku || null,
        snapshot_title: artwork.title,
        snapshot_category: artwork.category || null,
        snapshot_size_label: sizeMatch ? sizeMatch.size_label : (artwork.dimensions || null),
        snapshot_price_inr: priceInr,
        snapshot_price_usd: sizeMatch ? (enrichedSize?.price_usd ?? null) : artwork.price_usd,
        snapshot_image: artwork.image || null,
        snapshot_availability: artwork.status,
      });
    }

    const orderRequest = await db.createOrderRequest({
      customer_name: name.trim(),
      customer_email: email.trim(),
      customer_phone: phone?.trim() || null,
      customer_message: message?.trim() || null,
      items: resolvedItems,
      // D1-Q: request total (null when a line has no price or the currencies differ).
      quote: requestQuote(resolvedItems.map((it) => it.quote)),
      // The country is kept without any amount, so that staff can see that nothing was quoted.
      stated_country: statedCountry,
    });

    // Best-effort only — errors are caught/logged inside this function and
    // never affect the response below. The order request is already saved.
    // The visitor is not kept waiting for a slow e-mail service: after NOTICE_WAIT_MS the answer is sent and the notice
    // carries on by itself. Without this the website's relay gave up first, the visitor was told the request had failed,
    // and sending it again saved it twice.
    let stopWaiting;
    await Promise.race([
      sendOrderRequestNotificationEmail(orderRequest, inquiryCountry),
      new Promise((resolve) => { stopWaiting = setTimeout(resolve, NOTICE_WAIT_MS); }),
    ]);
    clearTimeout(stopWaiting);

    res.status(201).json({
      message: 'Order request submitted successfully',
      orderRequest: publicOrderRequest(orderRequest, audience),
    });
  } catch (error) {
    console.error('Error creating order request:', describeError(error), error.code || '');
    // The same words as the website's relay uses when it gets no answer: the request may have been saved.
    if (error.outcomeUnknown) {
      return res.status(503).json({ error: 'We could not confirm that your request was received. If you do not hear from us, please send it again later.', code: 'UNCONFIRMED' });
    }
    res.status(500).json({ error: 'Failed to submit order request' });
  }
});

// GET /api/admin/order-requests — admin only. Optional ?status= filter.
app.get('/api/admin/order-requests', authenticateToken, async (req, res) => {
  try {
    const { status } = req.query;
    if (status && !ALLOWED_ORDER_REQUEST_STATUSES.has(status)) {
      return res.status(400).json({
        error: `Invalid status filter. Allowed values: ${[...ALLOWED_ORDER_REQUEST_STATUSES].join(', ')}`,
      });
    }
    const orderRequests = await db.getOrderRequestsAdmin(status || null);
    // POS-8: the sale each request is on, so the list shows where it stands.
    const selling = await db.getOrderSaleStates(orderRequests.map((o) => o.id));
    res.json(orderRequests.map((o) => ({ ...o, sale: selling.sales.get(o.id) || null })));
  } catch (error) {
    console.error('Error fetching order requests:', error);
    res.status(500).json({ error: 'Failed to fetch order requests' });
  }
});

// GET /api/admin/order-requests/:id — admin only. Full detail + line items.
app.get('/api/admin/order-requests/:id', authenticateToken, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'Invalid order request id' });
    }
    const orderRequest = await db.getOrderRequestById(id);
    if (!orderRequest) return res.status(404).json({ error: 'Order request not found' });
    const selling = await db.getOrderSaleStates([id]);
    res.json({ ...orderRequest, sale: selling.sales.get(id) || null, sales_required: selling.required.has(id) });
  } catch (error) {
    console.error('Error fetching order request:', error);
    res.status(500).json({ error: 'Failed to fetch order request' });
  }
});

// PATCH /api/admin/order-requests/:id/status — admin only.
// CANCELLED auto-releases all reserved physical inventory (all-or-nothing).
// FULFILLED triggers fulfillOrderRequest: validates items, marks PI SOLD, records movements.
app.patch('/api/admin/order-requests/:id/status', authenticateToken, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'Invalid order request id' });
    }
    const { status } = req.body;
    if (!status || !ALLOWED_ORDER_REQUEST_STATUSES.has(status)) {
      return res.status(400).json({
        error: `Invalid or missing status. Allowed values: ${[...ALLOWED_ORDER_REQUEST_STATUSES].join(', ')}`,
      });
    }
    const username = req.user?.username || null;
    const orderRequest = await db.updateOrderRequestStatus(id, status, username);
    if (!orderRequest) return res.status(404).json({ error: 'Order request not found' });
    res.json(orderRequest);
  } catch (error) {
    if (error.code === 'ORDER_ON_SALE' || error.code === 'SALE_REQUIRED') {
      const off = error.code === 'SALE_REQUIRED' && !recordingOn()
        ? ' Recording sales is switched off on this system, so no sale can be recorded until it is switched on.' : '';
      return res.status(409).json({ error: `${error.message}${off}`, code: error.code, ...(error.saleId ? { sale_id: error.saleId } : {}) });
    }
    // The database guard answering where the owner turned sales recording on while this was being fulfilled.
    if (error.code === '23514' && /POS01: record a sale to fulfil/.test(error.message || '')) {
      return res.status(409).json({ error: 'The Point of Sale was just activated. Record the sale to fulfil this request; nothing was changed.', code: 'SALE_REQUIRED' });
    }
    if (error.code === '23514' && /POS01: order request \d+ is on a sale/.test(error.message || '')) {
      return res.status(409).json({ error: 'This request is on a sale. Open the sale to take payment, complete it or cancel it.', code: 'ORDER_ON_SALE' });
    }
    if (error.code === 'ORDER_ALREADY_TERMINAL' || error.code === 'FULFILLMENT_SIZE_AMBIGUOUS') {
      return res.status(409).json({ error: error.message, ...(error.code === 'FULFILLMENT_SIZE_AMBIGUOUS' ? { code: error.code } : {}) });
    }
    if (['ORDER_NOT_CONFIRMED_FOR_FULFILLMENT', 'IN_STOCK_ITEM_NOT_RESERVED', 'FULFILLMENT_ITEM_TYPE_UNRESOLVED'].includes(error.code)) {
      return res.status(400).json({ error: error.message });
    }
    if (error.code === 'RESERVATION_INTEGRITY_ERROR' || error.code === 'FULFILLMENT_INTEGRITY_ERROR') {
      return res.status(500).json({ error: error.message });
    }
    console.error('Error updating order request status:', error);
    res.status(500).json({ error: 'Failed to update order request status' });
  }
});

// ─── ARCH-INV-08: Physical inventory reservation for order request items ────────

// POST /api/admin/order-requests/:id/reserve — reserve a specific physical
// inventory unit for a single order request item. Body: { item_id, physical_inventory_id }.
app.post('/api/admin/order-requests/:id/reserve', authenticateToken, async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return res.status(400).json({ error: 'Invalid order request id' });
    }
    const itemId = Number(req.body.item_id);
    const piId = Number(req.body.physical_inventory_id);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      return res.status(400).json({ error: 'item_id must be a positive integer' });
    }
    if (!Number.isInteger(piId) || piId <= 0) {
      return res.status(400).json({ error: 'physical_inventory_id must be a positive integer' });
    }
    const username = req.user?.username || null;
    await db.reservePhysicalInventoryForOrderItem(orderId, itemId, piId, username);
    res.json({ success: true });
  } catch (error) {
    if (error.code === 'ORDER_ON_SALE') return res.status(409).json({ error: error.message, code: error.code, sale_id: error.saleId });
    if (error.code === 'ORDER_NOT_FOUND' || error.code === 'ITEM_NOT_FOUND' || error.code === 'PI_NOT_FOUND') {
      return res.status(404).json({ error: error.message });
    }
    if (['ORDER_NOT_CONFIRMED', 'ITEM_ALREADY_RESERVED', 'ARTWORK_MISMATCH', 'SIZE_MISMATCH'].includes(error.code)) {
      return res.status(400).json({ error: error.message });
    }
    if (error.code === 'PI_NOT_AVAILABLE' || error.code === 'SIZE_AMBIGUOUS') {
      return res.status(409).json({ error: error.message, code: error.code });
    }
    // Database backstop (ARCH-INV-08): the unit is already linked to another order item. The transaction
    // has already been rolled back. Only this exact constraint is mapped; any other 23505 stays a 500.
    if (error.code === '23505' && error.constraint === 'uq_ori_physical_inventory_id') {
      return res.status(409).json({
        error: 'This physical inventory unit is already linked to another order request item.',
        code: 'PI_ALREADY_RESERVED',
      });
    }
    console.error('Error reserving physical inventory:', error);
    res.status(500).json({ error: 'Failed to reserve physical inventory' });
  }
});

// POST /api/admin/order-requests/:id/release — release the physical inventory
// reservation for a single order request item. Body: { item_id }.
// Does not require the order to be in any particular status.
app.post('/api/admin/order-requests/:id/release', authenticateToken, async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    if (!Number.isInteger(orderId) || orderId <= 0) {
      return res.status(400).json({ error: 'Invalid order request id' });
    }
    const itemId = Number(req.body.item_id);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      return res.status(400).json({ error: 'item_id must be a positive integer' });
    }
    const username = req.user?.username || null;
    await db.releasePhysicalInventoryForOrderItem(orderId, itemId, username);
    res.json({ success: true });
  } catch (error) {
    if (error.code === 'ORDER_ON_SALE') return res.status(409).json({ error: error.message, code: error.code, sale_id: error.saleId });
    if (error.code === 'ORDER_NOT_FOUND' || error.code === 'ITEM_NOT_FOUND' || error.code === 'PI_NOT_FOUND') {
      return res.status(404).json({ error: error.message });
    }
    if (error.code === 'ITEM_NOT_RESERVED' || error.code === 'PI_NOT_RESERVED') {
      return res.status(400).json({ error: error.message });
    }
    console.error('Error releasing physical inventory reservation:', error);
    res.status(500).json({ error: 'Failed to release physical inventory reservation' });
  }
});

// GET /api/admin/order-requests/:orderId/items/:itemId/reservation-candidates —
// list physical inventory units eligible to be reserved for this item.
// Backend enforces: AVAILABLE, artwork_id match, strict size match (IS NOT DISTINCT FROM),
// not already linked to another item.
app.get('/api/admin/order-requests/:orderId/items/:itemId/reservation-candidates', authenticateToken, async (req, res) => {
  try {
    const orderId = Number(req.params.orderId);
    const itemId = Number(req.params.itemId);
    if (!Number.isInteger(orderId) || orderId <= 0 || !Number.isInteger(itemId) || itemId <= 0) {
      return res.status(400).json({ error: 'Invalid order request or item id' });
    }
    const candidates = await db.getReservationCandidatesForItem(orderId, itemId);
    res.json(candidates);
  } catch (error) {
    if (error.code === 'ITEM_NOT_FOUND') {
      return res.status(404).json({ error: error.message });
    }
    console.error('Error fetching reservation candidates:', error);
    res.status(500).json({ error: 'Failed to fetch reservation candidates' });
  }
});

// ─── ARCH-INV-04: Admin Inventory Read-Only Views ────────────────────────────

// GET /api/admin/artwork-options — admin only. Lightweight artwork list for selectors
// (ARCH-INV-10 CP1). Returns id, title, sku, status and size variants only.
// ARCHIVED/SOLD are excluded unless ?include_all=true.
app.get('/api/admin/artwork-options', authenticateToken, async (req, res) => {
  try {
    const includeAll = req.query.include_all === 'true';
    const options = await db.getShipmentArtworkOptionsAdmin({ includeAll });
    res.json(options);
  } catch (error) {
    console.error('Error fetching artwork options:', error);
    res.status(500).json({ error: 'Failed to fetch artwork options' });
  }
});

// GET /api/admin/shipments — admin only. List all shipments with item counts.
app.get('/api/admin/shipments', authenticateToken, async (req, res) => {
  try {
    const shipments = await db.getShipmentsAdmin();
    res.json(shipments);
  } catch (error) {
    console.error('Error fetching shipments:', error);
    res.status(500).json({ error: 'Failed to fetch shipments' });
  }
});

// GET /api/admin/shipments/:id — admin only. Full detail with line items.
app.get('/api/admin/shipments/:id', authenticateToken, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'Invalid shipment id' });
    }
    const shipment = await db.getShipmentByIdAdmin(id);
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });
    res.json({ ...shipment, allowed_next_statuses: allowedNextShipmentStatuses(shipment.status) });
  } catch (error) {
    console.error('Error fetching shipment:', error);
    res.status(500).json({ error: 'Failed to fetch shipment' });
  }
});

// GET /api/admin/physical-inventory — admin only. Optional ?shipment_id= filter.
app.get('/api/admin/physical-inventory', authenticateToken, async (req, res) => {
  try {
    const shipmentId = req.query.shipment_id ? Number(req.query.shipment_id) : null;
    if (req.query.shipment_id && !Number.isInteger(shipmentId)) {
      return res.status(400).json({ error: 'Invalid shipment_id' });
    }
    const rows = await db.getPhysicalInventoryAdmin(shipmentId || null);
    res.json(rows);
  } catch (error) {
    console.error('Error fetching physical inventory:', error);
    res.status(500).json({ error: 'Failed to fetch physical inventory' });
  }
});

// GET /api/admin/physical-inventory/summary?artwork_id= — per-status counts for one artwork.
app.get('/api/admin/physical-inventory/summary', authenticateToken, async (req, res) => {
  try {
    const { artwork_id } = req.query;
    if (!artwork_id || !String(artwork_id).trim()) {
      return res.status(400).json({ error: 'artwork_id query parameter is required' });
    }
    const rows = await db.getPhysicalInventorySummaryForArtwork(String(artwork_id).trim());
    res.json(rows);
  } catch (error) {
    console.error('Error fetching physical inventory summary:', error);
    res.status(500).json({ error: 'Failed to fetch physical inventory summary' });
  }
});

// PATCH /api/admin/physical-inventory/:id/status — ARCH-INV-06 receiving/inspection transitions.
app.patch('/api/admin/physical-inventory/:id/status', authenticateToken, async (req, res) => {
  try {
    const piId = Number(req.params.id);
    if (!Number.isInteger(piId)) {
      return res.status(400).json({ error: 'Invalid physical inventory id' });
    }
    const { status, condition_notes } = req.body;
    if (!status) {
      return res.status(400).json({ error: 'status is required' });
    }
    if (status === 'DAMAGED' && !condition_notes?.trim()) {
      return res.status(400).json({ error: 'condition_notes is required when marking as DAMAGED' });
    }
    const username = req.user?.username || null;
    const updated = await db.updatePhysicalInventoryStatusAdmin(
      piId, status, username, condition_notes?.trim() || null
    );
    if (!updated) return res.status(404).json({ error: 'Physical inventory item not found' });
    res.json(updated);
  } catch (error) {
    if (error.code === 'INVALID_PI_TRANSITION' ||
        error.code === 'RECOVERY_NOTES_REQUIRED' ||
        error.code === 'RETURN_NOTES_REQUIRED' ||
        error.code === 'UNIT_WRITTEN_OFF' ||
        error.code === 'RECOVERY_INSPECTION_REQUIRED') {
      return res.status(400).json({ error: error.message, code: error.code });
    }
    console.error('Error updating physical inventory status:', error);
    res.status(500).json({ error: 'Failed to update physical inventory status' });
  }
});

// GET /api/admin/inventory-movements — admin only. Read-only movement history.
// Optional filters (all applied before the limit): physical_inventory_id, artwork_id,
// movement_type, date_from / date_to (YYYY-MM-DD, inclusive), limit (1–500, default 500), offset.
// With no query parameters the response is the newest 500 movements, as before ARCH-INV-10 CP2.
app.get('/api/admin/inventory-movements', authenticateToken, async (req, res) => {
  try {
    const parsed = parseMovementFilters(req.query);
    if (!parsed.ok) {
      return res.status(400).json({ error: parsed.error });
    }
    const movements = await db.getInventoryMovementsAdmin(parsed.filters);
    res.json(movements);
  } catch (error) {
    console.error('Error fetching inventory movements:', error);
    res.status(500).json({ error: 'Failed to fetch inventory movements' });
  }
});

// GET /api/admin/inventory-alerts — admin only. Read-only availability warnings for publicly
// listed IN_STOCK artworks: DEPLETED (tracked before, zero AVAILABLE units) and UNTRACKED
// (no physical inventory history; informational). Per-size for artworks with size variants.
// Never changes inventory, movements, artwork status/visibility or orders.
app.get('/api/admin/inventory-alerts', authenticateToken, async (req, res) => {
  try {
    const alerts = await db.getInventoryAvailabilityWarningsAdmin();
    res.json({ generated_at: new Date().toISOString(), ...alerts });
  } catch (error) {
    console.error('Error fetching inventory alerts:', error);
    res.status(500).json({ error: 'Failed to fetch inventory alerts' });
  }
});

// ─── ARCH-INV-05: Admin shipment creation and item assignment ────────────────

// Forward-only transition map lives in ./shipmentTransitions (shared with the responses below, which
// expose `allowed_next_statuses` so the admin UI never has to mirror the rules). CLOSED and CANCELLED
// are terminal and read-only; DELIVERED -> CLOSED is the only way out of DELIVERED.

// POST /api/admin/shipments — create a new shipment record.
app.post('/api/admin/shipments', authenticateToken, async (req, res) => {
  try {
    const { reference_number, source_location, destination_location,
            status, expected_ship_date, notes } = req.body;
    if (!reference_number || !String(reference_number).trim()) {
      return res.status(400).json({ error: 'reference_number is required' });
    }
    const initialStatus = status || 'DRAFT';
    if (!db.ALLOWED_SHIPMENT_STATUSES_CREATE.has(initialStatus)) {
      return res.status(400).json({
        error: `Invalid initial status. Allowed: ${[...db.ALLOWED_SHIPMENT_STATUSES_CREATE].join(', ')}`,
      });
    }
    const shipment = await db.createShipmentAdmin({
      reference_number: String(reference_number).trim(),
      source_location, destination_location, status: initialStatus,
      expected_ship_date: expected_ship_date || null, notes,
    });
    res.status(201).json(shipment);
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A shipment with that reference number already exists' });
    }
    console.error('Error creating shipment:', error);
    res.status(500).json({ error: 'Failed to create shipment' });
  }
});

// PATCH /api/admin/shipments/:id — update shipment fields and/or status.
// Validates forward-only status transitions. SHIPPED cascade (PI → IN_TRANSIT) only
// fires on the actual transition into SHIPPED, never on same-status re-saves.
app.patch('/api/admin/shipments/:id', authenticateToken, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) {
      return res.status(400).json({ error: 'Invalid shipment id' });
    }
    const { status, carrier, ...rest } = req.body;

    // Fetch current shipment so we can validate the transition.
    const current = await db.getShipmentByIdAdmin(id);
    if (!current) return res.status(404).json({ error: 'Shipment not found' });

    // CLOSED and CANCELLED shipments are final and read-only: no status change and no field edits.
    if (TERMINAL_SHIPMENT_STATUSES.has(current.status)) {
      return res.status(400).json({
        error: `This shipment is ${statusWords(current.status)}: its details, manifest and status can no longer be changed. Physical inventory records are managed separately.`,
        code: 'SHIPMENT_READ_ONLY',
      });
    }

    if (status !== undefined) {
      const allowed = SHIPMENT_TRANSITION_MAP[current.status];
      if (allowed === undefined) {
        return res.status(400).json({ error: `This shipment has a status that is not recognised (${statusLabel(current.status)}), so it cannot be changed here.` });
      }
      if (status !== current.status && !allowed.has(status)) {
        return res.status(400).json({
          error: `A shipment cannot be changed from “${statusLabel(current.status)}” to “${statusLabel(status)}”.`,
        });
      }
    }

    // D3: every cancellation records why. For a DRAFT shipment the reason also goes onto each archived unit's movement.
    let cancellationReason = null;
    if (status === 'CANCELLED' && current.status !== 'CANCELLED') {
      cancellationReason = typeof req.body.cancellation_reason === 'string' ? req.body.cancellation_reason.trim() : '';
      if (!cancellationReason) {
        return res.status(400).json({ error: 'cancellation_reason is required when cancelling a shipment', code: 'CANCELLATION_REASON_REQUIRED' });
      }
      if (cancellationReason.length > 500) {
        return res.status(400).json({ error: 'cancellation_reason must be 500 characters or fewer', code: 'CANCELLATION_REASON_TOO_LONG' });
      }
    }

    // Carrier required only on the actual transition into SHIPPED, not on same-status re-saves.
    if (status === 'SHIPPED' && current.status !== 'SHIPPED' && !carrier && !rest.carrier) {
      return res.status(400).json({ error: 'carrier is required when marking shipment SHIPPED' });
    }

    // B1: "departure date unknown" keeps the shipped date blank instead of stamping the day of entry.
    const departure = validateDepartureUnknown(rest, status, current.status, current.shipped_date);
    if (!departure.ok) return res.status(400).json({ error: departure.error, code: departure.code });
    delete rest.shipped_date_unknown;

    // FIX-02: dates must be real calendar dates, and a delivery cannot precede the shipment (checked only when
    // both dates are known: a delivery after an unknown departure is accepted).
    const dates = validateShipmentDates(rest, current);
    if (!dates.ok) return res.status(400).json({ error: dates.error, code: dates.code });
    for (const k of ['expected_ship_date', 'shipped_date', 'delivered_date']) delete rest[k];

    const username = req.user?.username || null;
    const shipment = await db.updateShipmentAdmin(
      id,
      { status, carrier, ...rest, ...dates.fields, cancellation_reason: cancellationReason, shipped_date_unknown: departure.unknown },
      username, current.status
    );
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });
    res.json({ ...shipment, allowed_next_statuses: allowedNextShipmentStatuses(shipment.status) });
  } catch (error) {
    if (error.code === 'SHIPMENT_STATE_CHANGED' || error.code === 'SHIPMENT_UNITS_PROGRESSED' || error.code === 'MANIFEST_LOCKED_BY_CUSTOMS_INVOICE') {
      return res.status(409).json({ error: error.message, code: error.code });
    }
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A shipment with that reference number already exists' });
    }
    console.error('Error updating shipment:', error);
    res.status(500).json({ error: 'Failed to update shipment' });
  }
});

// POST /api/admin/shipments/:id/items — add an artwork to a shipment.
// Creates shipment_items row + physical_inventory rows + CREATED movements.
app.post('/api/admin/shipments/:id/items', authenticateToken, async (req, res) => {
  try {
    const shipmentId = Number(req.params.id);
    if (!Number.isInteger(shipmentId)) {
      return res.status(400).json({ error: 'Invalid shipment id' });
    }
    // Shape/format validation (artwork_id present, quantity 1–100, size id a positive
    // integer or blank). Size requirement/ownership is decided from the DB below.
    const parsed = parseShipmentItemInput(req.body);
    if (!parsed.ok) {
      return res.status(parsed.status).json(
        parsed.code ? { error: parsed.error, code: parsed.code } : { error: parsed.error }
      );
    }
    const { artworkId, sizeId, qty } = parsed;
    const { notes } = req.body;

    // Validate shipment exists and is in an addable state
    const shipment = await db.getShipmentByIdAdmin(shipmentId);
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });
    if (!['DRAFT', 'READY_TO_SHIP'].includes(shipment.status)) {
      return res.status(400).json({
        error: `Items cannot be added to a shipment that is ${statusWords(shipment.status)}.`,
      });
    }

    // ARCH-INV-10 CP1: validate artwork + size against authoritative DB records
    // (artwork exists; sized artwork requires a valid size of that artwork; unsized
    // artwork requires NULL). addShipmentItemAdmin re-checks inside its transaction.
    await db.validateShipmentItemTarget(artworkId, sizeId);

    // Prevent duplicate artwork+size in same shipment
    const existing = shipment.items?.find(i =>
      i.artwork_id === artworkId &&
      (sizeId !== null ? i.artwork_size_id === sizeId : !i.artwork_size_id)
    );
    if (existing) {
      return res.status(409).json({ error: 'This artwork (and size) is already in the shipment' });
    }

    const username = req.user?.username || null;
    const result = await db.addShipmentItemAdmin(
      shipmentId,
      { artwork_id: artworkId, artwork_size_id: sizeId, quantity: qty, notes },
      username
    );
    res.status(201).json(result);
  } catch (error) {
    if (error.isShipmentItemValidation) {
      return res.status(error.httpStatus).json({ error: error.message, code: error.code });
    }
    console.error('Error adding shipment item:', error);
    res.status(500).json({ error: 'Failed to add shipment item' });
  }
});

// DELETE /api/admin/shipments/:id/items/:item_id — remove item from DRAFT shipment.
// Also deletes associated PENDING_SHIPMENT physical_inventory rows.
app.delete('/api/admin/shipments/:id/items/:item_id', authenticateToken, async (req, res) => {
  try {
    const shipmentId = Number(req.params.id);
    const itemId = Number(req.params.item_id);
    if (!Number.isInteger(shipmentId) || !Number.isInteger(itemId)) {
      return res.status(400).json({ error: 'Invalid shipment or item id' });
    }
    const shipment = await db.getShipmentByIdAdmin(shipmentId);
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });
    if (shipment.status !== 'DRAFT') {
      return res.status(400).json({ error: 'Items can only be removed from DRAFT shipments' });
    }
    const result = await db.removeShipmentItemAdmin(shipmentId, itemId);
    if (!result) return res.status(404).json({ error: 'Shipment item not found' });
    res.json({ success: true });
  } catch (error) {
    if (error.isShipmentItemValidation) {
      return res.status(error.httpStatus).json({ error: error.message, code: error.code });
    }
    console.error('Error removing shipment item:', error);
    res.status(500).json({ error: 'Failed to remove shipment item' });
  }
});

// ARCH-INV-11: shipment-linked supplier invoices and landed cost (admin only; answers 503 until its migration is applied).
registerInvoicingRoutes(app, { authenticateToken, pool, multer });

// ARCH-POS-01: sales (owner or staff; answers 503 until its migration is applied).
// ARCH-POS-14: nothing under sales or accounts can be written unless POS_RECORDING=on (recordingSwitch.js).
const posApp = recordingGuard(app);
registerSalesRoutes(posApp, { authenticateToken, authenticateAccount, pool, db,
  sendEmail: (message, options) => getResend().emails.send(message, options) });

// ARCH-POS-01 (POS-10): costs, expenses and profitability (owner only; 503 until the sales migration is applied).
registerFinanceRoutes(posApp, { authenticateToken, pool, db });

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

// Initialize database and start server
const startServer = async () => {
  try {
    // Opt-in only (SKIP_DB_INIT=true): controlled validation runs against an already-initialized database.
    // Unset/empty/"false" keep the normal startup below exactly as before; any other value aborts startup.
    // This does NOT make the connection read-only.
    // An invalid non-empty value throws here, before any database work or listening (caught below -> exit 1).
    const dbInit = evaluateSkipDbInit(process.env);
    if (dbInit.skip) {
      console.warn('⚠️  SKIP_DB_INIT=true: database initialization and default admin setup are INTENTIONALLY SKIPPED. The existing database connection is used as-is (this does not make it read-only).');
    } else {
      console.log('Initializing database...');
      await initializeDatabase();
      console.log('Running data migration...');
      // Migration will be run separately
      await initializeDefaultAdmin();
    }

    app.listen(PORT, () => {
      mailSetupNotes({ env: process.env, isValidEmail: validateEmail }).forEach(({ level, text }) => console[level](text));
      console.log(pricingModeNote());
      console.log(accessNote());
      console.log(recordingNote());
      console.log(`✅ Server running on port ${PORT}`);
      console.log(`API available at http://localhost:${PORT}/api`);
      console.log(`Uploads available at http://localhost:${PORT}/uploads`);
      console.log(`Database: PostgreSQL (${process.env.DATABASE_URL ? 'Connected' : 'Not configured'})`);
      console.log(`🎨 Chitrakala Arts - Complete BLOB storage active!`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
};

startServer();
