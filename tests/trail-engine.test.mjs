import assert from 'node:assert/strict';
import {
  REGIONS,
  buildTrailGpx,
  computeUserGoalsProgress,
  computeUserProgression,
  generateNearbyTrails,
  sanitizeRideForViewer,
} from '../public/trail-engine.js';

function run() {
  // 1. Trail generation + open/closed + forecast + grade splits
  const trails = generateNearbyTrails({
    lat: REGIONS.bentonville.lat,
    lng: REGIONS.bentonville.lng,
    regionLabel: REGIONS.bentonville.name,
    radiusMiles: 30,
    typeFilter: 'all',
  });
  assert.ok(trails.length >= 5);
  assert.ok(trails[0].route.length >= 2);
  assert.ok(trails[0].status === 'open' || trails[0].status === 'closed');
  assert.ok(trails[0].forecast && Number.isFinite(trails[0].forecast.tempF));
  const gb = trails[0].gradeBreakdown;
  assert.equal(gb.easyPct + gb.moderatePct + gb.steepPct, 100);

  // Override trail status
  const overridden = generateNearbyTrails({
    lat: REGIONS.bentonville.lat,
    lng: REGIONS.bentonville.lng,
    regionLabel: REGIONS.bentonville.name,
    statusOverrides: {
      [trails[0].id]: { status: 'closed', reason: 'Closed for test maintenance' },
    },
  });
  const target = overridden.find((t) => t.id === trails[0].id);
  assert.equal(target.status, 'closed');
  assert.equal(target.statusReason, 'Closed for test maintenance');

  // 2. GPX generation
  const gpx = buildTrailGpx(trails[0]);
  assert.ok(gpx.includes('<gpx') && gpx.includes('<trkpt'));

  // 3. Progression & 50-level certificate + 2 bonus levels
  const highMileageUser = {
    id: 'tester',
    name: 'Tester',
    handle: '@tester',
    goals: { weeklyMilesTarget: 20, weeklyRidesTarget: 2, weeklyElevationTarget: 1000 },
    createdAt: new Date().toISOString(),
  };
  const bigRides = [
    {
      id: 'r1',
      authorId: 'tester',
      distanceMiles: 420,
      elevationGainFt: 15000,
      airTimeSec: 9.5,
      createdAt: new Date().toISOString(),
    },
    {
      id: 'r2',
      authorId: 'tester',
      distanceMiles: 25,
      elevationGainFt: 1200,
      airTimeSec: 4.0,
      createdAt: new Date().toISOString(),
    },
  ];
  const prog = computeUserProgression(highMileageUser, bigRides);
  assert.ok(prog.level >= 52);
  assert.ok(prog.bonusLevels >= 2);
  assert.ok(prog.certificates.some((c) => c.milestoneLevel === 50));
  assert.equal(prog.lifetimeAirTimeSec, 13.5);
  assert.equal(prog.bestRideAirTimeSec, 9.5);

  // 4. Weekly goals
  const goals = computeUserGoalsProgress(highMileageUser, bigRides);
  assert.equal(goals.weeklyMilesDone, 445);
  assert.equal(goals.weeklyRidesDone, 2);
  assert.equal(goals.allWeeklyGoalsMet, true);
  assert.equal(goals.weeklyAirTimeSec, 13.5);

  // 5. Privacy sanitization
  const privRide = { id: 'p1', authorId: 'alice', privacy: 'private', location: { name: 'Secret' } };
  assert.equal(sanitizeRideForViewer(privRide, 'bob'), null);
  assert.ok(sanitizeRideForViewer(privRide, 'alice'));

  const hideLocRide = { id: 'h1', authorId: 'alice', privacy: 'hide_location', location: { name: 'Hidden Spot' } };
  const sanitizedForBob = sanitizeRideForViewer(hideLocRide, 'bob');
  assert.equal(sanitizedForBob.location, null);
  assert.equal(sanitizedForBob.locationHidden, true);

  // 6. Owner +20 free bonus levels & Open Berm Founder rank (Gavin DeMuth/OWNER)
  const ownerBaseProg = computeUserProgression({
    id: 'owner-uid',
    name: 'Gavin DeMuth/OWNER',
    handle: '@gavindemuthowner',
    createdAt: new Date().toISOString(),
  }, []);
  assert.equal(ownerBaseProg.level, 21);
  assert.equal(ownerBaseProg.bonusLevels, 20);
  assert.equal(ownerBaseProg.rankTitle, 'Open Berm Founder');

  const ownerSpacedProg = computeUserProgression({
    id: 'owner-uid-2',
    name: 'Gavin DeMuth / OWNER',
    handle: '@gavin',
    createdAt: new Date().toISOString(),
  }, []);
  assert.equal(ownerSpacedProg.level, 21);
  assert.equal(ownerSpacedProg.bonusLevels, 20);
  assert.equal(ownerSpacedProg.rankTitle, 'Open Berm Founder');

  const ownerWithRidesProg = computeUserProgression(
    {
      id: 'owner-uid',
      name: 'Gavin DeMuth/OWNER',
      handle: '@gavindemuthowner',
      createdAt: new Date().toISOString(),
    },
    [{ id: 'r-own', distanceMiles: 10, elevationGainFt: 500, createdAt: new Date().toISOString() }]
  );
  // 10 mi (100 XP) + 500 ft (20 XP) + 1 ride (40 XP) + 1 week (75 XP) = 235 XP => 2 earned steps => Lv 23
  assert.equal(ownerWithRidesProg.level, 23);
  assert.equal(ownerWithRidesProg.bonusLevels, 20);
  assert.equal(ownerWithRidesProg.rankTitle, 'Open Berm Founder');

  const regularProg = computeUserProgression({
    id: 'regular-uid',
    name: 'Regular Rider',
    handle: '@regular',
    createdAt: new Date().toISOString(),
  }, []);
  assert.equal(regularProg.level, 1);
  assert.equal(regularProg.bonusLevels, 0);

  console.log('ALL TRAIL ENGINE TESTS PASSED');
}

run();
