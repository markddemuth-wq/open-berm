import assert from 'node:assert/strict';
import {
  appendGpsPoint,
  applyAltitudeReading,
  sampleRoutePoints,
  computeElevationGainFromProfileFt,
  applyDemElevationToSession,
  buildRidePrefillFromSession,
  createTrackedRideRecord,
  createTrackerSession,
  formatElapsedClock,
  getSessionElapsedMs,
  recordAirTimeBurst,
  recordHardHit,
  createJumpDetector,
  processAccelSample,
  decayIdleSpeed,
  computeAverageSpeedMph,
  computeRideAggressiveness,
  getLiveRideStats,
  buildLockScreenNotificationPayload,
  sortTrackedRidesNewestFirst,
} from '../public/ride-tracker.js';
import { normalizeRideRoute } from '../public/trail-engine.js';

function run() {
  const startMs = 1700000000000;
  const session = createTrackerSession({ rideType: 'mtb', mode: 'gps', startedAtMs: startMs });
  session.status = 'recording';
  session.lastResumeMs = startMs;

  // Point 1 accepted cleanly
  const p1 = appendGpsPoint(session, {
    lat: 36.3729,
    lng: -94.2088,
    altitudeMeters: 300,
    accuracyMeters: 8,
    timestampMs: startMs,
  });
  assert.equal(p1.accepted, true);
  assert.equal(session.points.length, 1);

  // Reject low-accuracy fix (> 65m) after first point
  const badAcc = appendGpsPoint(session, {
    lat: 36.374,
    lng: -94.208,
    accuracyMeters: 120,
    timestampMs: startMs + 5000,
  });
  assert.equal(badAcc.accepted, false);
  assert.equal(badAcc.reason, 'low_accuracy');

  // Reject tiny stationary jitter (< 0.004 mi)
  const jitter = appendGpsPoint(session, {
    lat: 36.37291,
    lng: -94.20881,
    accuracyMeters: 5,
    timestampMs: startMs + 10000,
  });
  assert.equal(jitter.accepted, false);
  assert.equal(jitter.reason, 'stationary_jitter');

  // Reject impossible teleport speed spike (> 80 mph)
  const spike = appendGpsPoint(session, {
    lat: 36.42,
    lng: -94.2088,
    accuracyMeters: 10,
    timestampMs: startMs + 2000,
  });
  assert.equal(spike.accepted, false);
  assert.equal(spike.reason, 'speed_spike');

  // Valid movement + climb (+15m ~= +49 ft)
  const p2 = appendGpsPoint(session, {
    lat: 36.378,
    lng: -94.203,
    altitudeMeters: 315,
    accuracyMeters: 9,
    timestampMs: startMs + 90000, // 90 seconds later
  });
  assert.equal(p2.accepted, true);
  assert.ok(session.distanceMiles > 0.3 && session.distanceMiles < 0.7);
  assert.ok(session.elevationGainFt >= 45 && session.elevationGainFt <= 55);
  assert.ok(session.currentSpeedMph > 10 && session.currentSpeedMph < 30);

  // Small elevation jitter (< 6 ft) shouldn't inflate gain
  const beforeElev = session.elevationGainFt;
  const p3 = appendGpsPoint(session, {
    lat: 36.382,
    lng: -94.198,
    altitudeMeters: 315.8,
    accuracyMeters: 9,
    timestampMs: startMs + 180000,
  });
  assert.equal(p3.accepted, true);
  assert.equal(session.elevationGainFt, beforeElev);

  // Air time burst logging
  const totalAir = recordAirTimeBurst(session, 1.2);
  assert.equal(totalAir, 1.2);
  assert.equal(session.jumpCount, 1);
  assert.equal(recordAirTimeBurst(session, 0.7), 1.9);
  assert.equal(session.jumpCount, 2);

  // Clock & duration formatting
  assert.equal(formatElapsedClock(65000), '01:05');
  assert.equal(formatElapsedClock(3665000), '1:01:05');
  assert.equal(getSessionElapsedMs(session, startMs + 600000), 600000);

  // Build prefill for Post Ride modal
  const prefill = buildRidePrefillFromSession(session, {
    regionId: 'bentonville',
    now: new Date(startMs + 600000),
  });
  assert.equal(prefill.fromTracker, true);
  assert.equal(prefill.rideType, 'mtb');
  assert.ok(prefill.distanceMiles >= 0.5);
  assert.ok(prefill.elevationGainFt >= 45);
  assert.ok(prefill.durationMin >= 1);
  assert.equal(prefill.airTimeSec, 1.9);
  assert.equal(prefill.route.length, 3);
  assert.ok(prefill.title.includes('MTB Ride'));

  // Tracked ride records & newest-first ordering
  const olderRec = createTrackedRideRecord(session, {
    regionId: 'bentonville',
    now: new Date(startMs + 600000),
  });
  const newerRec = createTrackedRideRecord(session, {
    regionId: 'bentonville',
    now: new Date(startMs + 3600000),
  });
  assert.ok(olderRec.id.startsWith('trk-'));
  assert.equal(newerRec.posted, false);
  const sorted = sortTrackedRidesNewestFirst([olderRec, newerRec]);
  assert.equal(sorted[0].id, newerRec.id);
  assert.equal(sorted[1].id, olderRec.id);

  // 500+ point session & non-multiple-of-10 elevation gain (e.g., 27 ft)
  const longSession = createTrackerSession({ rideType: 'mtb', mode: 'gps', startedAtMs: startMs });
  longSession.status = 'recording';
  longSession.lastResumeMs = startMs;
  for (let i = 0; i < 520; i += 1) {
    appendGpsPoint(longSession, {
      lat: 36.37 + i * 0.00012,
      lng: -94.2 + (i % 5) * 0.00005,
      altitudeMeters: i === 519 ? 308.23 : 300,
      accuracyMeters: 5,
      timestampMs: startMs + i * 3000,
    });
  }
  longSession.elevationGainFt = 27;
  const longRec = createTrackedRideRecord(longSession, {
    regionId: 'bentonville',
    now: new Date(startMs + 520 * 3000),
  });
  assert.equal(longRec.pointsCount, 520);
  assert.equal(longRec.elevationGainFt, 27);
  const normalized = normalizeRideRoute(longRec.route);
  assert.ok(normalized.length <= 400);
  assert.equal(normalized[0].lat, longRec.route[0].lat);
  assert.equal(normalized[normalized.length - 1].lat, longRec.route[longRec.route.length - 1].lat);

  // Average speed, Ride Aggressiveness, Live Stats & Lock-Screen Notification Payload
  const idleSession = createTrackerSession();
  assert.equal(computeAverageSpeedMph(idleSession), 0);
  const readyAggro = computeRideAggressiveness(idleSession);
  assert.equal(readyAggro.score, 0);
  assert.equal(readyAggro.label, 'Ready');

  const cruiseSession = createTrackerSession({ startedAtMs: startMs });
  cruiseSession.elapsedMs = 3600000; // 1 hour
  cruiseSession.distanceMiles = 6;
  cruiseSession.maxSpeedMph = 10;
  assert.equal(computeAverageSpeedMph(cruiseSession), 6);
  const cruiseAggro = computeRideAggressiveness(cruiseSession);
  assert.ok(cruiseAggro.score > 0 && cruiseAggro.score < 50);
  assert.ok(['Cruising', 'Flowing'].includes(cruiseAggro.label));

  const rowdySession = createTrackerSession({ startedAtMs: startMs });
  rowdySession.elapsedMs = 1800000; // 0.5 hour
  rowdySession.distanceMiles = 10;
  rowdySession.maxSpeedMph = 29;
  rowdySession.elevationGainFt = 900;
  recordAirTimeBurst(rowdySession, 2.6);
  recordAirTimeBurst(rowdySession, 2.5);
  recordHardHit(rowdySession);
  recordHardHit(rowdySession);
  recordHardHit(rowdySession);
  assert.equal(computeAverageSpeedMph(rowdySession), 20);
  const rowdyStats = getLiveRideStats(rowdySession);
  assert.ok(rowdyStats.aggressiveness.score >= 75);
  assert.ok(['Rowdy', 'Full Send'].includes(rowdyStats.aggressiveness.label));

  const lockPayload = buildLockScreenNotificationPayload(rowdySession);
  assert.ok(lockPayload.title.includes('10.00 mi'));
  assert.ok(lockPayload.title.includes(rowdyStats.aggressiveness.label));
  assert.ok(lockPayload.body.includes('Air: 5.1s (2 jumps)'));
  assert.ok(lockPayload.body.includes('Top: 29.0 mph'));
  assert.ok(lockPayload.body.includes('Avg: 20.0 mph'));

  // 1. Stationary indoors with coarse cell fix + noisy bounce -> 0.00 mi and 0.0 mph Top Speed (no 60 mph fake spike!)
  const stillSession = createTrackerSession({ rideType: 'mtb', mode: 'gps', startedAtMs: startMs });
  stillSession.status = 'recording';
  stillSession.lastResumeMs = startMs;
  const coarseInit = appendGpsPoint(stillSession, {
    lat: 36.3700,
    lng: -94.2000,
    accuracyMeters: 150,
    timestampMs: startMs,
  });
  assert.equal(coarseInit.accepted, false);
  assert.equal(coarseInit.reason, 'low_accuracy');
  const lockStill = appendGpsPoint(stillSession, {
    lat: 36.3710,
    lng: -94.2010,
    accuracyMeters: 8,
    speedMps: 0,
    timestampMs: startMs + 2000,
  });
  assert.equal(lockStill.accepted, true);
  const indoorBounce = appendGpsPoint(stillSession, {
    lat: 36.37111, // ~12m bounce within accuracy circle
    lng: -94.2010,
    accuracyMeters: 12,
    speedMps: 0.2, // < 0.8 mph Doppler stationary
    timestampMs: startMs + 3000,
  });
  assert.equal(indoorBounce.accepted, false);
  assert.equal(indoorBounce.reason, 'stationary_jitter');
  assert.equal(stillSession.distanceMiles, 0);
  assert.equal(stillSession.maxSpeedMph, 0);

  // 2. Single-tick 44 mph glitch does NOT set maxSpeedMph; 2 consecutive realistic ticks DO confirm maxSpeedMph
  const spikeConfirmSession = createTrackerSession({ rideType: 'mtb', mode: 'gps', startedAtMs: startMs });
  spikeConfirmSession.status = 'recording';
  spikeConfirmSession.lastResumeMs = startMs;
  appendGpsPoint(spikeConfirmSession, { lat: 36.37, lng: -94.2, accuracyMeters: 5, speedMps: 0, timestampMs: startMs });
  // First move: brief 44 mph glitch
  appendGpsPoint(spikeConfirmSession, { lat: 36.37015, lng: -94.2, accuracyMeters: 5, speedMps: 19.67, timestampMs: startMs + 1200 });
  assert.equal(spikeConfirmSession.maxSpeedMph, 0);
  // Next two steady 20 mph (~8.94 m/s) ticks
  appendGpsPoint(spikeConfirmSession, { lat: 36.3703, lng: -94.2, accuracyMeters: 5, speedMps: 8.94, timestampMs: startMs + 3200 });
  appendGpsPoint(spikeConfirmSession, { lat: 36.37045, lng: -94.2, accuracyMeters: 5, speedMps: 8.94, timestampMs: startMs + 5200 });
  assert.ok(spikeConfirmSession.maxSpeedMph >= 19.5 && spikeConfirmSession.maxSpeedMph <= 20.5);

  // 3. Anti-lockout relock after GPS gap/jump re-anchors instead of discarding the rest of the ride
  const relockSession = createTrackerSession({ rideType: 'mtb', mode: 'gps', startedAtMs: startMs });
  relockSession.status = 'recording';
  appendGpsPoint(relockSession, { lat: 36.37, lng: -94.2, accuracyMeters: 6, timestampMs: startMs });
  // Signal drops and reappears 2 miles away 5s later (first fix sets pendingRelock)
  const relock1 = appendGpsPoint(relockSession, { lat: 36.4, lng: -94.2, accuracyMeters: 8, speedMps: 6.7, timestampMs: startMs + 5000 });
  assert.equal(relock1.accepted, false);
  assert.equal(relock1.reason, 'speed_spike');
  // Second realistic fix 5s later at ~15 mph re-anchors cleanly with 0 fake jump miles
  const relock2 = appendGpsPoint(relockSession, { lat: 36.4003, lng: -94.2, accuracyMeters: 8, speedMps: 6.7, timestampMs: startMs + 10000 });
  assert.equal(relock2.accepted, true);
  assert.equal(relock2.relocked, true);
  assert.equal(relockSession.distanceMiles, 0);
  // Following movement records miles cleanly from the new anchor
  const afterRelock = appendGpsPoint(relockSession, { lat: 36.4006, lng: -94.2, accuracyMeters: 8, speedMps: 6.7, timestampMs: startMs + 15000 });
  assert.equal(afterRelock.accepted, true);
  assert.ok(relockSession.distanceMiles > 0.015);

  // 4. Full 15-mile MTB simulation (no dropped miles, no 60 mph fake top speed)
  const fifteenSession = createTrackerSession({ rideType: 'mtb', mode: 'gps', startedAtMs: startMs });
  fifteenSession.status = 'recording';
  fifteenSession.lastResumeMs = startMs;
  const milesPerDegLat = 69.0;
  const targetMiles = 15.0;
  const stepMeters = 33.5; // ~15 mph over 5s (~0.020816 mi per step)
  const stepMiles = stepMeters / 1609.344;
  const steps = Math.round(targetMiles / stepMiles);
  const dLatPerStep = stepMiles / milesPerDegLat;
  for (let i = 0; i <= steps; i += 1) {
    const mph = i % 20 < 10 ? 14.0 : 18.0;
    appendGpsPoint(fifteenSession, {
      lat: 36.37 + i * dLatPerStep,
      lng: -94.2,
      accuracyMeters: 8,
      speedMps: mph / 2.23693629,
      timestampMs: startMs + i * 5000,
    });
  }
  assert.ok(fifteenSession.distanceMiles >= 14.8 && fifteenSession.distanceMiles <= 15.2, `Expected ~15 mi, got ${fifteenSession.distanceMiles}`);
  assert.ok(fifteenSession.maxSpeedMph >= 16 && fifteenSession.maxSpeedMph <= 20, `Expected ~18 mph top speed, got ${fifteenSession.maxSpeedMph}`);

  // 5. Idle speed decays cleanly to 0 after stopping > 6s
  fifteenSession.lastMoveTimestampMs = startMs + steps * 5000;
  assert.equal(decayIdleSpeed(fifteenSession, fifteenSession.lastMoveTimestampMs + 7000), true);
  assert.equal(fifteenSession.currentSpeedMph, 0);

  // 6. Elevation fixes: reject literal 0 (when altitudeAccuracy missing) & noisy (>35m) altitudeAccuracy
  const altGuardSession = createTrackerSession({ rideType: 'mtb', mode: 'gps', startedAtMs: startMs });
  assert.equal(applyAltitudeReading(altGuardSession, { altitudeMeters: 0, altitudeAccuracyMeters: null }), false);
  assert.equal(applyAltitudeReading(altGuardSession, { altitudeMeters: 400, altitudeAccuracyMeters: 80 }), false);
  assert.equal(altGuardSession.validGpsAltCount, 0);
  assert.equal(altGuardSession.lastAltitudeFt, null);

  // 7. Rolling 550+ ft climb via GPS altitude AND relocked point updates altitude cleanly
  const climbSession = createTrackerSession({ rideType: 'mtb', mode: 'gps', startedAtMs: startMs });
  for (let i = 0; i <= 60; i += 1) {
    const meters = 300 + i * 2.8; // +168 m = ~551 ft total
    appendGpsPoint(climbSession, {
      lat: 36.37 + i * 0.0002,
      lng: -94.2,
      altitudeMeters: meters,
      altitudeAccuracyMeters: 8,
      accuracyMeters: 6,
      speedMps: 5.5,
      timestampMs: startMs + i * 5000,
    });
  }
  assert.ok(climbSession.elevationGainFt >= 540 && climbSession.elevationGainFt <= 565, `Expected ~551 ft climb, got ${climbSession.elevationGainFt}`);

  // Relocked point still updates altitude!
  const relockAltSession = createTrackerSession({ rideType: 'mtb', mode: 'gps', startedAtMs: startMs });
  appendGpsPoint(relockAltSession, { lat: 36.37, lng: -94.2, altitudeMeters: 300, altitudeAccuracyMeters: 8, accuracyMeters: 6, timestampMs: startMs });
  appendGpsPoint(relockAltSession, { lat: 36.4, lng: -94.2, altitudeMeters: 310, altitudeAccuracyMeters: 8, accuracyMeters: 6, timestampMs: startMs + 5000 }); // speed_spike -> pendingRelock
  const relockAltRes = appendGpsPoint(relockAltSession, { lat: 36.4003, lng: -94.2, altitudeMeters: 350, altitudeAccuracyMeters: 8, accuracyMeters: 6, timestampMs: startMs + 10000 });
  assert.equal(relockAltRes.relocked, true);
  assert.ok(relockAltSession.elevationGainFt >= 160, `Expected relocked climb >= 160 ft, got ${relockAltSession.elevationGainFt}`);

  // 8. Terrain DEM fallback when Android returns altitude: null the entire ride (500+ ft climb)
  const nullAltSession = createTrackerSession({ rideType: 'mtb', mode: 'gps', startedAtMs: startMs });
  for (let i = 0; i <= 20; i += 1) {
    appendGpsPoint(nullAltSession, {
      lat: 36.37 + i * 0.0002,
      lng: -94.2,
      altitudeMeters: null,
      accuracyMeters: 8,
      speedMps: 6,
      timestampMs: startMs + i * 5000,
    });
  }
  assert.equal(nullAltSession.elevationGainFt, 0);
  const demMetersProfile = Array.from({ length: 21 }, (_, idx) => 300 + idx * 8.5); // +170 m ~= +558 ft
  const syncedFt = applyDemElevationToSession(nullAltSession, demMetersProfile);
  assert.ok(syncedFt >= 550 && syncedFt <= 565, `Expected ~558 ft DEM climb, got ${syncedFt}`);
  assert.equal(nullAltSession.altSource, 'dem');
  assert.equal(nullAltSession.elevationGainFt, syncedFt);

  // 9. sampleRoutePoints caps 500 points to 80 preserving first and last
  const manyPts = Array.from({ length: 500 }, (_, i) => ({ lat: 36.3 + i * 0.0001, lng: -94.2 }));
  const sampled80 = sampleRoutePoints(manyPts, 80);
  assert.equal(sampled80.length, 80);
  assert.equal(sampled80[0].lat, manyPts[0].lat);
  assert.equal(sampled80[79].lat, manyPts[499].lat);

  // 10. Calibrated 3-phase jump detector accuracy & noise immunity
  const feedTrace = (detector, trace) => {
    const jumps = [];
    let hardHits = 0;
    for (const [timestampMs, gForce] of trace) {
      const r = processAccelSample(detector, { gForce, timestampMs });
      if (r.jumpSeconds > 0) jumps.push(r.jumpSeconds);
      if (r.hardHit) hardHits += 1;
    }
    return { jumps, hardHits };
  };

  // 10a. Bumpy trail chatter (6-18 m/s^2) -> 0 false jumps
  {
    const det = createJumpDetector();
    const trace = [];
    const pattern = [9.8, 13.5, 6.2, 16.4, 7.1, 18.0, 6.5, 11.2, 8.0, 14.9];
    for (let i = 0; i < 100; i += 1) {
      trace.push([1000 + i * 20, pattern[i % pattern.length]]);
    }
    const { jumps } = feedTrace(det, trace);
    assert.equal(jumps.length, 0, `Expected 0 false jumps on bumpy trail, got ${JSON.stringify(jumps)}`);
  }

  // 10b. Walking / pedaling bounce -> 0 false jumps
  {
    const det = createJumpDetector();
    const trace = [];
    for (let i = 0; i < 80; i += 1) {
      const g = 9.81 + Math.sin(i * 0.45) * 2.8; // ~7.0 to ~12.6 m/s^2
      trace.push([2000 + i * 20, g]);
    }
    const { jumps } = feedTrace(det, trace);
    assert.equal(jumps.length, 0, `Expected 0 false jumps on pedaling bounce, got ${JSON.stringify(jumps)}`);
  }

  // 10c. Small tabletop jump (~0.38s in air, pocket phone drops to 3.0 m/s^2, 19 m/s^2 landing)
  {
    const det = createJumpDetector();
    const trace = [];
    let t = 5000;
    for (let i = 0; i < 5; i += 1) { trace.push([t, 12.0]); t += 20; } // lip compression
    trace.push([t, 6.8]); t += 20; // takeoff edge
    // 360ms flight (3.0 - 3.9 m/s^2 in pocket)
    for (let i = 0; i < 18; i += 1) {
      trace.push([t, i % 3 === 0 ? 3.0 : 3.7]);
      t += 20;
    }
    trace.push([t, 19.0]); t += 20; // landing impact
    for (let i = 0; i < 12; i += 1) { trace.push([t, 9.81]); t += 20; }
    const { jumps } = feedTrace(det, trace);
    assert.equal(jumps.length, 1, `Expected 1 small jump, got ${JSON.stringify(jumps)}`);
    assert.ok(jumps[0] >= 0.3 && jumps[0] <= 0.4, `Expected ~0.38s air time, got ${jumps[0]}`);
  }

  // 10d. Big jump (~0.80s) with 40ms mid-air whip spike (6.0 m/s^2) and 26 m/s^2 landing -> 1 single jump
  {
    const det = createJumpDetector();
    const trace = [];
    let t = 10000;
    for (let i = 0; i < 4; i += 1) { trace.push([t, 14.5]); t += 20; }
    trace.push([t, 6.8]); t += 20; // takeoff edge
    for (let i = 0; i < 16; i += 1) { trace.push([t, 2.5]); t += 20; }
    trace.push([t, 6.0]); t += 20; // 40ms whip spike
    trace.push([t, 6.0]); t += 20;
    for (let i = 0; i < 20; i += 1) { trace.push([t, 2.2]); t += 20; }
    trace.push([t, 26.0]); t += 20; // heavy landing + hard hit
    for (let i = 0; i < 15; i += 1) { trace.push([t, 9.81]); t += 20; }
    const { jumps, hardHits } = feedTrace(det, trace);
    assert.equal(jumps.length, 1, `Expected 1 big jump across mid-air whip, got ${JSON.stringify(jumps)}`);
    assert.ok(jumps[0] >= 0.7 && jumps[0] <= 0.9, `Expected ~0.8s air time, got ${jumps[0]}`);
    assert.equal(hardHits, 1);
  }

  // 10e. Smooth sloped transition landing (~0.65s float to 2.8 m/s^2, soft 11.2 m/s^2 landing)
  {
    const det = createJumpDetector();
    const trace = [];
    let t = 20000;
    for (let i = 0; i < 4; i += 1) { trace.push([t, 9.81]); t += 20; }
    trace.push([t, 6.5]); t += 20; // takeoff edge
    for (let i = 0; i < 31; i += 1) { trace.push([t, 2.8]); t += 20; }
    for (let i = 0; i < 15; i += 1) { trace.push([t, 11.2]); t += 20; } // smooth sloped landing
    const { jumps } = feedTrace(det, trace);
    assert.equal(jumps.length, 1, `Expected 1 smooth-landing jump, got ${JSON.stringify(jumps)}`);
    assert.ok(jumps[0] >= 0.6 && jumps[0] <= 0.7, `Expected ~0.65s air time, got ${jumps[0]}`);
  }

  // 10f. Double-bounce landing cooldown -> counts 1 jump, not 2
  {
    const det = createJumpDetector();
    const trace = [];
    let t = 30000;
    trace.push([t, 6.5]); t += 20;
    for (let i = 0; i < 25; i += 1) { trace.push([t, 2.6]); t += 20; }
    trace.push([t, 24.0]); t += 20; // primary landing
    // Immediate rebound within 650ms cooldown window
    for (let i = 0; i < 10; i += 1) { trace.push([t, 4.0]); t += 20; }
    trace.push([t, 16.0]); t += 20;
    for (let i = 0; i < 15; i += 1) { trace.push([t, 9.81]); t += 20; }
    const { jumps } = feedTrace(det, trace);
    assert.equal(jumps.length, 1, `Expected cooldown to prevent double count, got ${JSON.stringify(jumps)}`);
  }

  // 10g. Hard-hit detection (> 21 m/s^2) with 1.5s debounce
  {
    const det = createJumpDetector();
    const { hardHits } = feedTrace(det, [
      [40000, 9.81],
      [40100, 23.5], // hit #1
      [40500, 25.0], // inside 1.5s -> ignored
      [41700, 22.8], // > 1.5s later -> hit #2
    ]);
    assert.equal(hardHits, 2, `Expected 2 debounced hard hits, got ${hardHits}`);
  }

  // 10h. Techy rock garden / root section (100 consecutive rebound dips + rock hits) -> 0 false jumps
  {
    const det = createJumpDetector();
    const trace = [];
    let t = 50000;
    for (let cycle = 0; cycle < 100; cycle += 1) {
      const rockPeak = 16.0 + (cycle % 5) * 2.2; // 16 - 24.8 m/s^2 impact
      trace.push([t, rockPeak]); t += 20;
      trace.push([t, 12.2]); t += 20;
      // Short suspension rebound dip (80-140ms) down to 2.2-3.5 m/s^2
      const dipSamples = 4 + (cycle % 4); // 4..7 samples = 80..140ms
      for (let d = 0; d < dipSamples; d += 1) {
        trace.push([t, 2.2 + ((cycle + d) % 3) * 0.6]);
        t += 20;
      }
      trace.push([t, 11.5]); t += 20;
    }
    const { jumps } = feedTrace(det, trace);
    assert.equal(jumps.length, 0, `Expected 0 false jumps in techy rock garden, got ${JSON.stringify(jumps)}`);
  }

  // 10i. Single 180ms root drop -> 0 false jumps
  {
    const det = createJumpDetector();
    const trace = [];
    let t = 70000;
    for (let i = 0; i < 4; i += 1) { trace.push([t, 9.81]); t += 20; }
    trace.push([t, 6.8]); t += 20;
    for (let i = 0; i < 8; i += 1) { trace.push([t, 2.5]); t += 20; } // 180ms dip
    trace.push([t, 20.0]); t += 20;
    for (let i = 0; i < 12; i += 1) { trace.push([t, 9.81]); t += 20; }
    const { jumps } = feedTrace(det, trace);
    assert.equal(jumps.length, 0, `Expected 0 false jumps on 180ms root drop, got ${JSON.stringify(jumps)}`);
  }

  // 10j. Rough vibrating descent oscillating 4.0-9.5 m/s^2 for 600ms -> 0 false jumps
  {
    const det = createJumpDetector();
    const trace = [];
    let t = 80000;
    const chatter = [4.0, 9.5, 4.3, 8.9, 4.1, 9.2];
    for (let i = 0; i < 30; i += 1) {
      trace.push([t, chatter[i % chatter.length]]);
      t += 20;
    }
    trace.push([t, 15.0]); t += 20;
    for (let i = 0; i < 12; i += 1) { trace.push([t, 9.81]); t += 20; }
    const { jumps } = feedTrace(det, trace);
    assert.equal(jumps.length, 0, `Expected 0 false jumps on rough chatter descent, got ${JSON.stringify(jumps)}`);
  }

  console.log('ALL RIDE TRACKER TESTS PASSED');
}

run();
