// Pure browser-compatible trail discovery, progression, goals, and GPX engine

export const REGIONS = {
  bentonville: { id: 'bentonville', name: 'Bentonville, AR', lat: 36.3729, lng: -94.2088 },
  sedona: { id: 'sedona', name: 'Sedona, AZ', lat: 34.8697, lng: -111.761 },
  moab: { id: 'moab', name: 'Moab, UT', lat: 38.5733, lng: -109.5498 },
  asheville: { id: 'asheville', name: 'Asheville, NC', lat: 35.5951, lng: -82.5515 },
  bellingham: { id: 'bellingham', name: 'Bellingham, WA', lat: 48.7519, lng: -122.4787 },
};

export const RIDE_TYPES = ['mtb', 'gravel', 'ebike', 'offroad'];
export const PRIVACY_MODES = ['public', 'hide_location', 'private'];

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

export function normalizeRideRoute(rawRoute, seed = 1, maxPoints = 400) {
  if (!Array.isArray(rawRoute)) return [];
  const clean = rawRoute
    .filter((pt) => pt && Number.isFinite(Number(pt.lat)) && Number.isFinite(Number(pt.lng)))
    .map((pt) => ({
      lat: Number(Math.max(-90, Math.min(90, Number(pt.lat))).toFixed(5)),
      lng: Number(Math.max(-180, Math.min(180, Number(pt.lng))).toFixed(5)),
    }));
  if (clean.length < 2) return clean;

  // Preserve real tracked GPS paths without adding synthetic waves; densify short hand-pinned routes.
  const baseRoute = clean.length >= 12 ? clean : densifyTrailRoute(clean, seed);
  if (baseRoute.length <= maxPoints) return baseRoute;

  const sampled = [];
  const step = (baseRoute.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints - 1; i += 1) {
    sampled.push(baseRoute[Math.round(i * step)]);
  }
  sampled.push(baseRoute[baseRoute.length - 1]);
  return sampled;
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
