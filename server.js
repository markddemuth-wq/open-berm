import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  buildTrailGpx,
  createStore,
  generateNearbyTrails,
  REGIONS,
  sanitizeRideForViewer,
} from './lib/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogg': 'video/ogg',
};

const UPLOAD_MIME_EXT = {
  'image/jpeg': { ext: '.jpg', kind: 'image' },
  'image/jpg': { ext: '.jpg', kind: 'image' },
  'image/png': { ext: '.png', kind: 'image' },
  'image/webp': { ext: '.webp', kind: 'image' },
  'image/gif': { ext: '.gif', kind: 'image' },
  'video/mp4': { ext: '.mp4', kind: 'video' },
  'video/webm': { ext: '.webm', kind: 'video' },
  'video/quicktime': { ext: '.mov', kind: 'video' },
  'video/ogg': { ext: '.ogg', kind: 'video' },
};

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_JSON_BYTES = 1024 * 1024; // 1 MB

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function readBinaryBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('File exceeds 50 MB upload limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serveStaticFile(req, res, filePath) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_MAP[ext] || 'application/octet-stream';
  const fileSize = stat.size;
  const rangeHeader = req.headers.range;

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return;
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
      res.writeHead(416, { 'Content-Range': `bytes */${fileSize}` });
      res.end();
      return;
    }

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  const headers = {
    'Content-Type': contentType,
    'Content-Length': fileSize,
    'Accept-Ranges': 'bytes',
  };
  if (ext === '.html' || ext === '.css' || ext === '.js' || ext === '.json') {
    headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
  }
  res.writeHead(200, headers);
  fs.createReadStream(filePath).pipe(res);
}

const ALLOWED_CORS_ORIGINS = new Set(
  [
    'capacitor://localhost',
    'ionic://localhost',
    'http://localhost',
    'https://localhost',
    'http://127.0.0.1:3456',
    'http://localhost:3456',
    ...(process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.split(',').map((s) => s.trim()) : []),
  ].filter(Boolean)
);

function getCorsHeaders(req) {
  const origin = req.headers.origin;
  const allowOrigin =
    origin && (ALLOWED_CORS_ORIGINS.has(origin) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
      ? origin
      : origin || '*';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Filename',
    Vary: 'Origin',
  };
}

export function createAppServer({ dataDir } = {}) {
  const store = createStore(dataDir);

  const server = http.createServer(async (req, res) => {
    const corsHeaders = getCorsHeaders(req);
    for (const [k, v] of Object.entries(corsHeaders)) {
      res.setHeader(k, v);
    }

    if ((req.method || 'GET').toUpperCase() === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      const parsedUrl = new URL(req.url || '/', 'http://localhost');
      const pathname = decodeURIComponent(parsedUrl.pathname);
      const method = (req.method || 'GET').toUpperCase();

      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, service: 'Open Berm' });
      }

      // Network URLs for opening on a phone on the same Wi-Fi
      if (method === 'GET' && pathname === '/api/network-info') {
        const port = Number(process.env.PORT) || server.address()?.port || 3456;
        const ifaces = os.networkInterfaces();
        const lanUrls = [];
        for (const infos of Object.values(ifaces)) {
          for (const info of infos || []) {
            if (info.family === 'IPv4' && !info.internal) {
              lanUrls.push(`http://${info.address}:${port}`);
            }
          }
        }
        return sendJson(res, 200, {
          port,
          localUrl: `http://127.0.0.1:${port}`,
          lanUrls,
        });
      }

      // Full application state for active viewer
      if (method === 'GET' && pathname === '/api/state') {
        const viewerId = parsedUrl.searchParams.get('userId') || 'alex';
        return sendJson(res, 200, store.getStateForUser(viewerId));
      }

      // Auth routes (App Store / Google Play real account support)
      if (method === 'POST' && pathname === '/api/auth/register') {
        const body = await readJsonBody(req);
        const result = store.registerUser(body);
        return sendJson(res, 201, result);
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const result = store.loginUser(body);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const authHeader = String(req.headers.authorization || '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        store.logoutToken(token);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const authHeader = String(req.headers.authorization || '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
        const user = store.getUserByToken(token);
        if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
        return sendJson(res, 200, { user });
      }

      // Create a new rider profile
      if (method === 'POST' && pathname === '/api/users') {
        const body = await readJsonBody(req);
        const user = store.createUser(body);
        return sendJson(res, 201, { user });
      }

      // Delete rider account & all their content (App Store & Play Store requirement)
      const userDeleteMatch = /^\/api\/users\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && userDeleteMatch) {
        const result = store.deleteUser(userDeleteMatch[1]);
        return sendJson(res, 200, result);
      }

      // UGC Safety: report ride/comment/user & block/unblock user
      if (method === 'POST' && pathname === '/api/reports') {
        const body = await readJsonBody(req);
        const report = store.reportContent(body);
        return sendJson(res, 201, { report });
      }

      if (method === 'POST' && pathname === '/api/users/block') {
        const body = await readJsonBody(req);
        const result = store.blockUser(body.userId, body.targetId);
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/api/users/unblock') {
        const body = await readJsonBody(req);
        const result = store.unblockUser(body.userId, body.targetId);
        return sendJson(res, 200, result);
      }

      // Update rider riding style preferences
      if (method === 'POST' && pathname === '/api/users/preferences') {
        const body = await readJsonBody(req);
        const user = store.updateUserPreferences(body.userId, {
          favoriteTypes: body.favoriteTypes,
        });
        return sendJson(res, 200, { user });
      }

      // Update rider weekly riding goals
      if (method === 'POST' && pathname === '/api/users/goals') {
        const body = await readJsonBody(req);
        const user = store.updateUserGoals(body.userId, {
          weeklyMilesTarget: body.weeklyMilesTarget,
          weeklyRidesTarget: body.weeklyRidesTarget,
          weeklyElevationTarget: body.weeklyElevationTarget,
        });
        return sendJson(res, 200, { user });
      }

      // Follow / unfollow toggle
      if (method === 'POST' && pathname === '/api/follow') {
        const body = await readJsonBody(req);
        const result = store.toggleFollow(body.followerId, body.targetId);
        return sendJson(res, 200, result);
      }

      // List visible rides (with optional tab=all|following, rideType, q)
      if (method === 'GET' && pathname === '/api/rides') {
        const viewerId = parsedUrl.searchParams.get('userId') || 'alex';
        const state = store.getStateForUser(viewerId);
        const viewer = state.users.find((u) => u.id === state.currentUserId);
        const tab = parsedUrl.searchParams.get('tab') || 'all';
        const rideType = parsedUrl.searchParams.get('type') || 'all';
        const q = (parsedUrl.searchParams.get('q') || '').trim().toLowerCase();

        const rides = state.rides.filter((ride) => {
          if (tab === 'following') {
            if (!viewer.following.includes(ride.authorId) && ride.authorId !== viewer.id) {
              return false;
            }
          }
          if (rideType !== 'all' && ride.rideType !== rideType) return false;
          if (q) {
            const haystack = `${ride.title} ${ride.description} ${ride.location?.name || ''}`.toLowerCase();
            if (!haystack.includes(q)) return false;
          }
          return true;
        });

        return sendJson(res, 200, { rides });
      }

      // Create ride
      if (method === 'POST' && pathname === '/api/rides') {
        const body = await readJsonBody(req);
        const { ride, progression, goals, newlyEarnedCertificates } = store.createRide(body);
        return sendJson(res, 201, {
          ride: sanitizeRideForViewer(ride, body.authorId),
          progression,
          goals,
          newlyEarnedCertificates,
        });
      }

      // Update ride privacy (author only)
      const ridePrivacyMatch = /^\/api\/rides\/([^/]+)\/privacy$/.exec(pathname);
      if (method === 'PATCH' && ridePrivacyMatch) {
        const body = await readJsonBody(req);
        const updated = store.updateRidePrivacy(ridePrivacyMatch[1], body.userId, body.privacy);
        return sendJson(res, 200, { ride: updated });
      }

      // Delete ride (author only)
      const rideMatch = /^\/api\/rides\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && rideMatch) {
        const userId = parsedUrl.searchParams.get('userId');
        store.deleteRide(rideMatch[1], userId);
        return sendJson(res, 200, { deleted: true });
      }

      // Kudos toggle
      const kudosMatch = /^\/api\/rides\/([^/]+)\/kudos$/.exec(pathname);
      if (method === 'POST' && kudosMatch) {
        const body = await readJsonBody(req);
        const result = store.toggleKudos(kudosMatch[1], body.userId);
        return sendJson(res, 200, result);
      }

      // Add comment
      const commentMatch = /^\/api\/rides\/([^/]+)\/comments$/.exec(pathname);
      if (method === 'POST' && commentMatch) {
        const body = await readJsonBody(req);
        const comment = store.addComment(commentMatch[1], body.userId, body.text);
        return sendJson(res, 201, { comment });
      }

      // Mark notifications read
      if (method === 'POST' && pathname === '/api/notifications/read') {
        const body = await readJsonBody(req);
        store.markNotificationsRead(body.userId);
        return sendJson(res, 200, { ok: true });
      }

      // Binary media upload (images & videos)
      if (method === 'POST' && pathname === '/api/upload') {
        const rawContentType = String(req.headers['content-type'] || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        const spec = UPLOAD_MIME_EXT[rawContentType];
        if (!spec) {
          return sendJson(res, 400, {
            error: 'Unsupported media type. Upload JPG, PNG, WebP, GIF, MP4, WebM, MOV, or OGG.',
          });
        }
        const buffer = await readBinaryBody(req);
        if (!buffer.length) {
          return sendJson(res, 400, { error: 'Empty file upload.' });
        }
        const filename = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${spec.ext}`;
        const targetPath = path.join(store.uploadsDir, filename);
        fs.writeFileSync(targetPath, buffer);
        const originalName = String(req.headers['x-filename'] || filename).slice(0, 120);
        return sendJson(res, 201, {
          url: `/uploads/${filename}`,
          kind: spec.kind,
          mimeType: rawContentType,
          name: originalName,
        });
      }

      // Nearby Trails discovery (free for all riders)
      if (method === 'GET' && pathname === '/api/trails') {
        const userId = parsedUrl.searchParams.get('userId') || 'alex';
        const user = store.getUser(userId) || store.getUser('alex');

        const regionKey = parsedUrl.searchParams.get('region') || user.homeRegion || 'bentonville';
        const regionObj = REGIONS[regionKey] || REGIONS.bentonville;
        const latParam = parsedUrl.searchParams.get('lat');
        const lngParam = parsedUrl.searchParams.get('lng');
        const isExplore = parsedUrl.searchParams.get('explore') === '1';
        const lat = latParam !== null && Number.isFinite(Number(latParam)) ? Number(latParam) : regionObj.lat;
        const lng = lngParam !== null && Number.isFinite(Number(lngParam)) ? Number(lngParam) : regionObj.lng;
        const regionLabel = isExplore
          ? `Map Area (${lat.toFixed(2)}, ${lng.toFixed(2)})`
          : latParam !== null && lngParam !== null && regionKey === 'custom'
            ? 'Your Current GPS Area'
            : regionObj.name;

        const radiusMiles = Math.max(5, Math.min(100, Number(parsedUrl.searchParams.get('radius')) || 30));
        const typeFilter = parsedUrl.searchParams.get('type') || 'all';
        const difficultyFilter = parsedUrl.searchParams.get('difficulty') || 'all';
        const statusFilter = parsedUrl.searchParams.get('status') || 'all';

        const trails = generateNearbyTrails({
          lat,
          lng,
          regionLabel,
          radiusMiles,
          typeFilter,
          favoriteTypes: user.favoriteTypes,
          difficultyFilter,
          statusFilter,
          statusOverrides: store.getTrailStatusOverrides(),
        });

        return sendJson(res, 200, {
          unlocked: true,
          center: { lat, lng, regionLabel },
          totalNearby: trails.length,
          trails,
        });
      }

      // Report / update trail open or closed status
      if (method === 'POST' && pathname === '/api/trails/status') {
        const body = await readJsonBody(req);
        const override = store.setTrailStatus(body.trailId, {
          userId: body.userId,
          status: body.status,
          reason: body.reason,
        });
        return sendJson(res, 200, { override });
      }

      // GPX export (free for all riders)
      if (method === 'POST' && pathname === '/api/trails/gpx') {
        const body = await readJsonBody(req);
        const user = store.getUser(body.userId);
        if (!user) return sendJson(res, 404, { error: 'User not found.' });
        const gpx = buildTrailGpx(body.trail || {});
        const safeFile = String(body.trail?.name || 'open-berm-route')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-|-$/g, '') || 'open-berm-route';
        res.writeHead(200, {
          'Content-Type': 'application/gpx+xml; charset=utf-8',
          'Content-Disposition': `attachment; filename="${safeFile}.gpx"`,
          'Content-Length': Buffer.byteLength(gpx),
        });
        return res.end(gpx);
      }

      // Serve uploaded user photos & videos (with Range 206 support)
      if (method === 'GET' && pathname.startsWith('/uploads/')) {
        const safeName = path.basename(pathname.slice('/uploads/'.length));
        if (!safeName || safeName === '.' || safeName === '..') {
          res.writeHead(404);
          return res.end('Not found');
        }
        return serveStaticFile(req, res, path.join(store.uploadsDir, safeName));
      }

      // Serve static frontend files
      if (method === 'GET') {
        const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(PUBLIC_DIR, relPath);
        if (!resolved.startsWith(PUBLIC_DIR)) {
          res.writeHead(403);
          return res.end('Forbidden');
        }
        return serveStaticFile(req, res, resolved);
      }

      sendJson(res, 404, { error: 'Route not found' });
    } catch (err) {
      const msg = err?.message || 'Internal server error';
      const status =
        msg === 'Forbidden'
          ? 403
          : msg.includes('Invalid credentials')
            ? 401
            : msg.includes('not found') || msg.includes('Not found')
              ? 404
              : msg.includes('required') ||
                  msg.includes('Invalid') ||
                  msg.includes('already') ||
                  msg.includes('Password') ||
                  msg.includes('cannot') ||
                  msg.includes('empty') ||
                  msg.includes('exceeds')
                ? 400
                : 500;
      sendJson(res, status, { error: msg });
    }
  });

  return { server, store };
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT) || 3456;
  const host = process.env.HOST || '0.0.0.0';
  const dataDir = process.env.DATA_DIR || undefined;
  const { server } = createAppServer({ dataDir });
  server.listen(port, host, () => {
    console.log(`Open Berm server running at http://127.0.0.1:${port} (bound to ${host})`);
  });
}
