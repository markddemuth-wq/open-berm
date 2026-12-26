// Firebase Spark Free-Tier Client Adapter for Open Berm
// Uses Firebase Auth + Cloud Firestore Standard Edition (no billing required).

import { firebaseConfig } from './firebase-config.js?v=20261211v';
import {
  REGIONS,
  RIDE_TYPES,
  PRIVACY_MODES,
  buildElevationProfile,
  buildTrailGpx,
  computeUserGoalsProgress,
  computeUserProgression,
  generateNearbyTrails,
  normalizeRideRoute,
  sanitizeRideForViewer,
} from './trail-engine.js?v=20261211v';

const SDK_VERSION = '11.6.0';
const SDK_BASE = `https://www.gstatic.com/firebasejs/${SDK_VERSION}`;

export function isFirebaseEnabled() {
  return Boolean(firebaseConfig && firebaseConfig.apiKey && firebaseConfig.projectId);
}

let sdkPromise = null;
async function getFirebase() {
  if (!isFirebaseEnabled()) {
    throw new Error('Firebase is not configured.');
  }
  if (!sdkPromise) {
    sdkPromise = (async () => {
      const [appMod, authMod, fsMod] = await Promise.all([
        import(`${SDK_BASE}/firebase-app.js`),
        import(`${SDK_BASE}/firebase-auth.js`),
        import(`${SDK_BASE}/firebase-firestore.js`),
      ]);
      const app = appMod.getApps().length
        ? appMod.getApp()
        : appMod.initializeApp(firebaseConfig);
      const auth = authMod.getAuth(app);
      const db = fsMod.getFirestore(app);
      return { app, auth, db, authMod, fsMod };
    })();
  }
  return sdkPromise;
}

async function ensureSignedInUser() {
  const { auth, authMod } = await getFirebase();
  if (auth.currentUser) return auth.currentUser;
  const user = await new Promise((resolve) => {
    const unsub = authMod.onAuthStateChanged(auth, (u) => {
      unsub();
      resolve(u);
    });
  });
  if (user) return user;
  const cred = await authMod.signInAnonymously(auth);
  return cred.user;
}

function makeAvatarMeta(name, seedStr = 'rider') {
  const words = String(name || 'Trail Rider').trim().split(/\s+/).filter(Boolean);
  const initials = ((words[0]?.[0] || 'T') + (words[1]?.[0] || words[0]?.[1] || 'R')).toUpperCase();
  const palette = ['#0f766e', '#15803d', '#ea580c', '#1d4ed8', '#9333ea', '#b45309'];
  let sum = 0;
  for (let i = 0; i < seedStr.length; i += 1) sum += seedStr.charCodeAt(i);
  return { initials, avatarColor: palette[sum % palette.length] };
}

async function ensureUserProfileDocs(fbUser, overrides = {}) {
  const { db, fsMod } = await getFirebase();
  const { doc, getDoc, setDoc } = fsMod;
  const userRef = doc(db, 'users', fbUser.uid);
  const privRef = doc(db, 'userPrivate', fbUser.uid);

  const [userSnap, privSnap] = await Promise.all([getDoc(userRef), getDoc(privRef)]);
  if (!userSnap.exists()) {
    const fallbackName = fbUser.isAnonymous
      ? 'Guest Rider'
      : fbUser.displayName || (fbUser.email ? fbUser.email.split('@')[0] : 'Trail Rider');
    const cleanName = String(overrides.name || fallbackName).trim().slice(0, 60);
    const rawHandle = String(overrides.handle || cleanName.toLowerCase().replace(/[^a-z0-9]/g, '') || 'rider')
      .replace(/^@+/, '')
      .slice(0, 24);
    const { initials, avatarColor } = makeAvatarMeta(cleanName, fbUser.uid);
    const profile = {
      id: fbUser.uid,
      name: cleanName,
      handle: `@${rawHandle}`,
      bio: String(overrides.bio || 'Exploring singletrack & open trails on Open Berm.').trim().slice(0, 200),
      homeRegion: REGIONS[overrides.homeRegion] ? overrides.homeRegion : 'bentonville',
      favoriteTypes: Array.isArray(overrides.favoriteTypes) && overrides.favoriteTypes.length
        ? overrides.favoriteTypes.filter((t) => RIDE_TYPES.includes(t))
        : ['mtb'],
      avatarColor,
      initials,
      following: [],
      goals: { weeklyMilesTarget: 25, weeklyRidesTarget: 3, weeklyElevationTarget: 1500 },
      createdAt: new Date().toISOString(),
    };
    await setDoc(userRef, profile);
  }

  if (!privSnap.exists()) {
    await setDoc(privRef, {
      email: fbUser.email || '',
      blockedUsers: [],
      reportedRideIds: [],
    });
  }
}

export async function firebaseUploadMedia(file) {
  if (!file) throw new Error('No file selected.');
  if (file.type && file.type.startsWith('video/')) {
    throw new Error('Video uploads require Blaze Cloud Storage. Photos upload 100% free on the Firebase Spark plan!');
  }
  if (!file.type || !file.type.startsWith('image/')) {
    throw new Error('Unsupported file type. Upload a JPG, PNG, WebP, or GIF image.');
  }

  const bitmapUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode image file.'));
      el.src = bitmapUrl;
    });

    const maxDim = 960;
    const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
    const w = Math.max(1, Math.round((img.width || 1) * scale));
    const h = Math.max(1, Math.round((img.height || 1) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    return {
      url: dataUrl,
      kind: 'image',
      mimeType: 'image/jpeg',
      name: String(file.name || 'photo.jpg').slice(0, 120),
    };
  } finally {
    URL.revokeObjectURL(bitmapUrl);
  }
}

export function firebaseDownloadGpx(trail) {
  const gpxText = buildTrailGpx(trail || {});
  const safeName = String(trail?.name || 'open-berm-route')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'open-berm-route';
  const blob = new Blob([gpxText], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${safeName}.gpx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function parseBody(options) {
  if (!options?.body) return {};
  if (typeof options.body === 'string') {
    try {
      return JSON.parse(options.body);
    } catch {
      return {};
    }
  }
  return options.body;
}

export async function firebaseApi(url, options = {}) {
  const { auth, db, authMod, fsMod } = await getFirebase();
  const {
    collection,
    deleteDoc,
    doc,
    getDoc,
    getDocs,
    query,
    setDoc,
    updateDoc,
    where,
  } = fsMod;

  const parsed = new URL(url, window.location.origin);
  const pathname = parsed.pathname;
  const method = String(options.method || 'GET').toUpperCase();
  const body = parseBody(options);

  if (method === 'GET' && pathname === '/api/network-info') {
    return {
      localUrl: window.location.origin,
      lanUrls: [window.location.origin],
    };
  }

  // Auth routes
  const usernameToAuthEmail = (raw) => {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean.includes('@')) return clean;
    const slug = clean.replace(/[^a-z0-9._-]+/g, '').slice(0, 40);
    if (slug.length < 2) {
      throw new Error('Username must contain at least 2 letters or numbers.');
    }
    return `${slug}@riders.openberm.app`;
  };

  if (method === 'POST' && pathname === '/api/auth/register') {
    const name = String(body.name || body.username || '').trim();
    if (!name) throw new Error('Username is required.');
    const password = String(body.password || '');
    const email = usernameToAuthEmail(body.email || body.username || name);
    let cred;
    try {
      cred = await authMod.createUserWithEmailAndPassword(auth, email, password);
    } catch (err) {
      if (err?.code === 'auth/email-already-in-use') {
        throw new Error('That username is already taken. Try another one or Sign In.');
      }
      throw err;
    }
    await authMod.updateProfile(cred.user, { displayName: name });
    await ensureUserProfileDocs(cred.user, {
      name,
      handle: body.handle,
      homeRegion: body.homeRegion || 'bentonville',
      bio: body.bio,
    });
    const token = await cred.user.getIdToken();
    const userSnap = await getDoc(doc(db, 'users', cred.user.uid));
    return { user: userSnap.data(), token };
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    const rawUser = String(body.email || body.username || '').trim();
    if (!rawUser) throw new Error('Username is required.');
    const email = usernameToAuthEmail(rawUser);
    const password = String(body.password || '');
    let cred;
    try {
      cred = await authMod.signInWithEmailAndPassword(auth, email, password);
    } catch (err) {
      if (
        err?.code === 'auth/invalid-credential' ||
        err?.code === 'auth/user-not-found' ||
        err?.code === 'auth/wrong-password'
      ) {
        throw new Error('Incorrect username or password.');
      }
      throw err;
    }
    await ensureUserProfileDocs(cred.user);
    const token = await cred.user.getIdToken();
    const userSnap = await getDoc(doc(db, 'users', cred.user.uid));
    return { user: userSnap.data(), token };
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    await authMod.signOut(auth);
    await authMod.signInAnonymously(auth);
    return { ok: true };
  }

  if (method === 'GET' && pathname === '/api/auth/me') {
    const fbUser = await ensureSignedInUser();
    await ensureUserProfileDocs(fbUser);
    const userSnap = await getDoc(doc(db, 'users', fbUser.uid));
    return { user: userSnap.data() };
  }

  // Ensure user session for all remaining operations
  const fbUser = await ensureSignedInUser();
  await ensureUserProfileDocs(fbUser);
  const uid = fbUser.uid;

  if (method === 'GET' && pathname === '/api/state') {
    const [usersSnap, publicRidesSnap, privateRidesSnap, privDocSnap, notifsSnap] = await Promise.all([
      getDocs(collection(db, 'users')),
      getDocs(query(collection(db, 'rides'), where('privacy', 'in', ['public', 'hide_location']))),
      getDocs(query(collection(db, 'rides'), where('authorId', '==', uid), where('privacy', '==', 'private'))),
      getDoc(doc(db, 'userPrivate', uid)),
      getDocs(query(collection(db, 'notifications'), where('userId', '==', uid))),
    ]);

    const privData = privDocSnap.exists() ? privDocSnap.data() : {};
    const blockedSet = new Set(privData.blockedUsers || []);
    const reportedRideIds = new Set(privData.reportedRideIds || []);

    const realUsers = usersSnap.docs.map((d) => d.data());
    const allRawUsers = [...realUsers];

    // Hydrate owner's hidden-location coords if needed
    const ownHiddenRides = [];
    const realRidesMap = new Map();
    for (const d of [...publicRidesSnap.docs, ...privateRidesSnap.docs]) {
      const r = d.data();
      realRidesMap.set(r.id, r);
      if (r.authorId === uid && r.privacy === 'hide_location' && !r.location) {
        ownHiddenRides.push(r);
      }
    }
    if (ownHiddenRides.length) {
      await Promise.all(
        ownHiddenRides.map(async (r) => {
          const locSnap = await getDoc(doc(db, 'rides', r.id, 'private', 'location')).catch(() => null);
          if (locSnap?.exists()) {
            r.location = locSnap.data().location || null;
          }
        })
      );
    }

    const allRawRides = [...realRidesMap.values()];

    const users = allRawUsers.map((u) => {
      const userRides = allRawRides.filter((r) => r.authorId === u.id);
      const isViewer = u.id === uid;
      return {
        ...u,
        email: isViewer ? privData.email || (fbUser.isAnonymous ? 'Guest Session' : fbUser.email || '') : '',
        blockedUsers: isViewer ? [...blockedSet] : [],
        isAnonymous: isViewer ? Boolean(fbUser.isAnonymous) : false,
        followerCount: realUsers.filter((other) => (other.following || []).includes(u.id)).length,
        progression: computeUserProgression(u, userRides),
        goals: computeUserGoalsProgress(u, userRides),
      };
    });

    const rides = allRawRides
      .filter((r) => !blockedSet.has(r.authorId) && !reportedRideIds.has(r.id))
      .map((r) => sanitizeRideForViewer(r, uid))
      .filter(Boolean)
      .map((r) => ({
        ...r,
        comments: (r.comments || []).filter((c) => !blockedSet.has(c.authorId)),
      }))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const notifications = notifsSnap.docs
      .map((d) => d.data())
      .filter((n) => !blockedSet.has(n.actorId))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return {
      currentUserId: uid,
      users,
      rides,
      notifications,
      regions: Object.values(REGIONS),
    };
  }

  if (method === 'GET' && pathname === '/api/trails') {
    const regionKey = parsed.searchParams.get('region') || 'bentonville';
    const regionObj = REGIONS[regionKey] || REGIONS.bentonville;
    const latParam = parsed.searchParams.get('lat');
    const lngParam = parsed.searchParams.get('lng');
    const isExplore = parsed.searchParams.get('explore') === '1';
    const lat = latParam !== null && Number.isFinite(Number(latParam)) ? Number(latParam) : regionObj.lat;
    const lng = lngParam !== null && Number.isFinite(Number(lngParam)) ? Number(lngParam) : regionObj.lng;
    const regionLabel = isExplore
      ? `Map Area (${lat.toFixed(2)}, ${lng.toFixed(2)})`
      : latParam !== null && lngParam !== null && regionKey === 'custom'
        ? 'Your Current GPS Area'
        : regionObj.name;

    const [userSnap, statusSnap] = await Promise.all([
      getDoc(doc(db, 'users', uid)),
      getDocs(collection(db, 'trailStatus')),
    ]);
    const statusOverrides = {};
    for (const d of statusSnap.docs) {
      statusOverrides[d.id] = d.data();
    }

    const trails = generateNearbyTrails({
      lat,
      lng,
      regionLabel,
      radiusMiles: Math.max(5, Math.min(100, Number(parsed.searchParams.get('radius')) || 30)),
      typeFilter: parsed.searchParams.get('type') || 'all',
      favoriteTypes: userSnap.data()?.favoriteTypes || ['mtb'],
      difficultyFilter: parsed.searchParams.get('difficulty') || 'all',
      statusFilter: parsed.searchParams.get('status') || 'all',
      statusOverrides,
    });

    return {
      unlocked: true,
      center: { lat, lng, regionLabel },
      totalNearby: trails.length,
      trails,
    };
  }

  if (method === 'POST' && pathname === '/api/trails/status') {
    const cleanId = String(body.trailId || '').trim().slice(0, 120);
    if (!cleanId) throw new Error('Trail ID is required.');
    const status = body.status === 'closed' ? 'closed' : 'open';
    const userSnap = await getDoc(doc(db, 'users', uid));
    const userName = userSnap.data()?.name || 'Rider';
    const record = {
      trailId: cleanId,
      status,
      reason:
        String(body.reason || '').trim().slice(0, 160) ||
        (status === 'closed' ? `Closed — reported by ${userName}` : `Open — reported clear by ${userName}`),
      updatedBy: uid,
      updatedAt: new Date().toISOString(),
    };
    await setDoc(doc(db, 'trailStatus', cleanId), record);
    return { override: record };
  }

  if (method === 'POST' && pathname === '/api/users/goals') {
    const weeklyMilesTarget = Math.max(1, Math.min(500, Number(body.weeklyMilesTarget) || 25));
    const weeklyRidesTarget = Math.max(1, Math.min(21, Math.round(Number(body.weeklyRidesTarget) || 3)));
    const weeklyElevationTarget = Math.max(0, Math.min(50000, Math.round(Number(body.weeklyElevationTarget) || 0)));
    await updateDoc(doc(db, 'users', uid), {
      goals: {
        weeklyMilesTarget: Number(weeklyMilesTarget.toFixed(1)),
        weeklyRidesTarget,
        weeklyElevationTarget,
      },
    });
    return { ok: true };
  }

  if (method === 'POST' && pathname === '/api/users/preferences') {
    const valid = Array.isArray(body.favoriteTypes)
      ? body.favoriteTypes.filter((t) => RIDE_TYPES.includes(t))
      : [];
    if (!valid.length) throw new Error('Select at least one riding style.');
    await updateDoc(doc(db, 'users', uid), { favoriteTypes: [...new Set(valid)] });
    return { ok: true };
  }

  if (method === 'POST' && pathname === '/api/users') {
    const cleanName = String(body.name || '').trim().slice(0, 60);
    if (!cleanName) throw new Error('Rider name is required.');
    const rawHandle = String(body.handle || cleanName.toLowerCase().replace(/[^a-z0-9]/g, ''))
      .replace(/^@+/, '')
      .slice(0, 24);
    const { initials, avatarColor } = makeAvatarMeta(cleanName, uid);
    await updateDoc(doc(db, 'users', uid), {
      name: cleanName,
      handle: `@${rawHandle || 'rider'}`,
      bio: String(body.bio || 'Exploring trails on Open Berm.').trim().slice(0, 200),
      homeRegion: REGIONS[body.homeRegion] ? body.homeRegion : 'bentonville',
      initials,
      avatarColor,
    });
    const snap = await getDoc(doc(db, 'users', uid));
    return { user: snap.data() };
  }

  if (method === 'POST' && pathname === '/api/follow') {
    const targetId = String(body.targetId || '');
    if (!targetId || targetId === uid) throw new Error('Cannot follow yourself.');
    const userRef = doc(db, 'users', uid);
    const userSnap = await getDoc(userRef);
    const following = new Set(userSnap.data()?.following || []);
    let followingNow = false;
    if (following.has(targetId)) {
      following.delete(targetId);
    } else {
      following.add(targetId);
      followingNow = true;
    }
    await updateDoc(userRef, { following: [...following] });
    return { following: followingNow, targetId };
  }

  if (method === 'POST' && pathname === '/api/rides') {
    const title = String(body.title || '').trim().slice(0, 120);
    if (!title) throw new Error('Ride title is required.');
    const rideType = RIDE_TYPES.includes(body.rideType) ? body.rideType : 'mtb';
    const privacy = PRIVACY_MODES.includes(body.privacy) ? body.privacy : 'public';
    const difficulty = ['Beginner', 'Intermediate', 'Advanced', 'Expert'].includes(body.difficulty)
      ? body.difficulty
      : 'Intermediate';
    const distanceMiles = Number(Math.max(0.1, Math.min(500, Number(body.distanceMiles) || 5)).toFixed(1));
    const elevationGainFt = Math.max(0, Math.min(40000, Math.round(Number(body.elevationGainFt) || 0)));
    const durationMin = Math.max(1, Math.min(2000, Math.round(Number(body.durationMin) || 30)));
    const airTimeSec = Number(Math.max(0, Math.min(600, Number(body.airTimeSec) || 0)).toFixed(1));

    const userSnap = await getDoc(doc(db, 'users', uid));
    const author = userSnap.data() || { id: uid, name: 'Rider', handle: '@rider', homeRegion: 'bentonville' };

    let fullLocation = null;
    if (body.location && typeof body.location === 'object') {
      const region = REGIONS[body.location.region] ? body.location.region : author.homeRegion || 'bentonville';
      const fallback = REGIONS[region];
      const rawLat = Number.isFinite(Number(body.location.lat)) ? Number(body.location.lat) : fallback.lat;
      const rawLng = Number.isFinite(Number(body.location.lng)) ? Number(body.location.lng) : fallback.lng;
      const lat = Number(Math.max(-90, Math.min(90, rawLat)).toFixed(5));
      const lng = Number(Math.max(-180, Math.min(180, rawLng)).toFixed(5));
      const rawRoute = Array.isArray(body.location.route) && body.location.route.length >= 2
        ? body.location.route
        : [
            { lat, lng },
            { lat: Number((lat + 0.009).toFixed(5)), lng: Number((lng + 0.007).toFixed(5)) },
            { lat: Number((lat + 0.015).toFixed(5)), lng: Number((lng - 0.003).toFixed(5)) },
            { lat: Number((lat + 0.007).toFixed(5)), lng: Number((lng - 0.011).toFixed(5)) },
            { lat, lng },
          ];
      fullLocation = {
        name: String(body.location.name || '').trim().slice(0, 120) || `${fallback.name} Trail`,
        region,
        lat,
        lng,
        route: normalizeRideRoute(rawRoute, Math.round(Math.abs(lat * 100 + lng * 10))),
      };
    }

    const media = Array.isArray(body.media)
      ? body.media.slice(0, 4).map((m, idx) => ({
          id: `m-${Date.now()}-${idx}`,
          kind: m.kind || 'image',
          url: m.url,
          mimeType: m.mimeType,
          caption: String(m.caption || '').trim().slice(0, 140),
        }))
      : [];

    const rideId = `ride-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const storedLocation = privacy === 'hide_location' ? null : fullLocation;
    const ride = {
      id: rideId,
      authorId: uid,
      title,
      description: String(body.description || '').trim().slice(0, 1200),
      rideType,
      difficulty,
      distanceMiles,
      elevationGainFt,
      durationMin,
      airTimeSec,
      privacy,
      elevationProfile: buildElevationProfile(elevationGainFt, Math.round(Date.now() / 1000) % 20),
      location: storedLocation,
      media,
      kudos: [],
      comments: [],
      createdAt: new Date().toISOString(),
    };

    const existingRidesSnap = await Promise.all([
      getDocs(query(collection(db, 'rides'), where('authorId', '==', uid), where('privacy', 'in', ['public', 'hide_location']))),
      getDocs(query(collection(db, 'rides'), where('authorId', '==', uid), where('privacy', '==', 'private'))),
    ]);
    const beforeRides = [...existingRidesSnap[0].docs, ...existingRidesSnap[1].docs].map((d) => d.data());
    const beforeProg = computeUserProgression(author, beforeRides);

    await setDoc(doc(db, 'rides', rideId), ride);
    if (privacy === 'hide_location' && fullLocation) {
      await setDoc(doc(db, 'rides', rideId, 'private', 'location'), {
        authorId: uid,
        location: fullLocation,
      });
    }

    const afterRides = [{ ...ride, location: fullLocation }, ...beforeRides];
    const afterProg = computeUserProgression(author, afterRides);
    const prevCertIds = new Set(beforeProg.certificates.map((c) => c.id));
    const newlyEarnedCertificates = afterProg.certificates.filter((c) => !prevCertIds.has(c.id));

    return {
      ride: sanitizeRideForViewer({ ...ride, location: fullLocation }, uid),
      progression: afterProg,
      goals: computeUserGoalsProgress(author, afterRides),
      newlyEarnedCertificates,
    };
  }

  const ridePrivacyMatch = /^\/api\/rides\/([^/]+)\/privacy$/.exec(pathname);
  if (method === 'PATCH' && ridePrivacyMatch) {
    const rideId = decodeURIComponent(ridePrivacyMatch[1]);
    const newPrivacy = PRIVACY_MODES.includes(body.privacy) ? body.privacy : 'public';
    const rideRef = doc(db, 'rides', rideId);
    const rideSnap = await getDoc(rideRef);
    if (!rideSnap.exists()) throw new Error('Ride not found.');
    const ride = rideSnap.data();
    if (ride.authorId !== uid) throw new Error('Forbidden');

    const privLocRef = doc(db, 'rides', rideId, 'private', 'location');
    if (newPrivacy === 'hide_location' && ride.location) {
      await setDoc(privLocRef, { authorId: uid, location: ride.location });
      await updateDoc(rideRef, { privacy: newPrivacy, location: null });
    } else if (newPrivacy !== 'hide_location' && !ride.location) {
      const privLocSnap = await getDoc(privLocRef).catch(() => null);
      const restored = privLocSnap?.exists() ? privLocSnap.data().location : null;
      await updateDoc(rideRef, { privacy: newPrivacy, location: restored });
    } else {
      await updateDoc(rideRef, { privacy: newPrivacy });
    }
    return { ok: true };
  }

  const rideDeleteMatch = /^\/api\/rides\/([^/]+)$/.exec(pathname);
  if (method === 'DELETE' && rideDeleteMatch) {
    const rideId = decodeURIComponent(rideDeleteMatch[1]);
    await deleteDoc(doc(db, 'rides', rideId, 'private', 'location')).catch(() => {});
    await deleteDoc(doc(db, 'rides', rideId));
    return { deleted: true };
  }

  const kudosMatch = /^\/api\/rides\/([^/]+)\/kudos$/.exec(pathname);
  if (method === 'POST' && kudosMatch) {
    const rideId = decodeURIComponent(kudosMatch[1]);
    const rideRef = doc(db, 'rides', rideId);
    const snap = await getDoc(rideRef);
    if (!snap.exists()) throw new Error('Ride not found.');
    const kudos = [...(snap.data().kudos || [])];
    const idx = kudos.indexOf(uid);
    if (idx >= 0) kudos.splice(idx, 1);
    else kudos.push(uid);
    await updateDoc(rideRef, { kudos });
    return { kudos };
  }

  const commentMatch = /^\/api\/rides\/([^/]+)\/comments$/.exec(pathname);
  if (method === 'POST' && commentMatch) {
    const rideId = decodeURIComponent(commentMatch[1]);
    const text = String(body.text || '').trim().slice(0, 400);
    if (!text) throw new Error('Comment cannot be empty.');
    const rideRef = doc(db, 'rides', rideId);
    const snap = await getDoc(rideRef);
    if (!snap.exists()) throw new Error('Ride not found.');
    const comments = [...(snap.data().comments || [])];
    const comment = {
      id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      authorId: uid,
      text,
      createdAt: new Date().toISOString(),
    };
    comments.push(comment);
    await updateDoc(rideRef, { comments });
    return { comment };
  }

  if (method === 'POST' && pathname === '/api/notifications/read') {
    const snap = await getDocs(query(collection(db, 'notifications'), where('userId', '==', uid)));
    await Promise.all(snap.docs.map((d) => updateDoc(d.ref, { read: true })));
    return { ok: true };
  }

  if (method === 'POST' && pathname === '/api/reports') {
    const reportId = `rep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const report = {
      id: reportId,
      reporterId: uid,
      targetType: String(body.targetType || 'ride'),
      targetId: String(body.targetId || ''),
      reason: String(body.reason || 'Inappropriate content').slice(0, 240),
      createdAt: new Date().toISOString(),
    };
    await setDoc(doc(db, 'reports', reportId), report);
    if (report.targetType === 'ride' && report.targetId) {
      const privRef = doc(db, 'userPrivate', uid);
      const privSnap = await getDoc(privRef);
      const reported = new Set(privSnap.data()?.reportedRideIds || []);
      reported.add(report.targetId);
      await updateDoc(privRef, { reportedRideIds: [...reported] });
    }
    return { report };
  }

  if (method === 'POST' && pathname === '/api/users/block') {
    const targetId = String(body.targetId || '');
    if (!targetId || targetId === uid) throw new Error('You cannot block yourself.');
    const privRef = doc(db, 'userPrivate', uid);
    const userRef = doc(db, 'users', uid);
    const [privSnap, userSnap] = await Promise.all([getDoc(privRef), getDoc(userRef)]);
    const blocked = new Set(privSnap.data()?.blockedUsers || []);
    blocked.add(targetId);
    const following = (userSnap.data()?.following || []).filter((id) => id !== targetId);
    await Promise.all([
      updateDoc(privRef, { blockedUsers: [...blocked] }),
      updateDoc(userRef, { following }),
    ]);
    return { blockedUsers: [...blocked] };
  }

  if (method === 'POST' && pathname === '/api/users/unblock') {
    const targetId = String(body.targetId || '');
    const privRef = doc(db, 'userPrivate', uid);
    const privSnap = await getDoc(privRef);
    const blocked = (privSnap.data()?.blockedUsers || []).filter((id) => id !== targetId);
    await updateDoc(privRef, { blockedUsers: blocked });
    return { blockedUsers: blocked };
  }

  const userDeleteMatch = /^\/api\/users\/([^/]+)$/.exec(pathname);
  if (method === 'DELETE' && userDeleteMatch) {
    const [pubRides, privRides, notifs] = await Promise.all([
      getDocs(query(collection(db, 'rides'), where('authorId', '==', uid), where('privacy', 'in', ['public', 'hide_location']))),
      getDocs(query(collection(db, 'rides'), where('authorId', '==', uid), where('privacy', '==', 'private'))),
      getDocs(query(collection(db, 'notifications'), where('userId', '==', uid))),
    ]);
    for (const rDoc of [...pubRides.docs, ...privRides.docs]) {
      await deleteDoc(doc(db, 'rides', rDoc.id, 'private', 'location')).catch(() => {});
      await deleteDoc(rDoc.ref);
    }
    await Promise.all([
      ...notifs.docs.map((nDoc) => deleteDoc(nDoc.ref)),
      deleteDoc(doc(db, 'userPrivate', uid)),
      deleteDoc(doc(db, 'users', uid)),
    ]);
    await authMod.deleteUser(fbUser);
    return { deleted: true };
  }

  throw new Error(`Unsupported route in Firebase mode: ${method} ${pathname}`);
}
