import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeRideRoute } from '../public/trail-engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.join(__dirname, '..', 'data');

export const REGIONS = {
  bentonville: {
    id: 'bentonville',
    name: 'Bentonville, AR',
    lat: 36.3729,
    lng: -94.2088,
  },
  sedona: {
    id: 'sedona',
    name: 'Sedona, AZ',
    lat: 34.8697,
    lng: -111.761,
  },
  moab: {
    id: 'moab',
    name: 'Moab, UT',
    lat: 38.5733,
    lng: -109.5498,
  },
  asheville: {
    id: 'asheville',
    name: 'Asheville, NC',
    lat: 35.5951,
    lng: -82.5515,
  },
  bellingham: {
    id: 'bellingham',
    name: 'Bellingham, WA',
    lat: 48.7519,
    lng: -122.4787,
  },
};

export const RIDE_TYPES = ['mtb', 'gravel', 'ebike', 'offroad'];
export const PRIVACY_MODES = ['public', 'hide_location', 'private'];

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  if (!salt || !expectedHash) return false;
  const actual = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(expectedHash, 'hex');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function haversineMiles(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 3958.8;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function buildElevationProfile(gainFt, idx = 1) {
  const points = [];
  const base = 950 + (Math.abs(idx) % 7) * 110;
  for (let i = 0; i <= 16; i += 1) {
    const t = i / 16;
    const wave =
      Math.sin(t * Math.PI) * gainFt * 0.78 +
      Math.sin(t * Math.PI * 3 + idx) * (gainFt * 0.14) +
      Math.cos(t * Math.PI * 5 + idx * 0.7) * (gainFt * 0.06);
    points.push(Math.round(base + Math.max(0, wave)));
  }
  return points;
}

export function densifyTrailRoute(waypoints, seed = 1, closedLoop = false) {
  if (!Array.isArray(waypoints) || waypoints.length < 2) return waypoints || [];
  const pts = waypoints.map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }));

  // Check if already closed
  const first = pts[0];
  const last = pts[pts.length - 1];
  const isLoop =
    closedLoop ||
    (pts.length > 2 && Math.hypot(first.lat - last.lat, first.lng - last.lng) < 0.0002);

  const out = [];
  const segCount = pts.length - 1;
  const subSteps = Math.max(5, Math.min(10, Math.round(30 / Math.max(1, segCount))));

  for (let i = 0; i < segCount; i += 1) {
    const p0 = pts[i - 1] || (isLoop ? pts[(pts.length - 2 + i) % (pts.length - 1)] : pts[0]);
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[i + 2] || (isLoop ? pts[(i + 2) % (pts.length - 1)] : pts[pts.length - 1]);

    const segLen = Math.hypot(p2.lat - p1.lat, p2.lng - p1.lng) || 0.005;
    const dLat = p2.lat - p1.lat;
    const dLng = p2.lng - p1.lng;
    const nLat = -dLng / segLen;
    const nLng = dLat / segLen;

    for (let s = 0; s < subSteps; s += 1) {
      const t = s / subSteps;
      const t2 = t * t;
      const t3 = t2 * t;

      // Catmull-Rom spline interpolation
      let lat =
        0.5 *
        (2 * p1.lat +
          (-p0.lat + p2.lat) * t +
          (2 * p0.lat - 5 * p1.lat + 4 * p2.lat - p3.lat) * t2 +
          (-p0.lat + 3 * p1.lat - 3 * p2.lat + p3.lat) * t3);
      let lng =
        0.5 *
        (2 * p1.lng +
          (-p0.lng + p2.lng) * t +
          (2 * p0.lng - 5 * p1.lng + 4 * p2.lng - p3.lng) * t2 +
          (-p0.lng + 3 * p1.lng - 3 * p2.lng + p3.lng) * t3);

      // Subtle organic switchback/trail meander
      const globalT = (i + t) / segCount;
      const meander =
        Math.sin(t * Math.PI) *
        (Math.sin(globalT * Math.PI * 9 + seed * 1.7) * 0.055 +
          Math.cos(globalT * Math.PI * 15 + seed * 2.3) * 0.025) *
        segLen;

      lat += nLat * meander;
      lng += nLng * meander;

      out.push({
        lat: Number(lat.toFixed(5)),
        lng: Number(lng.toFixed(5)),
      });
    }
  }

  out.push({
    lat: Number(last.lat.toFixed(5)),
    lng: Number(last.lng.toFixed(5)),
  });
  return out;
}

export function getIsoWeekKey(isoString) {
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((target - yearStart) / 86400000 + 1) / 7);
  return `${target.getUTCFullYear()}-W${weekNo}`;
}

export function getRankTitle(level) {
  if (level >= 100) return 'Summit Legend';
  if (level >= 50) return 'Trail Master';
  if (level >= 25) return 'Singletrack Veteran';
  if (level >= 10) return 'Ridge Explorer';
  return 'Trail Newcomer';
}

export function isOwnerAccount(user) {
  const compactName = String(user?.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const compactHandle = String(user?.handle || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  return (
    compactName === 'gavindemuthowner' ||
    compactName === 'gavindemuth' ||
    compactHandle === 'gavindemuthowner' ||
    compactHandle === 'gavindemuth'
  );
}

export function getGrantedFreeLevels(user) {
  const explicit = Math.max(0, Math.floor(Number(user?.freeBonusLevels) || 0));
  if (isOwnerAccount(user)) {
    return Math.max(20, explicit);
  }
  return explicit;
}

export function computeUserProgression(user, userRides = []) {
  const base = user?.careerBaseline || { miles: 0, elevationFt: 0, rides: 0, activeWeeks: 0, airTimeSec: 0 };
  let rideMiles = 0;
  let rideElevation = 0;
  let rideAirTime = 0;
  let bestRideAirTimeSec = 0;
  const weekSet = new Set();

  for (const r of userRides) {
    rideMiles += Number(r.distanceMiles) || 0;
    rideElevation += Number(r.elevationGainFt) || 0;
    const air = Math.max(0, Number(r.airTimeSec) || 0);
    rideAirTime += air;
    if (air > bestRideAirTimeSec) bestRideAirTimeSec = air;
    if (r.createdAt) weekSet.add(getIsoWeekKey(r.createdAt));
  }

  const lifetimeMiles = Number(((Number(base.miles) || 0) + rideMiles).toFixed(1));
  const lifetimeElevationFt = Math.round((Number(base.elevationFt) || 0) + rideElevation);
  const lifetimeAirTimeSec = Number(((Number(base.airTimeSec) || 0) + rideAirTime).toFixed(1));
  bestRideAirTimeSec = Number(bestRideAirTimeSec.toFixed(1));
  const ridesCount = (Number(base.rides) || 0) + userRides.length;
  const activeWeeks = (Number(base.activeWeeks) || 0) + weekSet.size;

  const milesXp = Math.round(lifetimeMiles * 10);
  const elevationXp = Math.round(lifetimeElevationFt / 25);
  const frequencyXp = ridesCount * 40 + activeWeeks * 75;
  const totalXp = milesXp + elevationXp + frequencyXp;

  const xpPerLevel = 100;
  const earnedSteps = Math.floor(totalXp / xpPerLevel);
  const xpIntoLevel = totalXp % xpPerLevel;
  const grantedFreeLevels = getGrantedFreeLevels(user);

  let level = 1;
  let bonusLevels = grantedFreeLevels;
  const certificates = [];

  for (let s = 0; s < earnedSteps + grantedFreeLevels; s += 1) {
    level += 1;
    if (level % 50 === 0) {
      const milestoneLevel = level;
      certificates.push({
        id: `cert-${user.id}-${milestoneLevel}`,
        milestoneLevel,
        title: `Open Berm Level ${milestoneLevel} Achievement Certificate`,
        riderName: user.name,
        riderHandle: user.handle,
        lifetimeMiles,
        lifetimeElevationFt,
        ridesCount,
        bonusAwarded: 2,
        awardedAt: userRides[0]?.createdAt || user.createdAt || new Date().toISOString(),
      });
      level += 2;
      bonusLevels += 2;
    }
  }

  const nextMilestone = Math.ceil((level + 1) / 50) * 50;
  const levelsToNextMilestone = nextMilestone - level;

  return {
    level,
    rankTitle: isOwnerAccount(user) ? 'Open Berm Founder' : getRankTitle(level),
    totalXp,
    milesXp,
    elevationXp,
    frequencyXp,
    xpIntoLevel,
    xpForNextLevel: xpPerLevel,
    lifetimeMiles,
    lifetimeElevationFt,
    lifetimeAirTimeSec,
    bestRideAirTimeSec,
    ridesCount,
    activeWeeks,
    bonusLevels,
    nextMilestone,
    levelsToNextMilestone,
    certificates: certificates.reverse(),
  };
}

export function computeUserGoalsProgress(user, userRides = [], nowMs = Date.now()) {
  const g = user?.goals || {};
  const weeklyMilesTarget = Math.max(1, Math.min(500, Number(g.weeklyMilesTarget) || 25));
  const weeklyRidesTarget = Math.max(1, Math.min(21, Math.round(Number(g.weeklyRidesTarget) || 3)));
  const weeklyElevationTarget = Math.max(0, Math.min(50000, Math.round(Number(g.weeklyElevationTarget) ?? 1500)));

  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  let weeklyMilesDone = 0;
  let weeklyRidesDone = 0;
  let weeklyElevationDone = 0;
  let weeklyAirTimeSec = 0;

  for (const r of userRides) {
    const rideMs = new Date(r.createdAt).getTime();
    if (Number.isFinite(rideMs) && nowMs - rideMs <= sevenDaysMs && nowMs - rideMs >= -60000) {
      weeklyMilesDone += Number(r.distanceMiles) || 0;
      weeklyRidesDone += 1;
      weeklyElevationDone += Number(r.elevationGainFt) || 0;
      weeklyAirTimeSec += Math.max(0, Number(r.airTimeSec) || 0);
    }
  }

  weeklyMilesDone = Number(weeklyMilesDone.toFixed(1));
  weeklyElevationDone = Math.round(weeklyElevationDone);
  weeklyAirTimeSec = Number(weeklyAirTimeSec.toFixed(1));

  const weeklyMilesPct = Math.min(100, Math.round((weeklyMilesDone / weeklyMilesTarget) * 100));
  const weeklyRidesPct = Math.min(100, Math.round((weeklyRidesDone / weeklyRidesTarget) * 100));
  const weeklyElevationPct =
    weeklyElevationTarget > 0
      ? Math.min(100, Math.round((weeklyElevationDone / weeklyElevationTarget) * 100))
      : 100;

  const milesRemaining = Number(Math.max(0, weeklyMilesTarget - weeklyMilesDone).toFixed(1));
  const ridesRemaining = Math.max(0, weeklyRidesTarget - weeklyRidesDone);
  const elevationRemaining = Math.max(0, weeklyElevationTarget - weeklyElevationDone);
  const allWeeklyGoalsMet =
    weeklyMilesDone >= weeklyMilesTarget &&
    weeklyRidesDone >= weeklyRidesTarget &&
    (weeklyElevationTarget === 0 || weeklyElevationDone >= weeklyElevationTarget);

  return {
    weeklyMilesTarget,
    weeklyRidesTarget,
    weeklyElevationTarget,
    weeklyMilesDone,
    weeklyRidesDone,
    weeklyElevationDone,
    weeklyAirTimeSec,
    weeklyMilesPct,
    weeklyRidesPct,
    weeklyElevationPct,
    milesRemaining,
    ridesRemaining,
    elevationRemaining,
    allWeeklyGoalsMet,
  };
}

function createDefaultSeed(now = Date.now()) {
  const iso = (offsetHours) => new Date(now + offsetHours * 3600 * 1000).toISOString();
  const demoAuth = hashPassword('openberm');

  const users = [
    {
      id: 'alex',
      name: 'Alex Rivera',
      handle: '@alexrides',
      email: 'alex@openberm.app',
      passwordSalt: demoAuth.salt,
      passwordHash: demoAuth.hash,
      bio: 'Enduro & backcountry singletrack explorer. Always chasing golden-hour ridge lines.',
      homeRegion: 'bentonville',
      favoriteTypes: ['mtb', 'gravel'],
      avatarColor: '#0f766e',
      initials: 'AR',
      following: ['maya', 'devon'],
      blockedUsers: [],
      careerBaseline: { miles: 206, elevationFt: 24500, rides: 18, activeWeeks: 6, airTimeSec: 48.5 },
      goals: { weeklyMilesTarget: 35, weeklyRidesTarget: 3, weeklyElevationTarget: 2500 },
      createdAt: iso(-240),
    },
    {
      id: 'maya',
      name: 'Maya Chen',
      handle: '@mayagravels',
      email: 'maya@openberm.app',
      passwordSalt: demoAuth.salt,
      passwordHash: demoAuth.hash,
      bio: 'Long-haul gravel & e-MTB rider mapping quiet forest service roads.',
      homeRegion: 'bellingham',
      favoriteTypes: ['gravel', 'ebike'],
      avatarColor: '#15803d',
      initials: 'MC',
      following: ['alex', 'samira'],
      blockedUsers: [],
      careerBaseline: { miles: 280, elevationFt: 32000, rides: 24, activeWeeks: 9, airTimeSec: 62.0 },
      goals: { weeklyMilesTarget: 40, weeklyRidesTarget: 4, weeklyElevationTarget: 3000 },
      createdAt: iso(-300),
    },
    {
      id: 'devon',
      name: 'Devon Brooks',
      handle: '@devondirt',
      email: 'devon@openberm.app',
      passwordSalt: demoAuth.salt,
      passwordHash: demoAuth.hash,
      bio: 'Dual-sport & desert off-road enthusiast. Sandstone ledges & slickrock loops.',
      homeRegion: 'moab',
      favoriteTypes: ['offroad', 'mtb'],
      avatarColor: '#ea580c',
      initials: 'DB',
      following: ['alex'],
      blockedUsers: [],
      careerBaseline: { miles: 120, elevationFt: 11000, rides: 12, activeWeeks: 5, airTimeSec: 84.5 },
      goals: { weeklyMilesTarget: 30, weeklyRidesTarget: 2, weeklyElevationTarget: 2000 },
      createdAt: iso(-280),
    },
    {
      id: 'samira',
      name: 'Samira Patel',
      handle: '@samiratrail',
      email: 'samira@openberm.app',
      passwordSalt: demoAuth.salt,
      passwordHash: demoAuth.hash,
      bio: 'Trail builder, e-bike commuter, and weekend flow-trail regular.',
      homeRegion: 'asheville',
      favoriteTypes: ['ebike', 'mtb'],
      avatarColor: '#1d4ed8',
      initials: 'SP',
      following: ['maya'],
      blockedUsers: [],
      careerBaseline: { miles: 65, elevationFt: 7500, rides: 8, activeWeeks: 3, airTimeSec: 29.0 },
      goals: { weeklyMilesTarget: 25, weeklyRidesTarget: 3, weeklyElevationTarget: 2000 },
      createdAt: iso(-260),
    },
  ];

  const rides = [
    {
      id: 'ride-1',
      authorId: 'maya',
      title: 'Chuckanut Cedar Switchbacks & Ridge Loop',
      description:
        'Crisp morning climb up the fir canopy before dropping through tacky loamy berms. Zero mud on the lower section today.',
      rideType: 'mtb',
      difficulty: 'Intermediate',
      distanceMiles: 14.6,
      elevationGainFt: 1840,
      durationMin: 98,
      airTimeSec: 6.4,
      privacy: 'public',
      elevationProfile: buildElevationProfile(1840, 1),
      location: {
        name: 'Cedar Crest Trailhead, Bellingham',
        region: 'bellingham',
        lat: 48.7385,
        lng: -122.4632,
        route: densifyTrailRoute(
          [
            { lat: 48.7385, lng: -122.4632 },
            { lat: 48.744, lng: -122.451 },
            { lat: 48.7515, lng: -122.4445 },
            { lat: 48.7465, lng: -122.458 },
            { lat: 48.7385, lng: -122.4632 },
          ],
          11,
          true
        ),
      },
      media: [
        {
          id: 'm-1',
          kind: 'artwork',
          artTheme: 'pine_singletrack',
          caption: 'Morning mist through the Douglas fir switchbacks',
        },
        {
          id: 'm-2',
          kind: 'artwork',
          artTheme: 'mountain_ridge',
          caption: 'View from the upper cedar overlook',
        },
      ],
      kudos: ['alex', 'samira'],
      comments: [
        {
          id: 'c-1',
          authorId: 'alex',
          text: 'That upper overlook is unbeatable. Glad the lower berms dried out!',
          createdAt: iso(-4),
        },
      ],
      createdAt: iso(-6),
    },
    {
      id: 'ride-2',
      authorId: 'devon',
      title: 'Red Mesa Rim & Canyon Drop',
      description:
        'Took the dual-sport out at sunrise before the desert heat kicked in. Deep canyon wash and clean sandstone shelves all the way to the rim.',
      rideType: 'offroad',
      difficulty: 'Advanced',
      distanceMiles: 28.4,
      elevationGainFt: 2420,
      durationMin: 135,
      airTimeSec: 11.2,
      privacy: 'public',
      elevationProfile: buildElevationProfile(2420, 2),
      location: {
        name: 'Red Mesa Rim OHV Sector, Moab',
        region: 'moab',
        lat: 38.589,
        lng: -109.521,
        route: densifyTrailRoute(
          [
            { lat: 38.589, lng: -109.521 },
            { lat: 38.597, lng: -109.506 },
            { lat: 38.604, lng: -109.514 },
            { lat: 38.595, lng: -109.532 },
            { lat: 38.589, lng: -109.521 },
          ],
          22,
          true
        ),
      },
      media: [
        {
          id: 'm-3',
          kind: 'artwork',
          artTheme: 'red_rock_canyon',
          caption: 'Sunrise light hitting the sandstone rim',
        },
      ],
      kudos: ['alex', 'maya'],
      comments: [],
      createdAt: iso(-14),
    },
    {
      id: 'ride-3',
      authorId: 'samira',
      title: 'Secret Backcountry Creek Crossing (Location Hidden)',
      description:
        'Testing out the new e-MTB suspension setup on a quiet private-access creek valley. Kept the GPS pin hidden to respect local access.',
      rideType: 'ebike',
      difficulty: 'Intermediate',
      distanceMiles: 19.2,
      elevationGainFt: 2150,
      durationMin: 82,
      airTimeSec: 4.5,
      privacy: 'hide_location',
      elevationProfile: buildElevationProfile(2150, 3),
      location: {
        name: 'Upper Creek Valley Access, Asheville',
        region: 'asheville',
        lat: 35.612,
        lng: -82.521,
        route: densifyTrailRoute(
          [
            { lat: 35.612, lng: -82.521 },
            { lat: 35.622, lng: -82.511 },
            { lat: 35.619, lng: -82.533 },
          ],
          33,
          false
        ),
      },
      media: [
        {
          id: 'm-4',
          kind: 'artwork',
          artTheme: 'coastal_dirt',
          caption: 'Creek crossing mist at mile 9',
        },
      ],
      kudos: ['maya'],
      comments: [
        {
          id: 'c-2',
          authorId: 'maya',
          text: 'Looks super lush out there!',
          createdAt: iso(-19),
        },
      ],
      createdAt: iso(-22),
    },
    {
      id: 'ride-4',
      authorId: 'alex',
      title: 'Slaughter Creek Gravel & Limestone Roller Loop',
      description:
        'Fast afternoon gravel spin linking smooth crushed limestone fire roads with two punchy ridge climbs.',
      rideType: 'gravel',
      difficulty: 'Beginner',
      distanceMiles: 22.8,
      elevationGainFt: 1120,
      durationMin: 88,
      airTimeSec: 0.8,
      privacy: 'public',
      elevationProfile: buildElevationProfile(1120, 4),
      location: {
        name: 'Osage Basin Gravel Loop, Bentonville',
        region: 'bentonville',
        lat: 36.3845,
        lng: -94.1912,
        route: densifyTrailRoute(
          [
            { lat: 36.3845, lng: -94.1912 },
            { lat: 36.395, lng: -94.181 },
            { lat: 36.391, lng: -94.169 },
            { lat: 36.379, lng: -94.178 },
            { lat: 36.3845, lng: -94.1912 },
          ],
          44,
          true
        ),
      },
      media: [
        {
          id: 'm-5',
          kind: 'artwork',
          artTheme: 'gravel_road',
          caption: 'Golden hour down the limestone ridge road',
        },
      ],
      kudos: ['maya', 'devon'],
      comments: [],
      createdAt: iso(-30),
    },
    {
      id: 'ride-5',
      authorId: 'alex',
      title: 'Private Conditioning Lap — Back 40 Dawn Patrol',
      description:
        'Personal interval training lap before work. Kept private for my own log.',
      rideType: 'mtb',
      difficulty: 'Intermediate',
      distanceMiles: 9.4,
      elevationGainFt: 940,
      durationMin: 46,
      airTimeSec: 5.6,
      privacy: 'private',
      elevationProfile: buildElevationProfile(940, 5),
      location: {
        name: 'Oak Hollow Spur, Bentonville',
        region: 'bentonville',
        lat: 36.365,
        lng: -94.225,
        route: densifyTrailRoute(
          [
            { lat: 36.365, lng: -94.225 },
            { lat: 36.371, lng: -94.234 },
            { lat: 36.374, lng: -94.226 },
          ],
          55,
          false
        ),
      },
      media: [
        {
          id: 'm-6',
          kind: 'artwork',
          artTheme: 'pine_singletrack',
          caption: 'First light through the oaks',
        },
      ],
      kudos: [],
      comments: [],
      createdAt: iso(-40),
    },
  ];

  const notifications = [
    {
      id: 'n-1',
      userId: 'alex',
      type: 'new_ride',
      actorId: 'maya',
      rideId: 'ride-1',
      rideTitle: 'Chuckanut Cedar Switchbacks & Ridge Loop',
      rideType: 'mtb',
      createdAt: iso(-6),
      read: false,
    },
    {
      id: 'n-2',
      userId: 'alex',
      type: 'new_ride',
      actorId: 'devon',
      rideId: 'ride-2',
      rideTitle: 'Red Mesa Rim & Canyon Drop',
      rideType: 'offroad',
      createdAt: iso(-14),
      read: false,
    },
  ];

  return { users, rides, notifications, reports: [], sessions: {}, trailStatusOverrides: {} };
}

export function sanitizeRideForViewer(ride, viewerId) {
  if (ride.privacy === 'private' && ride.authorId !== viewerId) {
    return null;
  }

  const isOwner = ride.authorId === viewerId;
  if (ride.privacy === 'hide_location' && !isOwner) {
    return {
      ...ride,
      location: null,
      locationHidden: true,
    };
  }

  return {
    ...ride,
    locationHidden: ride.privacy === 'hide_location',
  };
}

export function buildTrailGpx(trail) {
  const safeName = String(trail?.name || 'Open Berm Route')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const pts = Array.isArray(trail?.route) && trail.route.length
    ? trail.route
    : [{ lat: Number(trail?.lat) || 36.3729, lng: Number(trail?.lng) || -94.2088 }];
  const elevs = Array.isArray(trail?.elevationProfile) ? trail.elevationProfile : [];
  const trkpts = pts
    .map((pt, idx) => {
      const eleFt = elevs.length
        ? elevs[Math.min(elevs.length - 1, Math.floor((idx / Math.max(1, pts.length - 1)) * elevs.length))]
        : 1100;
      const eleMeters = (eleFt * 0.3048).toFixed(1);
      return `      <trkpt lat="${Number(pt.lat).toFixed(5)}" lon="${Number(pt.lng).toFixed(5)}"><ele>${eleMeters}</ele></trkpt>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Open Berm" xmlns="http://www.topografix.com/GPX/1/1">
  <metadata>
    <name>${safeName}</name>
  </metadata>
  <trk>
    <name>${safeName}</name>
    <trkseg>
${trkpts}
    </trkseg>
  </trk>
</gpx>
`;
}

const SECTOR_SIZE = 0.07;

const TRAIL_PREFIXES = [
  'Cedar Ridge',
  'Copper Canyon',
  'Timberline',
  'Red Butte',
  'Ironwood',
  'Granite Basin',
  'Whispering Pines',
  'Coyote Bench',
  'Silver Creek',
  'Hawk Crest',
  'Moss Hollow',
  'Highland Rim',
  'Obsidian Mesa',
  'Alder Falls',
  'Thunderhead',
  'Sagebrush Pass',
];

const TRAIL_SUFFIXES = {
  mtb: ['Singletrack', 'Flowway', 'Enduro Descent', 'Switchbacks'],
  gravel: ['Gravel Loop', 'Limestone Fire Road', 'Scenic Gravel', 'Valley Connector'],
  ebike: ['E-Trail Circuit', 'Ridge Climber', 'Canopy Loop', 'Expressway'],
  offroad: ['OHV Traverse', 'Backcountry Spur', 'Dual-Sport Loop', 'Canyon Track'],
};

const TRAIL_SURFACES = {
  mtb: ['Bermed red clay & pine needles', 'Tacky forest loam with root drops', 'Armored granite & fast rollers'],
  gravel: ['Crushed limestone & smooth hardpack', 'Rolling country gravel & forest road', 'Packed doubletrack & river gravel'],
  ebike: ['Wide armored climbs & flowing berms', 'Class 1/2/3 friendly forest circuit', 'High-traction hardpack & scenic ridge'],
  offroad: ['Sandstone ledges, desert wash & whoops', 'Two-track mountain pass & creek beds', 'Packed red clay & rocky shelf climbs'],
};

const DIRT_GRIP_LABELS = [
  'Hero dirt — tacky & fast',
  'Dry hardpack — high traction',
  'Light dust on corners',
  'Firm & freshly brushed',
];

const BEST_WINDOWS = [
  '6:30 AM – 10:30 AM',
  '7:00 AM – 11:30 AM',
  '4:00 PM – Sunset',
  'All day — dry conditions',
];

const CLOSURE_REASONS = [
  'Closed — wet mud / freeze-thaw protection',
  'Closed — downed trees & trail maintenance',
  'Closed — seasonal wildlife closure',
  'Closed — bridge repair in progress',
];

function sectorHash(a, b, c) {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b ^ 0xc2b2ae35, 0x27d4eb2f) ^ Math.imul(c + 17, 0x165667b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return h >>> 0;
}

export function generateNearbyTrails({
  lat,
  lng,
  regionLabel,
  radiusMiles = 30,
  typeFilter = 'all',
  favoriteTypes = null,
  difficultyFilter = 'all',
  statusFilter = 'all',
  statusOverrides = {},
}) {
  const centerSecLat = Math.floor(lat / SECTOR_SIZE);
  const centerSecLng = Math.floor(lng / SECTOR_SIZE);
  const sectorRadius = radiusMiles <= 8 ? 1 : radiusMiles <= 20 ? 2 : 3;
  const difficulties = ['Beginner', 'Intermediate', 'Advanced', 'Expert'];
  const allTypes = ['mtb', 'gravel', 'ebike', 'offroad'];
  const candidates = [];

  for (let dLat = -sectorRadius; dLat <= sectorRadius; dLat += 1) {
    for (let dLng = -sectorRadius; dLng <= sectorRadius; dLng += 1) {
      const sLat = centerSecLat + dLat;
      const sLng = centerSecLng + dLng;

      for (let slot = 0; slot < 2; slot += 1) {
        const h = sectorHash(sLat, sLng, slot);
        const fracLat = 0.14 + ((h & 0xff) / 255) * 0.72;
        const fracLng = 0.14 + (((h >>> 8) & 0xff) / 255) * 0.72;
        const trailLat = Number(((sLat + fracLat) * SECTOR_SIZE).toFixed(5));
        const trailLng = Number(((sLng + fracLng) * SECTOR_SIZE).toFixed(5));
        const distanceAwayMiles = Number(haversineMiles(lat, lng, trailLat, trailLng).toFixed(1));
        if (distanceAwayMiles > radiusMiles) continue;

        const primaryType = allTypes[(Math.abs(sLat + sLng * 3) + slot * 2 + (h % 4)) % 4];
        const secondaryType = primaryType === 'mtb' ? 'ebike' : primaryType === 'ebike' ? 'mtb' : primaryType === 'gravel' ? 'ebike' : 'mtb';
        const types = (h % 3 === 0) ? [primaryType] : [primaryType, secondaryType];

        const prefix = TRAIL_PREFIXES[h % TRAIL_PREFIXES.length];
        const suffixes = TRAIL_SUFFIXES[primaryType];
        const suffix = suffixes[(h >>> 4) % suffixes.length];
        const name = `${prefix} ${suffix}`;
        const difficulty = difficulties[(h >>> 12) % difficulties.length];

        const lengthMiles = Number((4.2 + ((h >>> 16) % 210) / 10).toFixed(1));
        const elevationGainFt = Math.round(420 + ((h >>> 20) % 21) * 110);
        const surfaceList = TRAIL_SURFACES[primaryType];
        const surface = surfaceList[(h >>> 6) % surfaceList.length];
        const condition = DIRT_GRIP_LABELS[(h >>> 10) % DIRT_GRIP_LABELS.length];
        const rating = Number((4.5 + ((h >>> 14) % 5) * 0.1).toFixed(1));

        // Build organic trail loop/spur waypoints inside sector
        const rScale = 0.006 + ((h >>> 18) % 6) * 0.0022;
        const angleBase = ((h >>> 22) % 360) * (Math.PI / 180);
        const isClosed = slot === 0 || h % 2 === 0;
        const waypoints = [];
        const vertexCount = isClosed ? 4 : 3;
        waypoints.push({ lat: trailLat, lng: trailLng });
        for (let v = 1; v <= vertexCount; v += 1) {
          const ang = angleBase + (v * (isClosed ? Math.PI * 1.65 : Math.PI * 0.85)) / vertexCount;
          const rad = rScale * (0.75 + ((h >>> (v * 3)) % 5) * 0.16);
          waypoints.push({
            lat: Number((trailLat + Math.sin(ang) * rad).toFixed(5)),
            lng: Number((trailLng + Math.cos(ang) * rad * 1.15).toFixed(5)),
          });
        }
        if (isClosed) waypoints.push({ lat: trailLat, lng: trailLng });

        const route = densifyTrailRoute(waypoints, (h % 50) + 1, isClosed);

        // Premium weather & grade breakdown analytics
        const steepBase = difficulty === 'Expert' ? 42 : difficulty === 'Advanced' ? 30 : difficulty === 'Intermediate' ? 18 : 8;
        const easyBase = difficulty === 'Beginner' ? 64 : difficulty === 'Intermediate' ? 40 : difficulty === 'Advanced' ? 24 : 16;
        const steepPct = steepBase + (h % 7);
        const easyPct = easyBase + ((h >>> 3) % 7);
        const moderatePct = Math.max(5, 100 - steepPct - easyPct);

        const trailId = `sec-${sLat}_${sLng}-${slot}`;
        const defaultClosed = h % 5 === 0;
        const defaultStatus = defaultClosed ? 'closed' : 'open';
        const defaultReason = defaultClosed
          ? CLOSURE_REASONS[(h >>> 7) % CLOSURE_REASONS.length]
          : `Open — ${condition}`;
        const override = statusOverrides && statusOverrides[trailId];
        const status = override?.status === 'closed' || override?.status === 'open' ? override.status : defaultStatus;
        const statusLabel = status === 'closed' ? 'Closed' : 'Open';
        const statusReason = override?.reason || (status === defaultStatus ? defaultReason : status === 'closed' ? 'Closed — reported by rider' : `Open — ${condition}`);

        candidates.push({
          id: trailId,
          name,
          regionLabel,
          types,
          difficulty,
          lengthMiles,
          elevationGainFt,
          surface,
          condition: status === 'closed' ? statusReason : condition,
          status,
          statusLabel,
          statusReason,
          statusUpdatedAt: override?.updatedAt || null,
          rating,
          distanceAwayMiles,
          lat: trailLat,
          lng: trailLng,
          route,
          elevationProfile: buildElevationProfile(elevationGainFt, (h % 13) + 1),
          forecast: {
            tempF: 54 + ((h >>> 5) % 24),
            windMph: 3 + ((h >>> 9) % 11),
            precipChancePct: ((h >>> 11) % 4) * 5,
            dirtGrip: condition.split(' — ')[0],
            bestWindow: BEST_WINDOWS[(h >>> 13) % BEST_WINDOWS.length],
          },
          gradeBreakdown: {
            easyPct,
            moderatePct,
            steepPct,
          },
        });
      }
    }
  }

  const activeStyles = Array.isArray(favoriteTypes) && favoriteTypes.length ? favoriteTypes : allTypes;

  return candidates
    .filter((trail) => {
      if (typeFilter === 'my_style') {
        return trail.types.some((t) => activeStyles.includes(t));
      }
      if (typeFilter === 'all') return true;
      return trail.types.includes(typeFilter);
    })
    .filter((trail) =>
      difficultyFilter === 'all'
        ? true
        : trail.difficulty.toLowerCase() === difficultyFilter.toLowerCase()
    )
    .filter((trail) =>
      statusFilter === 'all' ? true : trail.status === statusFilter
    )
    .sort((a, b) => a.distanceAwayMiles - b.distanceAwayMiles)
    .slice(0, 18);
}

export function createStore(dataDir = DEFAULT_DATA_DIR) {
  const dbPath = path.join(dataDir, 'db.json');
  const uploadsDir = path.join(dataDir, 'uploads');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });

  let db;
  if (fs.existsSync(dbPath)) {
    try {
      db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    } catch {
      db = createDefaultSeed();
      fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
    }
  } else {
    db = createDefaultSeed();
    fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
  }

  function save() {
    fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
  }

  if (!db.trailStatusOverrides || typeof db.trailStatusOverrides !== 'object') {
    db.trailStatusOverrides = {};
  }
  if (!Array.isArray(db.reports)) {
    db.reports = [];
  }
  if (!db.sessions || typeof db.sessions !== 'object') {
    db.sessions = {};
  }
  for (const u of db.users || []) {
    if (!Array.isArray(u.blockedUsers)) u.blockedUsers = [];
    if (!u.email) u.email = `${u.id}@openberm.app`;
    if (!u.passwordHash || !u.passwordSalt) {
      const auth = hashPassword('openberm');
      u.passwordSalt = auth.salt;
      u.passwordHash = auth.hash;
    }
  }

  function getTrailStatusOverrides() {
    return db.trailStatusOverrides || {};
  }

  function setTrailStatus(trailId, { userId, status, reason }) {
    const user = getUser(userId);
    if (!user) throw new Error('User not found.');
    const cleanId = String(trailId || '').trim().slice(0, 120);
    if (!cleanId) throw new Error('Trail ID is required.');
    if (status !== 'open' && status !== 'closed') {
      throw new Error('Status must be open or closed.');
    }
    const cleanReason =
      String(reason || '').trim().slice(0, 160) ||
      (status === 'closed'
        ? `Closed — reported by ${user.name}`
        : `Open — reported clear by ${user.name}`);
    const record = {
      trailId: cleanId,
      status,
      reason: cleanReason,
      updatedBy: user.id,
      updatedAt: new Date().toISOString(),
    };
    db.trailStatusOverrides[cleanId] = record;
    save();
    return record;
  }

  function getUser(userId) {
    return db.users.find((u) => u.id === userId) || null;
  }

  function getPublicUsers() {
    return db.users.map((u) => {
      const userRides = db.rides.filter((r) => r.authorId === u.id);
      return {
        id: u.id,
        name: u.name,
        handle: u.handle,
        email: u.email || '',
        bio: u.bio,
        homeRegion: u.homeRegion,
        favoriteTypes: u.favoriteTypes,
        avatarColor: u.avatarColor,
        initials: u.initials,
        following: [...u.following],
        blockedUsers: [...(u.blockedUsers || [])],
        followerCount: db.users.filter((other) => other.following.includes(u.id)).length,
        progression: computeUserProgression(u, userRides),
        goals: computeUserGoalsProgress(u, userRides),
      };
    });
  }

  function getStateForUser(viewerId) {
    const viewer = getUser(viewerId) || db.users[0];
    if (!viewer) {
      return {
        currentUserId: null,
        users: [],
        rides: [],
        notifications: [],
        regions: Object.values(REGIONS),
      };
    }
    const effectiveViewerId = viewer.id;
    const blockedSet = new Set(viewer.blockedUsers || []);
    const reportedRideIds = new Set(
      (db.reports || [])
        .filter((r) => r.reporterId === effectiveViewerId && r.targetType === 'ride')
        .map((r) => r.targetId)
    );

    const rides = db.rides
      .filter((ride) => !blockedSet.has(ride.authorId) && !reportedRideIds.has(ride.id))
      .map((ride) => sanitizeRideForViewer(ride, effectiveViewerId))
      .filter(Boolean)
      .map((ride) => ({
        ...ride,
        comments: (ride.comments || []).filter((c) => !blockedSet.has(c.authorId)),
      }))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const notifications = db.notifications
      .filter((n) => n.userId === effectiveViewerId && !blockedSet.has(n.actorId))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return {
      currentUserId: effectiveViewerId,
      users: getPublicUsers(),
      rides,
      notifications,
      regions: Object.values(REGIONS),
    };
  }

  function createUser({ name, handle, bio, homeRegion, favoriteTypes, email, passwordSalt, passwordHash }) {
    const cleanName = String(name || '').trim().slice(0, 60);
    if (!cleanName) {
      throw new Error('Rider name is required.');
    }
    const rawHandle = String(handle || cleanName.toLowerCase().replace(/[^a-z0-9]/g, ''))
      .replace(/^@+/, '')
      .slice(0, 24);
    const id = `${rawHandle || 'rider'}-${crypto.randomBytes(3).toString('hex')}`;
    const words = cleanName.split(/\s+/).filter(Boolean);
    const initials = (words[0]?.[0] || 'R') + (words[1]?.[0] || words[0]?.[1] || '');
    const palette = ['#0f766e', '#15803d', '#ea580c', '#1d4ed8', '#9333ea', '#b45309'];
    const avatarColor = palette[db.users.length % palette.length];
    const auth = passwordHash && passwordSalt ? { salt: passwordSalt, hash: passwordHash } : hashPassword('openberm');

    const user = {
      id,
      name: cleanName,
      handle: `@${rawHandle || 'rider'}`,
      email: email || `${id}@openberm.app`,
      passwordSalt: auth.salt,
      passwordHash: auth.hash,
      bio: String(bio || 'Trail rider exploring new loops on Open Berm.').trim().slice(0, 200),
      homeRegion: REGIONS[homeRegion] ? homeRegion : 'bentonville',
      favoriteTypes: Array.isArray(favoriteTypes) && favoriteTypes.length
        ? favoriteTypes.filter((t) => RIDE_TYPES.includes(t))
        : ['mtb'],
      avatarColor,
      initials: initials.toUpperCase(),
      following: [],
      blockedUsers: [],
      goals: { weeklyMilesTarget: 25, weeklyRidesTarget: 3, weeklyElevationTarget: 1500 },
      createdAt: new Date().toISOString(),
    };
    db.users.push(user);
    save();
    return user;
  }

  function registerUser({ name, username, email, password, handle, bio, homeRegion, favoriteTypes }) {
    const cleanName = String(name || username || '').trim().slice(0, 60);
    if (!cleanName) {
      throw new Error('Username is required.');
    }
    let cleanEmail;
    if (email !== undefined && String(email).trim() !== '') {
      cleanEmail = String(email).trim().toLowerCase().slice(0, 120);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        throw new Error('Invalid email address.');
      }
      if (db.users.some((u) => String(u.email || '').toLowerCase() === cleanEmail)) {
        throw new Error('Email is already registered.');
      }
    } else {
      const slug = cleanName.toLowerCase().replace(/[^a-z0-9._-]+/g, '').slice(0, 40);
      if (slug.length < 2) {
        throw new Error('Username must contain at least 2 letters or numbers.');
      }
      cleanEmail = `${slug}@openberm.app`;
      if (
        db.users.some(
          (u) =>
            String(u.email || '').toLowerCase() === cleanEmail ||
            String(u.name || '').trim().toLowerCase() === cleanName.toLowerCase()
        )
      ) {
        throw new Error('Username is already registered.');
      }
    }
    const rawPassword = String(password || '');
    if (rawPassword.length < 6) {
      throw new Error('Password must be at least 6 characters.');
    }
    const auth = hashPassword(rawPassword);
    const created = createUser({
      name: cleanName,
      handle,
      bio,
      homeRegion: homeRegion || 'bentonville',
      favoriteTypes,
      email: cleanEmail,
      passwordSalt: auth.salt,
      passwordHash: auth.hash,
    });
    const token = crypto.randomBytes(24).toString('hex');
    db.sessions[token] = created.id;
    save();
    return {
      user: getPublicUsers().find((u) => u.id === created.id),
      token,
    };
  }

  function loginUser({ username, email, password }) {
    const identifier = String(email || username || '').trim().toLowerCase();
    const rawPassword = String(password || '');
    if (!identifier || !rawPassword) {
      throw new Error('Invalid credentials.');
    }
    const slug = identifier.replace(/[^a-z0-9._-]+/g, '');
    const user = db.users.find((u) => {
      const uEmail = String(u.email || '').toLowerCase();
      const uName = String(u.name || '').trim().toLowerCase();
      const uHandle = String(u.handle || '').toLowerCase().replace(/^@/, '');
      return (
        uEmail === identifier ||
        u.id.toLowerCase() === identifier ||
        uName === identifier ||
        (uHandle && uHandle === identifier.replace(/^@/, '')) ||
        (slug.length >= 2 && uEmail === `${slug}@openberm.app`)
      );
    });
    if (!user || !verifyPassword(rawPassword, user.passwordSalt, user.passwordHash)) {
      throw new Error('Invalid credentials.');
    }
    const token = crypto.randomBytes(24).toString('hex');
    db.sessions[token] = user.id;
    save();
    return {
      user: getPublicUsers().find((u) => u.id === user.id),
      token,
    };
  }

  function getUserByToken(token) {
    if (!token) return null;
    const userId = db.sessions?.[token];
    if (!userId) return null;
    return getPublicUsers().find((u) => u.id === userId) || null;
  }

  function logoutToken(token) {
    if (token && db.sessions?.[token]) {
      delete db.sessions[token];
      save();
    }
  }

  function deleteUser(userId) {
    const idx = db.users.findIndex((u) => u.id === userId);
    if (idx < 0) throw new Error('User not found.');
    db.users.splice(idx, 1);

    db.rides = db.rides.filter((r) => r.authorId !== userId);
    for (const ride of db.rides) {
      ride.kudos = (ride.kudos || []).filter((id) => id !== userId);
      ride.comments = (ride.comments || []).filter((c) => c.authorId !== userId);
    }
    for (const u of db.users) {
      u.following = (u.following || []).filter((id) => id !== userId);
      u.blockedUsers = (u.blockedUsers || []).filter((id) => id !== userId);
    }
    db.notifications = db.notifications.filter(
      (n) => n.userId !== userId && n.actorId !== userId
    );
    db.reports = (db.reports || []).filter(
      (r) => r.reporterId !== userId && !(r.targetType === 'user' && r.targetId === userId)
    );
    for (const [token, uid] of Object.entries(db.sessions || {})) {
      if (uid === userId) delete db.sessions[token];
    }
    save();
    return { deleted: true };
  }

  function reportContent({ reporterId, targetType, targetId, reason }) {
    const reporter = getUser(reporterId);
    if (!reporter) throw new Error('User not found.');
    if (!['ride', 'comment', 'user'].includes(targetType)) {
      throw new Error('Invalid report target type.');
    }
    const cleanTargetId = String(targetId || '').trim().slice(0, 120);
    if (!cleanTargetId) throw new Error('Report target ID is required.');
    const cleanReason = String(reason || 'Inappropriate content').trim().slice(0, 240);
    const report = {
      id: `rep-${crypto.randomBytes(4).toString('hex')}`,
      reporterId: reporter.id,
      targetType,
      targetId: cleanTargetId,
      reason: cleanReason,
      createdAt: new Date().toISOString(),
    };
    db.reports.unshift(report);
    save();
    return report;
  }

  function blockUser(userId, targetId) {
    const user = getUser(userId);
    const target = getUser(targetId);
    if (!user || !target) throw new Error('User not found.');
    if (user.id === target.id) throw new Error('You cannot block yourself.');
    if (!Array.isArray(user.blockedUsers)) user.blockedUsers = [];
    if (!user.blockedUsers.includes(target.id)) {
      user.blockedUsers.push(target.id);
    }
    user.following = (user.following || []).filter((id) => id !== target.id);
    target.following = (target.following || []).filter((id) => id !== user.id);
    save();
    return { blockedUsers: [...user.blockedUsers] };
  }

  function unblockUser(userId, targetId) {
    const user = getUser(userId);
    if (!user) throw new Error('User not found.');
    user.blockedUsers = (user.blockedUsers || []).filter((id) => id !== targetId);
    save();
    return { blockedUsers: [...user.blockedUsers] };
  }

  function toggleFollow(followerId, targetId) {
    const follower = getUser(followerId);
    const target = getUser(targetId);
    if (!follower || !target) {
      throw new Error('User not found.');
    }
    if (follower.id === target.id) {
      throw new Error('You cannot follow yourself.');
    }
    const idx = follower.following.indexOf(target.id);
    let followingNow = false;
    if (idx >= 0) {
      follower.following.splice(idx, 1);
    } else {
      follower.following.push(target.id);
      followingNow = true;
    }
    save();
    return { following: followingNow, targetId: target.id };
  }

  function createRide(payload) {
    const author = getUser(payload.authorId);
    if (!author) {
      throw new Error('Author not found.');
    }
    const title = String(payload.title || '').trim().slice(0, 120);
    if (!title) {
      throw new Error('Ride title is required.');
    }

    const rideType = RIDE_TYPES.includes(payload.rideType) ? payload.rideType : 'mtb';
    const privacy = PRIVACY_MODES.includes(payload.privacy) ? payload.privacy : 'public';
    const difficulty = ['Beginner', 'Intermediate', 'Advanced', 'Expert'].includes(payload.difficulty)
      ? payload.difficulty
      : 'Intermediate';

    const distanceMiles = Math.max(0.1, Math.min(500, Number(payload.distanceMiles) || 5));
    const elevationGainFt = Math.max(0, Math.min(40000, Math.round(Number(payload.elevationGainFt) || 0)));
    const durationMin = Math.max(1, Math.min(2000, Math.round(Number(payload.durationMin) || 30)));
    const airTimeSec = Number(Math.max(0, Math.min(600, Number(payload.airTimeSec) || 0)).toFixed(1));

    let location = null;
    if (payload.location && typeof payload.location === 'object') {
      const region = REGIONS[payload.location.region] ? payload.location.region : author.homeRegion || 'bentonville';
      const fallback = REGIONS[region];
      const lat = Number(Math.max(-90, Math.min(90, Number.isFinite(Number(payload.location.lat)) ? Number(payload.location.lat) : fallback.lat)).toFixed(5));
      const lng = Number(Math.max(-180, Math.min(180, Number.isFinite(Number(payload.location.lng)) ? Number(payload.location.lng) : fallback.lng)).toFixed(5));
      const rawRoute = Array.isArray(payload.location.route) && payload.location.route.length >= 2
        ? payload.location.route
        : [
            { lat, lng },
            { lat: Number((lat + 0.009).toFixed(5)), lng: Number((lng + 0.007).toFixed(5)) },
            { lat: Number((lat + 0.015).toFixed(5)), lng: Number((lng - 0.003).toFixed(5)) },
            { lat: Number((lat + 0.007).toFixed(5)), lng: Number((lng - 0.011).toFixed(5)) },
            { lat, lng },
          ];
      const route = normalizeRideRoute(rawRoute, Math.round(Math.abs(lat * 100 + lng * 10)));
      location = {
        name: String(payload.location.name || '').trim().slice(0, 120) || `${fallback.name} Trail`,
        region,
        lat,
        lng,
        route,
      };
    }

    const media = Array.isArray(payload.media)
      ? payload.media
          .filter((m) => m && (m.kind === 'image' || m.kind === 'video' || m.kind === 'artwork'))
          .slice(0, 12)
          .map((m) => ({
            id: `m-${crypto.randomBytes(4).toString('hex')}`,
            kind: m.kind,
            url: m.url ? String(m.url) : undefined,
            mimeType: m.mimeType ? String(m.mimeType) : undefined,
            artTheme: m.artTheme ? String(m.artTheme) : undefined,
            caption: String(m.caption || '').trim().slice(0, 140),
          }))
      : [];

    const ride = {
      id: `ride-${crypto.randomBytes(5).toString('hex')}`,
      authorId: author.id,
      title,
      description: String(payload.description || '').trim().slice(0, 1200),
      rideType,
      difficulty,
      distanceMiles: Number(distanceMiles.toFixed(1)),
      elevationGainFt,
      durationMin,
      airTimeSec,
      privacy,
      elevationProfile: buildElevationProfile(elevationGainFt, db.rides.length + 1),
      location,
      media,
      kudos: [],
      comments: [],
      createdAt: new Date().toISOString(),
    };

    const beforeRides = db.rides.filter((r) => r.authorId === author.id);
    const beforeProgression = computeUserProgression(author, beforeRides);

    db.rides.unshift(ride);

    const afterRides = db.rides.filter((r) => r.authorId === author.id);
    const afterProgression = computeUserProgression(author, afterRides);
    const previousCertIds = new Set(beforeProgression.certificates.map((c) => c.id));
    const newlyEarnedCertificates = afterProgression.certificates.filter(
      (c) => !previousCertIds.has(c.id)
    );

    // Notify followers if ride is not private
    if (ride.privacy !== 'private') {
      const followers = db.users.filter((u) => u.following.includes(author.id));
      for (const follower of followers) {
        db.notifications.unshift({
          id: `n-${crypto.randomBytes(4).toString('hex')}`,
          userId: follower.id,
          type: 'new_ride',
          actorId: author.id,
          rideId: ride.id,
          rideTitle: ride.title,
          rideType: ride.rideType,
          createdAt: ride.createdAt,
          read: false,
        });
      }
    }

    save();
    return {
      ride,
      progression: afterProgression,
      goals: computeUserGoalsProgress(author, afterRides),
      newlyEarnedCertificates,
    };
  }

  function updateRidePrivacy(rideId, requesterId, newPrivacy) {
    const ride = db.rides.find((r) => r.id === rideId);
    if (!ride) throw new Error('Ride not found.');
    if (ride.authorId !== requesterId) throw new Error('Forbidden');
    if (!PRIVACY_MODES.includes(newPrivacy)) throw new Error('Invalid privacy setting.');

    const wasPrivate = ride.privacy === 'private';
    ride.privacy = newPrivacy;

    // If changing from private to visible, notify followers if not already notified
    if (wasPrivate && newPrivacy !== 'private') {
      const followers = db.users.filter((u) => u.following.includes(ride.authorId));
      for (const follower of followers) {
        const exists = db.notifications.some(
          (n) => n.userId === follower.id && n.rideId === ride.id
        );
        if (!exists) {
          db.notifications.unshift({
            id: `n-${crypto.randomBytes(4).toString('hex')}`,
            userId: follower.id,
            type: 'new_ride',
            actorId: ride.authorId,
            rideId: ride.id,
            rideTitle: ride.title,
            rideType: ride.rideType,
            createdAt: new Date().toISOString(),
            read: false,
          });
        }
      }
    }

    save();
    return sanitizeRideForViewer(ride, requesterId);
  }

  function deleteRide(rideId, requesterId) {
    const idx = db.rides.findIndex((r) => r.id === rideId);
    if (idx < 0) throw new Error('Ride not found.');
    if (db.rides[idx].authorId !== requesterId) throw new Error('Forbidden');
    db.rides.splice(idx, 1);
    db.notifications = db.notifications.filter((n) => n.rideId !== rideId);
    save();
  }

  function toggleKudos(rideId, userId) {
    const ride = db.rides.find((r) => r.id === rideId);
    if (!ride) throw new Error('Ride not found.');
    if (ride.privacy === 'private' && ride.authorId !== userId) throw new Error('Forbidden');
    const idx = ride.kudos.indexOf(userId);
    if (idx >= 0) {
      ride.kudos.splice(idx, 1);
    } else {
      ride.kudos.push(userId);
    }
    save();
    return { kudos: [...ride.kudos] };
  }

  function addComment(rideId, authorId, text) {
    const ride = db.rides.find((r) => r.id === rideId);
    if (!ride) throw new Error('Ride not found.');
    if (ride.privacy === 'private' && ride.authorId !== authorId) throw new Error('Forbidden');
    const cleanText = String(text || '').trim().slice(0, 400);
    if (!cleanText) throw new Error('Comment cannot be empty.');
    const comment = {
      id: `c-${crypto.randomBytes(4).toString('hex')}`,
      authorId,
      text: cleanText,
      createdAt: new Date().toISOString(),
    };
    ride.comments.push(comment);
    save();
    return comment;
  }

  function markNotificationsRead(userId) {
    for (const n of db.notifications) {
      if (n.userId === userId) {
        n.read = true;
      }
    }
    save();
  }

  function updateUserPreferences(userId, { favoriteTypes }) {
    const user = getUser(userId);
    if (!user) throw new Error('User not found.');
    const valid = Array.isArray(favoriteTypes)
      ? favoriteTypes.filter((t) => RIDE_TYPES.includes(t))
      : [];
    if (!valid.length) {
      throw new Error('Select at least one riding style.');
    }
    user.favoriteTypes = [...new Set(valid)];
    save();
    return getPublicUsers().find((u) => u.id === user.id);
  }

  function updateUserGoals(userId, { weeklyMilesTarget, weeklyRidesTarget, weeklyElevationTarget }) {
    const user = getUser(userId);
    if (!user) throw new Error('User not found.');
    const miles = Number(weeklyMilesTarget);
    const rides = Number(weeklyRidesTarget);
    const elev = weeklyElevationTarget === undefined || weeklyElevationTarget === '' ? 0 : Number(weeklyElevationTarget);
    if (!Number.isFinite(miles) || miles < 1 || miles > 500) {
      throw new Error('Invalid weekly miles goal (must be 1 to 500 miles).');
    }
    if (!Number.isFinite(rides) || rides < 1 || rides > 21) {
      throw new Error('Invalid weekly rides goal (must be 1 to 21 rides).');
    }
    if (!Number.isFinite(elev) || elev < 0 || elev > 50000) {
      throw new Error('Invalid weekly elevation goal (must be 0 to 50,000 ft).');
    }
    user.goals = {
      weeklyMilesTarget: Number(miles.toFixed(1)),
      weeklyRidesTarget: Math.round(rides),
      weeklyElevationTarget: Math.round(elev),
    };
    save();
    return getPublicUsers().find((u) => u.id === user.id);
  }

  return {
    uploadsDir,
    getUser,
    getTrailStatusOverrides,
    setTrailStatus,
    getStateForUser,
    createUser,
    registerUser,
    loginUser,
    getUserByToken,
    logoutToken,
    deleteUser,
    reportContent,
    blockUser,
    unblockUser,
    updateUserPreferences,
    updateUserGoals,
    toggleFollow,
    createRide,
    updateRidePrivacy,
    deleteRide,
    toggleKudos,
    addComment,
    markNotificationsRead,
  };
}
