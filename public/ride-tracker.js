// Pure browser & test compatible live GPS ride telemetry engine

import { REGIONS, haversineMiles } from './trail-engine.js?v=20261211v';

const TYPE_TITLES = {
  mtb: 'MTB',
  gravel: 'Gravel',
  ebike: 'E-Bike',
  offroad: 'Off-Road',
};

export function createTrackerSession({ rideType = 'mtb', mode = 'gps', startedAtMs = Date.now() } = {}) {
  return {
    status: 'idle',
    rideType,
    mode,
    startedAtMs,
    elapsedMs: 0,
    lastResumeMs: null,
    points: [],
    distanceMiles: 0,
    elevationGainFt: 0,
    gpsElevationGainFt: 0,
    demElevationGainFt: null,
    validGpsAltCount: 0,
    altSource: 'gps',
    lastAltitudeFt: null,
    currentSpeedMph: 0,
    maxSpeedMph: 0,
    airTimeSec: 0,
    jumpCount: 0,
    hardHitCount: 0,
    speedWindow: [],
    pendingRelock: null,
    lastAccuracyMeters: null,
    lastMoveTimestampMs: null,
  };
}

export function applyAltitudeReading(
  session,
  { altitudeMeters = null, altitudeAccuracyMeters = null, maxStepFt = 250 } = {}
) {
  if (altitudeMeters === null || altitudeMeters === undefined || !Number.isFinite(Number(altitudeMeters))) {
    return false;
  }
  const altMetersNum = Number(altitudeMeters);
  if (altMetersNum === 0 && (altitudeAccuracyMeters === null || altitudeAccuracyMeters === undefined)) {
    return false;
  }
  if (
    altitudeAccuracyMeters !== null &&
    altitudeAccuracyMeters !== undefined &&
    Number.isFinite(Number(altitudeAccuracyMeters)) &&
    Number(altitudeAccuracyMeters) > 35
  ) {
    return false;
  }

  const altFt = altMetersNum * 3.28084;
  session.validGpsAltCount = (Number(session.validGpsAltCount) || 0) + 1;

  if (session.lastAltitudeFt === null || session.lastAltitudeFt === undefined) {
    session.lastAltitudeFt = altFt;
    return true;
  }

  const deltaFt = altFt - session.lastAltitudeFt;
  if (Math.abs(deltaFt) > maxStepFt) {
    return false;
  }

  const prevGpsElev = Number(session.gpsElevationGainFt ?? session.elevationGainFt) || 0;
  if (deltaFt >= 5) {
    session.gpsElevationGainFt = Number((prevGpsElev + deltaFt).toFixed(1));
    session.lastAltitudeFt = altFt;
  } else if (deltaFt <= -5) {
    session.lastAltitudeFt = altFt;
  }

  if (session.altSource !== 'dem') {
    session.elevationGainFt = Number((Number(session.gpsElevationGainFt ?? session.elevationGainFt) || 0).toFixed(1));
  }
  return true;
}

export function sampleRoutePoints(points = [], maxPoints = 80) {
  if (!Array.isArray(points)) return [];
  const clean = points
    .filter((p) => p && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
    .map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }));
  if (clean.length <= maxPoints || maxPoints < 2) return clean;

  const sampled = [];
  const step = (clean.length - 1) / (maxPoints - 1);
  for (let i = 0; i < maxPoints - 1; i += 1) {
    sampled.push(clean[Math.round(i * step)]);
  }
  sampled.push(clean[clean.length - 1]);
  return sampled;
}

export function computeElevationGainFromProfileFt(elevationsFt = [], thresholdFt = 5) {
  if (!Array.isArray(elevationsFt)) return 0;
  const vals = elevationsFt.map(Number).filter(Number.isFinite);
  if (vals.length < 2) return 0;

  let totalGain = 0;
  let anchor = vals[0];
  for (let i = 1; i < vals.length; i += 1) {
    const delta = vals[i] - anchor;
    if (delta >= thresholdFt) {
      totalGain += delta;
      anchor = vals[i];
    } else if (delta <= -thresholdFt) {
      anchor = vals[i];
    }
  }
  return Math.max(0, Math.round(totalGain));
}

export function applyDemElevationToSession(session, elevationsMeters = []) {
  if (!Array.isArray(elevationsMeters)) return null;
  const elevationsFt = elevationsMeters
    .filter((m) => m !== null && m !== undefined && Number.isFinite(Number(m)))
    .map((m) => Number(m) * 3.28084);
  if (elevationsFt.length < 2) return null;

  const gainFt = computeElevationGainFromProfileFt(elevationsFt, 5);
  session.demElevationGainFt = gainFt;
  session.altSource = 'dem';
  session.elevationGainFt = gainFt;
  return gainFt;
}

export function appendGpsPoint(
  session,
  {
    lat,
    lng,
    altitudeMeters = null,
    altitudeAccuracyMeters = null,
    accuracyMeters = 10,
    speedMps = null,
    timestampMs = Date.now(),
  } = {}
) {
  const cleanLat = Number(lat);
  const cleanLng = Number(lng);
  if (!Number.isFinite(cleanLat) || !Number.isFinite(cleanLng) || Math.abs(cleanLat) > 90 || Math.abs(cleanLng) > 180) {
    return { accepted: false, reason: 'invalid_coords', segMiles: 0 };
  }

  const acc = Number.isFinite(Number(accuracyMeters)) && Number(accuracyMeters) > 0 ? Number(accuracyMeters) : 15;
  session.lastAccuracyMeters = Math.round(acc);

  // Reject coarse cell/Wi-Fi fixes so standing still never triggers a giant teleport spike on lock.
  if (session.points.length === 0 && acc > 35) {
    return { accepted: false, reason: 'low_accuracy', segMiles: 0 };
  }
  if (session.points.length > 0 && acc > 45) {
    return { accepted: false, reason: 'low_accuracy', segMiles: 0 };
  }

  const hasChipSpeed =
    speedMps !== null && speedMps !== undefined && Number.isFinite(Number(speedMps)) && Number(speedMps) >= 0;
  const chipMph = hasChipSpeed ? Number(speedMps) * 2.23693629 : null;
  const maxPlausibleMph = session.rideType === 'offroad' ? 68 : 48;
  if (!Array.isArray(session.speedWindow)) session.speedWindow = [];

  let segMiles = 0;
  let relocked = false;
  if (session.points.length > 0) {
    const prev = session.points[session.points.length - 1];
    if (timestampMs <= (prev.t || 0)) {
      return { accepted: false, reason: 'stale_timestamp', segMiles: 0 };
    }
    const dtSec = (timestampMs - prev.t) / 1000;
    segMiles = haversineMiles(prev.lat, prev.lng, cleanLat, cleanLng);
    const segMeters = segMiles * 1609.344;
    const prevAcc = Number.isFinite(Number(prev.acc)) ? Number(prev.acc) : 10;
    const minMoveMeters = Math.max(6.5, Math.min(28, (prevAcc + acc) * 0.55));

    // Accuracy-aware + Doppler stationary filter: prevents wandering dots from inflating miles or speed.
    if (segMeters < minMoveMeters || (hasChipSpeed && chipMph < 0.8 && segMeters < Math.max(18, prevAcc + acc))) {
      if (hasChipSpeed && chipMph < 1.0) {
        session.currentSpeedMph = 0;
      }
      return { accepted: false, reason: 'stationary_jitter', segMiles: 0 };
    }

    if (dtSec < 0.6 && !hasChipSpeed) {
      return { accepted: false, reason: 'stationary_jitter', segMiles: 0 };
    }

    const impliedMph = (segMiles / dtSec) * 3600;
    if (impliedMph > maxPlausibleMph) {
      const pending = session.pendingRelock;
      if (pending && timestampMs > pending.t) {
        const relockDt = (timestampMs - pending.t) / 1000;
        const relockMiles = haversineMiles(pending.lat, pending.lng, cleanLat, cleanLng);
        const relockMph = relockDt > 0 ? (relockMiles / relockDt) * 3600 : 999;
        if (relockDt >= 1.0 && relockMph <= maxPlausibleMph) {
          // Two consecutive realistic fixes after a GPS gap: re-anchor cleanly without adding fake miles or spike speed.
          session.pendingRelock = null;
          session.speedWindow = [];
          session.currentSpeedMph = hasChipSpeed && chipMph <= maxPlausibleMph ? Number(chipMph.toFixed(1)) : 0;
          session.lastMoveTimestampMs = timestampMs;
          applyAltitudeReading(session, { altitudeMeters, altitudeAccuracyMeters, maxStepFt: 1500 });
          session.points.push({
            lat: Number(cleanLat.toFixed(5)),
            lng: Number(cleanLng.toFixed(5)),
            t: timestampMs,
            acc: Math.round(acc),
          });
          return { accepted: true, segMiles: 0, relocked: true };
        }
      }
      session.pendingRelock = { lat: cleanLat, lng: cleanLng, t: timestampMs, acc };
      return { accepted: false, reason: 'speed_spike', segMiles: 0 };
    }
    session.pendingRelock = null;

    let rawSpeedMph;
    if (hasChipSpeed && acc <= 30 && chipMph <= maxPlausibleMph) {
      rawSpeedMph = chipMph;
    } else if (dtSec >= 1.0 && segMeters >= Math.max(8, (prevAcc + acc) * 0.65)) {
      rawSpeedMph = Math.min(maxPlausibleMph, impliedMph);
    } else {
      rawSpeedMph = session.currentSpeedMph || 0;
    }

    session.distanceMiles = Number((session.distanceMiles + segMiles).toFixed(4));
    session.currentSpeedMph = Number(rawSpeedMph.toFixed(1));
    session.lastMoveTimestampMs = timestampMs;
    session.speedWindow.push(rawSpeedMph);
    if (session.speedWindow.length > 3) session.speedWindow.shift();

    // Require 2 consecutive moving readings (or a 5s+ sustained segment) to raise Top Speed.
    let confirmedSpeed = 0;
    if (dtSec >= 5 && segMeters >= 25 && rawSpeedMph >= 1.5) {
      confirmedSpeed = rawSpeedMph;
    } else if (session.speedWindow.length >= 2) {
      confirmedSpeed = Math.min(
        session.speedWindow[session.speedWindow.length - 1],
        session.speedWindow[session.speedWindow.length - 2]
      );
    }
    if (confirmedSpeed >= 1.5 && confirmedSpeed > session.maxSpeedMph) {
      session.maxSpeedMph = Number(confirmedSpeed.toFixed(1));
    }
  } else {
    session.lastMoveTimestampMs = timestampMs;
  }

  applyAltitudeReading(session, { altitudeMeters, altitudeAccuracyMeters, maxStepFt: 250 });

  session.points.push({
    lat: Number(cleanLat.toFixed(5)),
    lng: Number(cleanLng.toFixed(5)),
    t: timestampMs,
    acc: Math.round(acc),
  });

  // Cap point list for lightweight map rendering & Firestore payload size
  if (session.points.length > 600) {
    const compacted = [];
    for (let i = 0; i < session.points.length; i += 2) {
      compacted.push(session.points[i]);
    }
    const lastPt = session.points[session.points.length - 1];
    if (compacted[compacted.length - 1] !== lastPt) compacted.push(lastPt);
    session.points = compacted;
  }

  return { accepted: true, segMiles: Number(segMiles.toFixed(4)), relocked };
}

export function decayIdleSpeed(session, nowMs = Date.now()) {
  if (
    session?.status === 'recording' &&
    session?.lastMoveTimestampMs &&
    nowMs - session.lastMoveTimestampMs > 6000 &&
    session.currentSpeedMph > 0
  ) {
    session.currentSpeedMph = 0;
    return true;
  }
  return false;
}

export function recordAirTimeBurst(session, seconds) {
  const clamped = Math.max(0.2, Math.min(15, Number(seconds) || 0));
  session.airTimeSec = Number((session.airTimeSec + clamped).toFixed(1));
  session.jumpCount += 1;
  return session.airTimeSec;
}

export function createJumpDetector() {
  return {
    hasSample: false,
    smoothedG: 9.81,
    inAir: false,
    airStartMs: 0,
    belowTakeoffMs: 0,
    minG: 9.81,
    flightSampleCount: 0,
    flightSumG: 0,
    flightLowGCount: 0,
    lastLowGMs: 0,
    pendingLanding: null,
    lastJumpConfirmedMs: 0,
    lastHardHitMs: 0,
    lastSampleMs: 0,
  };
}

export function processAccelSample(detector, sample = {}) {
  const rawG = Number.isFinite(Number(sample?.gForce))
    ? Number(sample.gForce)
    : Math.hypot(Number(sample?.x) || 0, Number(sample?.y) || 0, Number(sample?.z) || 0);
  const ts = Number(sample?.timestampMs) || Date.now();

  if (!detector || !Number.isFinite(rawG)) {
    return { jumpSeconds: 0, hardHit: false, inAir: false, gForce: 9.81 };
  }
  if (detector.lastSampleMs > 0 && ts <= detector.lastSampleMs) {
    return { jumpSeconds: 0, hardHit: false, inAir: detector.inAir, gForce: rawG };
  }

  if (detector.lastSampleMs > 0 && ts - detector.lastSampleMs > 500) {
    detector.inAir = false;
    detector.airStartMs = 0;
    detector.belowTakeoffMs = 0;
    detector.flightSampleCount = 0;
    detector.flightSumG = 0;
    detector.flightLowGCount = 0;
    detector.pendingLanding = null;
    detector.smoothedG = rawG;
    detector.hasSample = false;
  }

  const smoothedG = detector.hasSample ? detector.smoothedG * 0.55 + rawG * 0.45 : rawG;
  detector.smoothedG = smoothedG;
  detector.hasSample = true;
  detector.lastSampleMs = ts;

  let hardHit = false;
  if (rawG > 21.0 && ts - detector.lastHardHitMs > 1500) {
    detector.lastHardHitMs = ts;
    hardHit = true;
  }

  let jumpSeconds = 0;

  if (detector.pendingLanding) {
    const pending = detector.pendingLanding;
    pending.peakLandingG = Math.max(pending.peakLandingG, rawG);
    const shortOrMedOk = pending.airDurationMs < 550 && pending.peakLandingG >= 14.5;
    const bigJumpOk =
      pending.airDurationMs >= 550 &&
      (pending.peakLandingG >= 13.0 ||
        (pending.meanG <= 4.0 && pending.minG <= 2.8 && pending.peakLandingG >= 11.0));

    if (shortOrMedOk || bigJumpOk) {
      jumpSeconds = Number(Math.max(0.3, Math.min(3.5, pending.airDurationMs / 1000)).toFixed(1));
      detector.lastJumpConfirmedMs = ts;
      detector.pendingLanding = null;
    } else if (ts - pending.exitMs >= 180) {
      detector.pendingLanding = null;
    }
    return { jumpSeconds, hardHit, inAir: false, gForce: rawG };
  }

  if (!detector.inAir) {
    if (rawG < 7.2 && !detector.belowTakeoffMs) {
      detector.belowTakeoffMs = ts;
    } else if (rawG >= 8.2) {
      detector.belowTakeoffMs = 0;
    }

    if ((smoothedG <= 4.6 || rawG <= 3.8) && ts - detector.lastJumpConfirmedMs >= 1100) {
      detector.inAir = true;
      detector.airStartMs =
        detector.belowTakeoffMs && ts - detector.belowTakeoffMs <= 45 ? detector.belowTakeoffMs : ts;
      detector.minG = rawG;
      detector.flightSampleCount = 1;
      detector.flightSumG = rawG;
      detector.flightLowGCount = rawG < 5.5 ? 1 : 0;
      detector.lastLowGMs = ts;
    }
  } else {
    const elapsedAir = ts - detector.airStartMs;
    if (elapsedAir > 3500) {
      detector.inAir = false;
      detector.belowTakeoffMs = 0;
      detector.flightSampleCount = 0;
      detector.flightSumG = 0;
      detector.flightLowGCount = 0;
    } else if (
      rawG >= 10.5 ||
      (rawG >= 6.4 && smoothedG >= 6.4 && ts - detector.lastLowGMs >= 55)
    ) {
      const exitMs = rawG >= 10.5 ? ts : detector.lastLowGMs;
      const airDurationMs = exitMs - detector.airStartMs;
      const minG = detector.minG;
      const meanG = detector.flightSampleCount > 0 ? detector.flightSumG / detector.flightSampleCount : 9.81;
      const lowGFraction =
        detector.flightSampleCount > 0 ? detector.flightLowGCount / detector.flightSampleCount : 0;

      detector.inAir = false;
      detector.belowTakeoffMs = 0;
      detector.flightSampleCount = 0;
      detector.flightSumG = 0;
      detector.flightLowGCount = 0;

      if (
        airDurationMs >= 300 &&
        airDurationMs <= 3500 &&
        detector.minG <= 3.6 &&
        meanG <= 4.8 &&
        lowGFraction >= 0.72 &&
        exitMs - detector.airStartMs >= 300
      ) {
        detector.pendingLanding = {
          airDurationMs,
          minG,
          meanG,
          exitMs,
          peakLandingG: rawG,
        };
        if (rawG >= 14.5 || (airDurationMs >= 550 && rawG >= 13.0)) {
          jumpSeconds = Number(Math.max(0.3, Math.min(3.5, airDurationMs / 1000)).toFixed(1));
          detector.lastJumpConfirmedMs = ts;
          detector.pendingLanding = null;
        }
      }
    } else {
      detector.minG = Math.min(detector.minG, rawG);
      detector.flightSampleCount += 1;
      detector.flightSumG += rawG;
      if (rawG < 5.5) detector.flightLowGCount += 1;
      if (rawG < 5.8 || smoothedG < 5.8) {
        detector.lastLowGMs = ts;
      }
    }
  }

  return { jumpSeconds, hardHit, inAir: detector.inAir, gForce: rawG };
}

export function recordHardHit(session) {
  session.hardHitCount = (Number(session?.hardHitCount) || 0) + 1;
  return session.hardHitCount;
}

export function computeAverageSpeedMph(session, nowMs = Date.now()) {
  const elapsedHours = getSessionElapsedMs(session, nowMs) / 3600000;
  const dist = Number(session?.distanceMiles) || 0;
  if (elapsedHours <= 0 || dist <= 0) return 0;
  return Number(Math.min(80, dist / elapsedHours).toFixed(1));
}

export function computeRideAggressiveness(session, nowMs = Date.now()) {
  const maxSpeed = Number(session?.maxSpeedMph) || 0;
  const avgSpeed = computeAverageSpeedMph(session, nowMs);
  const air = Number(session?.airTimeSec) || 0;
  const jumps = Number(session?.jumpCount) || 0;
  const elev = Number(session?.elevationGainFt) || 0;
  const dist = Number(session?.distanceMiles) || 0;
  const hits = Number(session?.hardHitCount) || 0;

  if (maxSpeed === 0 && avgSpeed === 0 && air === 0 && jumps === 0 && elev === 0 && hits === 0) {
    return { score: 0, label: 'Ready', color: '#64748b' };
  }

  const speedPts = Math.min(25, maxSpeed * 0.95) + Math.min(10, avgSpeed * 0.6);
  const airPts = Math.min(25, air * 4.5) + Math.min(10, jumps * 2.5);
  const elevPerMile = dist >= 0.05 ? elev / dist : elev * 2;
  const climbPts = Math.min(20, elev / 40 + Math.min(10, elevPerMile / 35));
  const hitPts = Math.min(10, hits * 2.5);
  const score = Math.round(Math.max(1, Math.min(100, speedPts + airPts + climbPts + hitPts)));

  if (score < 25) return { score, label: 'Cruising', color: '#16a34a' };
  if (score < 50) return { score, label: 'Flowing', color: '#0284c7' };
  if (score < 75) return { score, label: 'Charging', color: '#d97706' };
  if (score < 90) return { score, label: 'Rowdy', color: '#ea580c' };
  return { score, label: 'Full Send', color: '#dc2626' };
}

export function getLiveRideStats(session, nowMs = Date.now()) {
  const elapsedMs = getSessionElapsedMs(session, nowMs);
  const elapsedClock = formatElapsedClock(elapsedMs);
  const distanceMiles = Number((Number(session?.distanceMiles) || 0).toFixed(2));
  const currentSpeedMph = Number((Number(session?.currentSpeedMph) || 0).toFixed(1));
  const maxSpeedMph = Number((Number(session?.maxSpeedMph) || 0).toFixed(1));
  const avgSpeedMph = computeAverageSpeedMph(session, nowMs);
  const elevationGainFt = Math.max(0, Math.round(Number(session?.elevationGainFt) || 0));
  const airTimeSec = Number((Number(session?.airTimeSec) || 0).toFixed(1));
  const jumpCount = Number(session?.jumpCount) || 0;
  const aggressiveness = computeRideAggressiveness(session, nowMs);

  return {
    elapsedMs,
    elapsedClock,
    distanceMiles,
    currentSpeedMph,
    maxSpeedMph,
    avgSpeedMph,
    elevationGainFt,
    airTimeSec,
    jumpCount,
    aggressiveness,
  };
}

export function buildLockScreenNotificationPayload(session, nowMs = Date.now()) {
  const stats = getLiveRideStats(session, nowMs);
  const title = `Open Berm · ${stats.distanceMiles.toFixed(2)} mi · ${stats.aggressiveness.label} (${stats.aggressiveness.score}/100)`;
  const body = [
    `Miles: ${stats.distanceMiles.toFixed(2)} mi  |  Climb: +${stats.elevationGainFt.toLocaleString()} ft`,
    `Air: ${stats.airTimeSec.toFixed(1)}s (${stats.jumpCount} jumps)  |  Time: ${stats.elapsedClock}`,
    `Top: ${stats.maxSpeedMph.toFixed(1)} mph  |  Avg: ${stats.avgSpeedMph.toFixed(1)} mph`,
  ].join('\n');
  return { title, body, stats };
}

export function getSessionElapsedMs(session, nowMs = Date.now()) {
  const base = Number(session?.elapsedMs) || 0;
  if (session?.status === 'recording' && session?.lastResumeMs) {
    return base + Math.max(0, nowMs - session.lastResumeMs);
  }
  return base;
}

export function formatElapsedClock(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function buildRidePrefillFromSession(
  session,
  { regionId = 'bentonville', now = new Date() } = {}
) {
  const regionObj = REGIONS[regionId] || REGIONS.bentonville;
  const pts = Array.isArray(session?.points) ? session.points : [];
  const start = pts[0] || { lat: regionObj.lat, lng: regionObj.lng };

  const route =
    pts.length >= 2
      ? pts.map((p) => ({ lat: p.lat, lng: p.lng }))
      : [
          { lat: start.lat, lng: start.lng },
          { lat: Number((start.lat + 0.0022).toFixed(5)), lng: Number((start.lng + 0.0024).toFixed(5)) },
        ];

  const elapsedMs = getSessionElapsedMs(session, now.getTime());
  const durationMin = Math.max(1, Math.round(elapsedMs / 60000));
  const distanceMiles = Math.max(0.1, Number((session?.distanceMiles || 0).toFixed(1)));
  const elevationGainFt = Math.max(0, Math.round(session?.elevationGainFt || 0));
  const airTimeSec = Number(Math.max(0, session?.airTimeSec || 0).toFixed(1));

  const hour = now.getHours();
  const timeOfDay = hour < 11 ? 'Morning' : hour < 17 ? 'Afternoon' : 'Evening';
  const typeWord = TYPE_TITLES[session?.rideType] || 'Trail';

  const avgSpeedMph = computeAverageSpeedMph(session, now.getTime());
  const aggro = computeRideAggressiveness(session, now.getTime());

  const summaryBits = [
    `Tracked with Open Berm GPS (${formatElapsedClock(elapsedMs)} elapsed`,
    session?.maxSpeedMph > 0 ? `top speed ${session.maxSpeedMph} mph` : null,
    avgSpeedMph > 0 ? `avg speed ${avgSpeedMph} mph` : null,
    airTimeSec > 0 ? `${airTimeSec}s air time across ${session.jumpCount} jump${session.jumpCount === 1 ? '' : 's'}` : null,
    aggro.score > 0 ? `aggressiveness: ${aggro.label} ${aggro.score}/100` : null,
  ].filter(Boolean);

  return {
    title: `${timeOfDay} ${typeWord} Ride`,
    rideType: session?.rideType || 'mtb',
    difficulty: 'Intermediate',
    distanceMiles,
    elevationGainFt,
    durationMin,
    airTimeSec,
    lat: start.lat,
    lng: start.lng,
    route,
    locationName: pts.length ? `GPS Start (${start.lat.toFixed(3)}, ${start.lng.toFixed(3)})` : `${regionObj.name} Trailhead`,
    description: `${summaryBits.join(', ')}).`,
    fromTracker: true,
  };
}

export function createTrackedRideRecord(
  session,
  { regionId = 'bentonville', now = new Date() } = {}
) {
  const prefill = buildRidePrefillFromSession(session, { regionId, now });
  return {
    ...prefill,
    id: `trk-${now.getTime()}-${Math.random().toString(36).slice(2, 6)}`,
    finishedAt: now.toISOString(),
    jumpCount: session?.jumpCount || 0,
    maxSpeedMph: session?.maxSpeedMph || 0,
    pointsCount: Array.isArray(session?.points) ? session.points.length : 0,
    posted: false,
  };
}

export function sortTrackedRidesNewestFirst(rides = []) {
  return [...(Array.isArray(rides) ? rides : [])].sort(
    (a, b) => new Date(b?.finishedAt || 0).getTime() - new Date(a?.finishedAt || 0).getTime()
  );
}
