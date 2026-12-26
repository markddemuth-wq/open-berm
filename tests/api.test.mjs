import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../server.js';

async function runTests() {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openberm-test-'));
  const { server } = createAppServer({ dataDir: tmpDataDir });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health & initial state
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);

    const stateAlex = await (await fetch(`${baseUrl}/api/state?userId=alex`)).json();
    assert.equal(stateAlex.currentUserId, 'alex');
    assert.equal(stateAlex.pricing, undefined);

    // Alex sees his own private ride, Maya does not
    assert.ok(stateAlex.rides.some((r) => r.id === 'ride-5' && r.privacy === 'private'));
    const stateMaya = await (await fetch(`${baseUrl}/api/state?userId=maya`)).json();
    assert.ok(!stateMaya.rides.some((r) => r.id === 'ride-5'));

    // Hidden location ride (ride-3 by samira) strips location for alex, keeps for samira
    const hiddenForAlex = stateAlex.rides.find((r) => r.id === 'ride-3');
    assert.ok(hiddenForAlex);
    assert.equal(hiddenForAlex.location, null);
    assert.equal(hiddenForAlex.locationHidden, true);

    const stateSamira = await (await fetch(`${baseUrl}/api/state?userId=samira`)).json();
    const hiddenForSamira = stateSamira.rides.find((r) => r.id === 'ride-3');
    assert.ok(hiddenForSamira.location);
    assert.equal(hiddenForSamira.location.name, 'Upper Creek Valley Access, Asheville');

    // 2. Binary image & video upload + Range 206 playback
    const fakePng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const imgUploadRes = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png', 'X-Filename': 'trail-shot.png' },
      body: fakePng,
    });
    assert.equal(imgUploadRes.status, 201);
    const imgUpload = await imgUploadRes.json();
    assert.equal(imgUpload.kind, 'image');
    assert.ok(imgUpload.url.startsWith('/uploads/'));

    const fakeMp4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');
    const vidUploadRes = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'video/mp4', 'X-Filename': 'berms.mp4' },
      body: fakeMp4,
    });
    assert.equal(vidUploadRes.status, 201);
    const vidUpload = await vidUploadRes.json();
    assert.equal(vidUpload.kind, 'video');

    const rangeRes = await fetch(`${baseUrl}${vidUpload.url}`, {
      headers: { Range: 'bytes=0-7' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBuf.length, 8);

    // 3. Follow & Follower Notifications + Privacy Enforcement on new rides
    // Devon creates a public ride -> Alex follows Devon -> Alex gets notification
    const pubRideRes = await fetch(`${baseUrl}/api/rides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        authorId: 'devon',
        title: 'Slickrock Ridge Test Ride',
        rideType: 'offroad',
        difficulty: 'Advanced',
        distanceMiles: 18.5,
        elevationGainFt: 1900,
        durationMin: 95,
        privacy: 'public',
        location: { name: 'Moab Rim', region: 'moab', lat: 38.57, lng: -109.55 },
        media: [imgUpload, vidUpload],
      }),
    });
    assert.equal(pubRideRes.status, 201);
    const { ride: createdPub } = await pubRideRes.json();

    // Devon creates a private ride -> Alex must NOT see it or receive notification
    const privRideRes = await fetch(`${baseUrl}/api/rides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        authorId: 'devon',
        title: 'Devon Private Secret Test',
        rideType: 'mtb',
        distanceMiles: 5,
        elevationGainFt: 300,
        durationMin: 25,
        privacy: 'private',
        location: { name: 'Secret Spot', region: 'moab', lat: 38.58, lng: -109.56 },
      }),
    });
    assert.equal(privRideRes.status, 201);
    const { ride: createdPriv } = await privRideRes.json();

    const alexFollowingFeed = await (
      await fetch(`${baseUrl}/api/rides?userId=alex&tab=following`)
    ).json();
    assert.ok(alexFollowingFeed.rides.some((r) => r.id === createdPub.id));
    assert.ok(!alexFollowingFeed.rides.some((r) => r.id === createdPriv.id));

    const alexStateAfter = await (await fetch(`${baseUrl}/api/state?userId=alex`)).json();
    assert.ok(alexStateAfter.notifications.some((n) => n.rideId === createdPub.id));
    assert.ok(!alexStateAfter.notifications.some((n) => n.rideId === createdPriv.id));

    // 4. Nearby Trails are free & unlocked for all users; subscription/payment endpoints removed
    const removedTrialRes = await fetch(`${baseUrl}/api/subscription/start-trial`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'alex' }),
    });
    assert.equal(removedTrialRes.status, 404);

    const removedPayConfigRes = await fetch(`${baseUrl}/api/payments/config`);
    assert.equal(removedPayConfigRes.status, 404);

    const trailsUnlocked = await (
      await fetch(`${baseUrl}/api/trails?userId=alex&region=bentonville`)
    ).json();
    assert.equal(trailsUnlocked.unlocked, true);
    assert.ok(trailsUnlocked.trails.length >= 5);
    assert.ok(trailsUnlocked.trails[0].route.length >= 2);

    const trailsDevon = await (
      await fetch(`${baseUrl}/api/trails?userId=devon&region=bentonville`)
    ).json();
    assert.equal(trailsDevon.unlocked, true);
    assert.ok(trailsDevon.trails.length >= 5);

    // 5. Pan-to-explore returns distinct area-specific trails + forecast + gradeBreakdown
    const sampleTrail = trailsUnlocked.trails[0];
    assert.ok(sampleTrail.forecast && Number.isFinite(sampleTrail.forecast.tempF));
    const gb = sampleTrail.gradeBreakdown;
    assert.equal(gb.easyPct + gb.moderatePct + gb.steepPct, 100);

    const pannedTrails = await (
      await fetch(`${baseUrl}/api/trails?userId=alex&lat=37.15&lng=-94.95&explore=1`)
    ).json();
    assert.equal(pannedTrails.unlocked, true);
    assert.ok(pannedTrails.trails.length >= 5);
    assert.notEqual(pannedTrails.trails[0].id, sampleTrail.id);

    // 6. Riding-style preferences + type=my_style filtering
    const prefRes = await fetch(`${baseUrl}/api/users/preferences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'alex', favoriteTypes: ['offroad'] }),
    });
    assert.equal(prefRes.status, 200);
    const { user: updatedAlex } = await prefRes.json();
    assert.deepEqual(updatedAlex.favoriteTypes, ['offroad']);

    const myStyleTrails = await (
      await fetch(`${baseUrl}/api/trails?userId=alex&region=bentonville&type=my_style`)
    ).json();
    assert.ok(myStyleTrails.trails.length >= 2);
    assert.ok(myStyleTrails.trails.every((t) => t.types.includes('offroad')));

    // 7. GPX Export is free for all users (devon and alex both get 200 XML)
    const gpxDevonRes = await fetch(`${baseUrl}/api/trails/gpx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'devon', trail: sampleTrail }),
    });
    assert.equal(gpxDevonRes.status, 200);
    assert.ok((gpxDevonRes.headers.get('content-type') || '').includes('application/gpx+xml'));
    const gpxDevonBody = await gpxDevonRes.text();
    assert.ok(gpxDevonBody.includes('<gpx') && gpxDevonBody.includes('<trkpt'));

    const gpxAlexRes = await fetch(`${baseUrl}/api/trails/gpx`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'alex', trail: sampleTrail }),
    });
    assert.equal(gpxAlexRes.status, 200);
    assert.ok((gpxAlexRes.headers.get('content-type') || '').includes('application/gpx+xml'));
    const gpxBody = await gpxAlexRes.text();
    assert.ok(gpxBody.includes('<gpx') && gpxBody.includes('<trkpt'));

    // 8. Trail Open / Closed status, filtering, and community status reporting
    assert.ok(sampleTrail.status === 'open' || sampleTrail.status === 'closed');
    assert.ok(typeof sampleTrail.statusReason === 'string' && sampleTrail.statusReason.length > 0);

    const openOnly = await (
      await fetch(`${baseUrl}/api/trails?userId=alex&region=bentonville&status=open`)
    ).json();
    assert.ok(openOnly.trails.length >= 1);
    assert.ok(openOnly.trails.every((t) => t.status === 'open'));

    const closedOnly = await (
      await fetch(`${baseUrl}/api/trails?userId=alex&region=bentonville&status=closed`)
    ).json();
    assert.ok(closedOnly.trails.every((t) => t.status === 'closed'));

    const targetTrail = openOnly.trails[0];
    const reportClosedRes = await fetch(`${baseUrl}/api/trails/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: 'alex',
        trailId: targetTrail.id,
        status: 'closed',
        reason: 'Closed — downed pine tree on ridge',
      }),
    });
    assert.equal(reportClosedRes.status, 200);

    const afterReport = await (
      await fetch(`${baseUrl}/api/trails?userId=alex&region=bentonville`)
    ).json();
    const updatedTarget = afterReport.trails.find((t) => t.id === targetTrail.id);
    assert.equal(updatedTarget.status, 'closed');
    assert.equal(updatedTarget.statusLabel, 'Closed');
    assert.equal(updatedTarget.statusReason, 'Closed — downed pine tree on ridge');

    // 9. Rider Leveling, Every-50-Levels Online Certificates & +2 Bonus Free Levels
    const stateWithProg = await (await fetch(`${baseUrl}/api/state?userId=alex`)).json();
    const alexInitial = stateWithProg.users.find((u) => u.id === 'alex');
    const mayaInitial = stateWithProg.users.find((u) => u.id === 'maya');
    assert.equal(alexInitial.progression.level, 48);
    assert.equal(alexInitial.progression.certificates.length, 0);
    assert.ok(mayaInitial.progression.level >= 52);
    assert.ok(mayaInitial.progression.certificates.some((c) => c.milestoneLevel === 50));
    assert.ok(mayaInitial.progression.bonusLevels >= 2);

    // New rider starts at Level 1 and levels up on first ride
    const { user: newbie } = await (
      await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Jordan Lee', homeRegion: 'bentonville' }),
      })
    ).json();
    const stateNewbie = await (await fetch(`${baseUrl}/api/state?userId=${newbie.id}`)).json();
    const newbieUser = stateNewbie.users.find((u) => u.id === newbie.id);
    assert.equal(newbieUser.progression.level, 1);
    assert.equal(newbieUser.progression.certificates.length, 0);

    const newbieRideRes = await (
      await fetch(`${baseUrl}/api/rides`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          authorId: newbie.id,
          title: 'First Loop',
          rideType: 'mtb',
          distanceMiles: 12,
          elevationGainFt: 1000,
          durationMin: 60,
          privacy: 'public',
        }),
      })
    ).json();
    assert.ok(newbieRideRes.progression.level > 1);
    assert.equal(newbieRideRes.progression.lifetimeMiles, 12);

    // Alex posts a 20-mile ride -> crosses Level 50, earns Certificate + 2 Bonus Levels (Level >= 52)
    const milestone50Res = await (
      await fetch(`${baseUrl}/api/rides`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          authorId: 'alex',
          title: 'Milestone 50 Ridge Push',
          rideType: 'mtb',
          distanceMiles: 20,
          elevationGainFt: 2000,
          durationMin: 110,
          privacy: 'public',
        }),
      })
    ).json();
    assert.ok(milestone50Res.progression.level >= 52);
    assert.equal(milestone50Res.progression.bonusLevels, 2);
    assert.equal(milestone50Res.newlyEarnedCertificates.length, 1);
    assert.equal(milestone50Res.newlyEarnedCertificates[0].milestoneLevel, 50);

    // Alex logs a huge multi-day epic (480 mi, 15000 ft) -> crosses Level 100, earns 2nd certificate + 4 total bonus levels
    const milestone100Res = await (
      await fetch(`${baseUrl}/api/rides`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          authorId: 'alex',
          title: 'Bikepacking Century Tour',
          rideType: 'gravel',
          distanceMiles: 480,
          elevationGainFt: 15000,
          durationMin: 1800,
          privacy: 'public',
        }),
      })
    ).json();
    assert.ok(milestone100Res.progression.level >= 102);
    assert.equal(milestone100Res.progression.bonusLevels, 4);
    assert.ok(milestone100Res.newlyEarnedCertificates.some((c) => c.milestoneLevel === 100));
    assert.equal(milestone100Res.progression.certificates.length, 2);

    // 10. Weekly Riding Goals + Phone / PWA Assets & LAN Info
    assert.ok(alexInitial.goals && Number.isFinite(alexInitial.goals.weeklyMilesTarget));

    const badGoalRes = await fetch(`${baseUrl}/api/users/goals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: newbie.id,
        weeklyMilesTarget: 0,
        weeklyRidesTarget: 3,
      }),
    });
    assert.equal(badGoalRes.status, 400);

    const setGoalRes = await fetch(`${baseUrl}/api/users/goals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: newbie.id,
        weeklyMilesTarget: 20,
        weeklyRidesTarget: 2,
        weeklyElevationTarget: 1500,
      }),
    });
    assert.equal(setGoalRes.status, 200);
    const { user: goalUser } = await setGoalRes.json();
    assert.equal(goalUser.goals.weeklyMilesTarget, 20);
    assert.equal(goalUser.goals.weeklyRidesTarget, 2);
    assert.equal(goalUser.goals.weeklyMilesDone, 12);
    assert.equal(goalUser.goals.weeklyRidesDone, 1);
    assert.equal(goalUser.goals.allWeeklyGoalsMet, false);

    // Second ride this week completes all goals
    const goalCompleteRes = await (
      await fetch(`${baseUrl}/api/rides`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          authorId: newbie.id,
          title: 'Goal Crusher Loop',
          rideType: 'gravel',
          distanceMiles: 10,
          elevationGainFt: 700,
          durationMin: 48,
          airTimeSec: 7.5,
          privacy: 'public',
        }),
      })
    ).json();
    assert.equal(goalCompleteRes.goals.weeklyMilesDone, 22);
    assert.equal(goalCompleteRes.goals.weeklyRidesDone, 2);
    assert.equal(goalCompleteRes.goals.allWeeklyGoalsMet, true);
    assert.equal(goalCompleteRes.ride.airTimeSec, 7.5);
    assert.equal(goalCompleteRes.goals.weeklyAirTimeSec, 7.5);
    assert.equal(goalCompleteRes.progression.lifetimeAirTimeSec, 7.5);
    assert.equal(goalCompleteRes.progression.bestRideAirTimeSec, 7.5);
    assert.ok(alexInitial.progression.lifetimeAirTimeSec > 0);
    assert.ok(alexInitial.goals.weeklyAirTimeSec > 0);

    const netRes = await fetch(`${baseUrl}/api/network-info`);
    assert.equal(netRes.status, 200);
    const netInfo = await netRes.json();
    assert.ok(Array.isArray(netInfo.lanUrls));

    const manifestRes = await fetch(`${baseUrl}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.name, 'Open Berm');

    const iconRes = await fetch(`${baseUrl}/icon.svg`);
    assert.equal(iconRes.status, 200);

    // 11. App Store & Google Play Store compliance: Auth, Reporting, Blocking, Account Deletion, Legal Pages, CORS
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Store Reviewer',
        email: 'reviewer@example.com',
        password: 'password123',
        handle: '@reviewer',
        homeRegion: 'bentonville',
      }),
    });
    assert.equal(regRes.status, 201);
    const { user: regUser, token: regToken } = await regRes.json();
    assert.ok(regUser.id);
    assert.ok(regToken);
    assert.equal(regUser.passwordHash, undefined);
    assert.equal(regUser.passwordSalt, undefined);

    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${regToken}` },
    });
    assert.equal(meRes.status, 200);
    const { user: meUser } = await meRes.json();
    assert.equal(meUser.id, regUser.id);

    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${regToken}` },
    });
    assert.equal(logoutRes.status, 200);

    const meAfterLogout = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${regToken}` },
    });
    assert.equal(meAfterLogout.status, 401);

    // Demo login works for App Store review credentials
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'alex@openberm.app', password: 'openberm' }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    assert.equal(loginData.user.id, 'alex');
    assert.ok(loginData.token);

    // Post a ride as regUser, report it as alex, then block/unblock regUser
    const { ride: reviewerRide } = await (
      await fetch(`${baseUrl}/api/rides`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          authorId: regUser.id,
          title: 'Test Reviewer Trail',
          rideType: 'mtb',
          distanceMiles: 4.5,
          elevationGainFt: 300,
          durationMin: 25,
          privacy: 'public',
        }),
      })
    ).json();

    const reportRes = await fetch(`${baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reporterId: 'alex',
        targetType: 'ride',
        targetId: reviewerRide.id,
        reason: 'Test report',
      }),
    });
    assert.equal(reportRes.status, 201);

    const stateAfterReport = await (await fetch(`${baseUrl}/api/state?userId=alex`)).json();
    assert.ok(!stateAfterReport.rides.some((r) => r.id === reviewerRide.id));

    // Create a second ride as regUser so we test author blocking & unblocking
    const { ride: reviewerRide2 } = await (
      await fetch(`${baseUrl}/api/rides`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          authorId: regUser.id,
          title: 'Second Reviewer Trail',
          rideType: 'gravel',
          distanceMiles: 6.2,
          elevationGainFt: 450,
          durationMin: 35,
          privacy: 'public',
        }),
      })
    ).json();

    const blockRes = await fetch(`${baseUrl}/api/users/block`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'alex', targetId: regUser.id }),
    });
    assert.equal(blockRes.status, 200);
    const stateAfterBlock = await (await fetch(`${baseUrl}/api/state?userId=alex`)).json();
    assert.ok(!stateAfterBlock.rides.some((r) => r.authorId === regUser.id));

    const unblockRes = await fetch(`${baseUrl}/api/users/unblock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'alex', targetId: regUser.id }),
    });
    assert.equal(unblockRes.status, 200);
    const stateAfterUnblock = await (await fetch(`${baseUrl}/api/state?userId=alex`)).json();
    assert.ok(stateAfterUnblock.rides.some((r) => r.id === reviewerRide2.id));

    // Delete account removes user and their rides
    const deleteUserRes = await fetch(`${baseUrl}/api/users/${encodeURIComponent(regUser.id)}`, {
      method: 'DELETE',
    });
    assert.equal(deleteUserRes.status, 200);
    const stateAfterDelete = await (await fetch(`${baseUrl}/api/state?userId=alex`)).json();
    assert.ok(!stateAfterDelete.users.some((u) => u.id === regUser.id));
    assert.ok(!stateAfterDelete.rides.some((r) => r.id === reviewerRide2.id));

    // Username-only registration & sign-in (without email/handle/region)
    const simpleRegRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Trail Simple', password: 'password123' }),
    });
    assert.equal(simpleRegRes.status, 201);
    const { user: simpleUser } = await simpleRegRes.json();
    assert.equal(simpleUser.name, 'Trail Simple');

    const simpleLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Trail Simple', password: 'password123' }),
    });
    assert.equal(simpleLoginRes.status, 200);
    const simpleLoginData = await simpleLoginRes.json();
    assert.equal(simpleLoginData.user.id, simpleUser.id);

    const delSimpleRes = await fetch(`${baseUrl}/api/users/${encodeURIComponent(simpleUser.id)}`, {
      method: 'DELETE',
    });
    assert.equal(delSimpleRes.status, 200);

    // Legal/support pages, 1024px PNG icon, and Capacitor CORS preflight
    for (const staticPath of ['/privacy.html', '/terms.html', '/support.html', '/icons/icon-1024.png']) {
      const staticRes = await fetch(`${baseUrl}${staticPath}`);
      assert.equal(staticRes.status, 200, `${staticPath} should return 200`);
    }

    const corsRes = await fetch(`${baseUrl}/api/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'capacitor://localhost' },
    });
    assert.equal(corsRes.status, 204);
    assert.equal(corsRes.headers.get('access-control-allow-origin'), 'capacitor://localhost');

    console.log('ALL API TESTS PASSED');
  } finally {
    server.close();
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
