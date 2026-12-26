import { getSeedArtworkDataUri } from './seed-art.js?v=20261211v';
import { TopoMap, renderRideMapCover } from './map.js?v=20261211v';
import { getApiBase } from './config.js?v=20261211v';
import {
  isFirebaseEnabled,
  firebaseApi,
  firebaseUploadMedia,
  firebaseDownloadGpx,
} from './firebase-client.js?v=20261211v';
import {
  createTrackerSession,
  appendGpsPoint,
  decayIdleSpeed,
  sampleRoutePoints,
  computeElevationGainFromProfileFt,
  applyDemElevationToSession,
  recordAirTimeBurst,
  recordHardHit,
  createJumpDetector,
  processAccelSample,
  getSessionElapsedMs,
  formatElapsedClock,
  getLiveRideStats,
  buildLockScreenNotificationPayload,
  buildRidePrefillFromSession,
  createTrackedRideRecord,
  sortTrackedRidesNewestFirst,
} from './ride-tracker.js?v=20261211v';

const APP_VERSION = '20261211v';

function apiUrl(path) {
  if (!path) return path;
  if (/^(https?:|data:|blob:)/i.test(path)) return path;
  const base = getApiBase();
  return base ? `${base}${path}` : path;
}

const TYPE_LABELS = {
  mtb: 'MTB',
  gravel: 'Gravel',
  ebike: 'E-Bike',
  offroad: 'Dirt / Off-Road',
};

const state = {
  currentUserId: localStorage.getItem('openberm_user') || localStorage.getItem('trailloop_user') || 'alex',
  authToken: localStorage.getItem('openberm_token') || '',
  activeView: 'home',
  feedTab: 'following',
  feedType: 'all',
  feedSearch: '',
  riderSearch: '',
  users: [],
  rides: [],
  notifications: [],
  regions: [],
  trailsRegion: 'bentonville',
  customCoords: null,
  trailsRadius: 30,
  trailsType: 'all',
  trailsDifficulty: 'all',
  trailsStatus: 'all',
  trailsMapLayer: 'topo',
  trailsData: null,
  selectedTrailId: null,
  offlineOnly: false,
  homeMapMode: 'rides',
  homeMapExpanded: false,
  homeExploreType: 'my_style',
  homeExploreCoords: null,
  homeExploreData: null,
  homeSelectedTrailId: null,
  highlightedRideId: null,
  pendingMedia: [],
  postFromTracker: false,
  selectedTrackedRideId: null,
  composerLocation: {
    region: 'bentonville',
    lat: 36.3729,
    lng: -94.2088,
  },
};

let homeMap = null;
let trailsMap = null;
let composerMap = null;
let trackerMap = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function api(url, options = {}) {
  if (isFirebaseEnabled()) {
    return firebaseApi(url, options);
  }
  const headers = { ...(options.headers || {}) };
  if (state.authToken && !headers.Authorization) {
    headers.Authorization = `Bearer ${state.authToken}`;
  }
  const res = await fetch(apiUrl(url), { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function getCurrentUser() {
  return state.users.find((u) => u.id === state.currentUserId) || state.users[0];
}

function getUserById(id) {
  return state.users.find((u) => u.id === id);
}

function formatTimeAgo(iso) {
  const diffSec = Math.max(1, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

function formatDuration(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function resolveMediaSrc(m) {
  if (m.kind === 'artwork') return getSeedArtworkDataUri(m.artTheme);
  return apiUrl(m.url);
}

function renderElevationSvg(points = []) {
  if (!points.length) return '';
  const w = 320;
  const h = 76;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = Math.max(1, max - min);
  const coords = points.map((val, idx) => {
    const x = (idx / Math.max(1, points.length - 1)) * w;
    const y = h - 10 - ((val - min) / span) * (h - 20);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const area = `0,${h} ${coords.join(' ')} ${w},${h}`;
  return `
    <svg viewBox="0 0 ${w} ${h}" width="100%" height="76" preserveAspectRatio="none" aria-label="Elevation profile">
      <polygon points="${area}" fill="rgba(15, 118, 110, 0.16)" />
      <polyline points="${coords.join(' ')}" fill="none" stroke="#0f766e" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  `;
}

function getOfflineTrails() {
  try {
    const raw = JSON.parse(localStorage.getItem('openberm_offline_trails') || localStorage.getItem('trailloop_offline_trails') || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function isTrailSavedOffline(trailId) {
  return getOfflineTrails().some((t) => t.id === trailId);
}

function toggleOfflineTrail(trail) {
  const list = getOfflineTrails();
  const idx = list.findIndex((t) => t.id === trail.id);
  if (idx >= 0) {
    list.splice(idx, 1);
  } else {
    list.unshift(trail);
  }
  localStorage.setItem('openberm_offline_trails', JSON.stringify(list.slice(0, 30)));
}

async function downloadTrailGpx(trail) {
  if (isFirebaseEnabled()) {
    firebaseDownloadGpx(trail);
    return;
  }
  const res = await fetch(apiUrl('/api/trails/gpx'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: state.currentUserId, trail }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Unable to export GPX');
  }
  const gpxText = await res.text();
  const blob = new Blob([gpxText], { type: 'application/gpx+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${trail.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.gpx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function renderStyleChips() {
  const user = getCurrentUser();
  const favs = user?.favoriteTypes || ['mtb'];
  document.querySelectorAll('#myStyleChips [data-style-type]').forEach((btn) => {
    btn.classList.toggle('active', favs.includes(btn.dataset.styleType));
  });
}

async function loadState() {
  const data = await api(`/api/state?userId=${encodeURIComponent(state.currentUserId)}`);
  state.currentUserId = data.currentUserId;
  localStorage.setItem('openberm_user', state.currentUserId);
  state.users = data.users;
  state.rides = data.rides;
  state.notifications = data.notifications;
  state.regions = data.regions;
  const user = getCurrentUser();
  if (user && !state.customCoords && state.regions.some((r) => r.id === user.homeRegion)) {
    state.trailsRegion = user.homeRegion;
  }

  populateRegionSelects();
  renderStyleChips();
  renderHeader();
  renderFeed();
  renderSidebar();
  updateQuickPostTrackedButton();
  if (state.homeMapMode === 'explore') {
    await loadHomeExploreTrails({ fitBounds: false });
  }
  if (state.activeView === 'trails') {
    await loadTrails();
  } else if (state.activeView === 'profile') {
    renderProfileView();
  }
}

function populateRegionSelects() {
  const selects = ['trailsRegionSelect', 'rideRegionSelect'];
  for (const id of selects) {
    const el = document.getElementById(id);
    if (!el) continue;
    const prev = el.value;
    el.innerHTML = state.regions
      .map((r) => `<option value="${esc(r.id)}">${esc(r.name)}</option>`)
      .join('');
    if (id === 'trailsRegionSelect' && state.customCoords) {
      el.innerHTML += `<option value="custom">Current GPS Location</option>`;
      el.value = 'custom';
    } else if (prev && [...el.options].some((o) => o.value === prev)) {
      el.value = prev;
    } else if (id === 'trailsRegionSelect') {
      el.value = state.trailsRegion;
    } else if (id === 'rideRegionSelect') {
      el.value = state.composerLocation.region;
    }
  }
}

function renderHeader() {
  const user = getCurrentUser();
  if (!user) return;

  const avatarEl = document.getElementById('currentAvatar');
  avatarEl.textContent = user.initials;
  avatarEl.style.backgroundColor = user.avatarColor;
  document.getElementById('currentUserName').textContent = user.name;
  const prog = user.progression;
  const levelTag = document.getElementById('currentLevelTag');
  if (levelTag && prog) {
    levelTag.textContent = `Lv ${prog.level}`;
  }
  const welcomeEl = document.getElementById('homeWelcomeHeadline');
  const sublineEl = document.getElementById('homeLevelSubline');
  if (welcomeEl && sublineEl && prog) {
    welcomeEl.textContent = `Welcome back, ${user.name.split(' ')[0]}! You are Level ${prog.level} (${prog.rankTitle}).`;
    sublineEl.textContent = `${prog.levelsToNextMilestone} level${prog.levelsToNextMilestone === 1 ? '' : 's'} until Level ${prog.nextMilestone} — earns an Online Certificate + 2 Bonus Free Levels!`;
  }


  // Notifications
  const unreadCount = state.notifications.filter((n) => !n.read).length;
  const dot = document.getElementById('notifCount');
  dot.textContent = String(unreadCount);
  dot.classList.toggle('hidden', unreadCount === 0);

  const notifList = document.getElementById('notifList');
  if (!state.notifications.length) {
    notifList.innerHTML = `<div class="notif-item"><span class="muted-sm">No updates yet. Follow riders to see when they post rides!</span></div>`;
  } else {
    notifList.innerHTML = state.notifications
      .map((n) => {
        const actor = getUserById(n.actorId);
        return `
          <button class="notif-item ${n.read ? '' : 'unread'}" data-jump-ride="${esc(n.rideId)}" type="button">
            <span class="avatar-sm" style="background:${esc(actor?.avatarColor || '#0f766e')}">${esc(actor?.initials || 'R')}</span>
            <div>
              <div><strong>${esc(actor?.name || 'Rider')}</strong> posted a ${esc(TYPE_LABELS[n.rideType] || 'trail')} ride</div>
              <div class="muted-sm">${esc(n.rideTitle)} · ${formatTimeAgo(n.createdAt)}</div>
            </div>
          </button>
        `;
      })
      .join('');
  }

  // Account Switcher
  const accountList = document.getElementById('accountList');
  if (isFirebaseEnabled()) {
    const lvLabel = user.progression ? `Lv ${user.progression.level}` : 'Rider';
    const modeNote = user.isAnonymous ? 'Guest Session · Sign in to save across devices' : 'Signed in';
    accountList.innerHTML = `
      <div class="account-item selected" style="cursor:default;">
        <span class="avatar-sm" style="background:${esc(user.avatarColor)}">${esc(user.initials)}</span>
        <div style="flex:1;min-width:0;">
          <div><strong>${esc(user.name)}</strong> <span class="muted-sm">(${esc(lvLabel)})</span></div>
          <div class="muted-sm">${modeNote}</div>
        </div>
      </div>
    `;
  } else {
    accountList.innerHTML = state.users
      .map((u) => {
        const selected = u.id === user.id;
        const lvLabel = u.progression ? `Lv ${u.progression.level}` : 'Rider';
        return `
          <button class="account-item ${selected ? 'selected' : ''}" data-switch-user="${esc(u.id)}" type="button">
            <span class="avatar-sm" style="background:${esc(u.avatarColor)}">${esc(u.initials)}</span>
            <div style="flex:1;min-width:0;">
              <div><strong>${esc(u.name)}</strong> <span class="muted-sm">(${esc(lvLabel)})</span></div>
              <div class="muted-sm">${esc(u.handle)}</div>
            </div>
          </button>
        `;
      })
      .join('');
  }
}

function getVisibleRidesForTab(tabName) {
  const user = getCurrentUser();
  const q = state.feedSearch.trim().toLowerCase();

  return state.rides.filter((ride) => {
    if (tabName === 'mine') {
      if (ride.authorId !== user.id) return false;
    } else if (ride.authorId !== user.id && !user.following.includes(ride.authorId)) {
      return false;
    }
    if (state.feedType !== 'all' && ride.rideType !== state.feedType) return false;
    if (q) {
      const author = getUserById(ride.authorId);
      const hay = `${ride.title} ${ride.description} ${ride.location?.name || ''} ${author?.name || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderFeed() {
  const followingCount = getVisibleRidesForTab('following').length;
  const myCount = getVisibleRidesForTab('mine').length;
  document.getElementById('followingRidesCount').textContent = String(followingCount);
  document.getElementById('myRidesCount').textContent = String(myCount);

  document.getElementById('tabFollowing').classList.toggle('active', state.feedTab !== 'mine');
  document.getElementById('tabMyRides').classList.toggle('active', state.feedTab === 'mine');

  const rides = getVisibleRidesForTab(state.feedTab);
  const feedEl = document.getElementById('ridesFeed');
  const currentUser = getCurrentUser();

  if (!rides.length) {
    feedEl.innerHTML = `
      <div class="card empty-state">
        <h3>${state.feedTab === 'mine' ? 'You have not posted any rides yet' : 'No rides from you or people you follow yet'}</h3>
        <p class="muted-sm">${
          state.feedTab === 'mine'
            ? 'Tap Track Ride or + Post a Ride to log your first ride.'
            : 'Post a ride or search for a friend in People You Follow to see their rides here.'
        }</p>
      </div>
    `;
  } else {
    feedEl.innerHTML = rides
      .map((ride) => {
        const author = getUserById(ride.authorId) || {
          id: ride.authorId,
          name: 'Rider',
          handle: '@rider',
          initials: 'R',
          avatarColor: '#0f766e',
        };
        const isOwner = ride.authorId === currentUser.id;
        const isFollowing = currentUser.following.includes(ride.authorId);
        const hasKudos = ride.kudos.includes(currentUser.id);

        const privacyPill =
          ride.privacy === 'private'
            ? `<span class="pill pill-privacy private">Private · Only You</span>`
            : ride.privacy === 'hide_location'
              ? `<span class="pill pill-privacy">Location Hidden</span>`
              : '';

        const coverLocText =
          ride.privacy === 'hide_location' && !isOwner
            ? 'Location Kept Private by Rider'
            : ride.location?.name || 'Trail Ride';

        const coverLocClass =
          ride.privacy === 'hide_location' && !isOwner ? 'cover-loc-pill locked' : 'cover-loc-pill';

        const sparkSvg = ride.elevationProfile?.length
          ? `<div class="cover-sparkline">${renderElevationSvg(ride.elevationProfile).replace('height="76"', 'height="28"')}</div>`
          : '';

        const mapCoverHtml = `
          <div class="ride-map-cover">
            <canvas class="ride-cover-canvas" data-ride-cover="${esc(ride.id)}"></canvas>
            <div class="cover-top-badges">
              <span class="${coverLocClass}">${esc(coverLocText)}</span>
              ${
                ride.privacy === 'public' && ride.location
                  ? `<button class="cover-map-jump" data-focus-pin="${esc(ride.id)}" type="button">Show on Map</button>`
                  : ''
              }
            </div>
            <div class="cover-bottom-bar">
              <div class="cover-stats-inline">
                <div><small>Distance</small><strong>${ride.distanceMiles} mi</strong></div>
                <div><small>Elevation</small><strong>+${ride.elevationGainFt.toLocaleString()} ft</strong></div>
                <div><small>Duration</small><strong>${formatDuration(ride.durationMin)}</strong></div>
                ${ride.airTimeSec > 0 ? `<div><small>Air Time</small><strong>${ride.airTimeSec}s</strong></div>` : ''}
              </div>
              ${sparkSvg}
            </div>
          </div>
        `;

        const mediaHtml = ride.media?.length
          ? `<div class="media-grid secondary-media">
              ${ride.media
                .map((m) => {
                  const src = resolveMediaSrc(m);
                  const cap = m.caption ? `<span class="media-caption-tag">${esc(m.caption)}</span>` : '';
                  if (m.kind === 'video') {
                    return `
                      <div class="media-tile" data-lightbox-kind="video" data-lightbox-src="${esc(src)}" data-lightbox-caption="${esc(m.caption || ride.title)}">
                        <video src="${esc(src)}" controls playsinline webkit-playsinline preload="metadata"></video>
                        ${cap}
                      </div>
                    `;
                  }
                  return `
                    <div class="media-tile" style="cursor:pointer;" data-lightbox-kind="image" data-lightbox-src="${esc(src)}" data-lightbox-caption="${esc(m.caption || ride.title)}">
                      <img src="${esc(src)}" alt="${esc(m.caption || ride.title)}" loading="lazy" />
                      ${cap}
                    </div>
                  `;
                })
                .join('')}
            </div>`
          : '';

        const ownerControls = isOwner
          ? `<div class="owner-controls">
               <select data-privacy-select="${esc(ride.id)}" aria-label="Change ride privacy">
                 <option value="public" ${ride.privacy === 'public' ? 'selected' : ''}>Public (Show Location)</option>
                 <option value="hide_location" ${ride.privacy === 'hide_location' ? 'selected' : ''}>Hide Location</option>
                 <option value="private" ${ride.privacy === 'private' ? 'selected' : ''}>Private (Only Me)</option>
               </select>
               <button class="btn-danger" data-delete-ride="${esc(ride.id)}" type="button">Delete</button>
             </div>`
          : '';

        const safetyControls = !isOwner
          ? `<div class="safety-actions">
               <button class="btn-ghost-sm" data-report-ride="${esc(ride.id)}" type="button">Report</button>
               <button class="btn-ghost-sm" data-block-user="${esc(author.id)}" data-block-name="${esc(author.name)}" type="button">Block</button>
             </div>`
          : '';

        const commentsHtml = ride.comments
          .map((c) => {
            const cUser = getUserById(c.authorId);
            return `<div class="comment-item"><strong>${esc(cUser?.name || 'Rider')}</strong>: ${esc(c.text)}</div>`;
          })
          .join('');

        return `
          <article class="card ride-card ${state.highlightedRideId === ride.id ? 'highlighted' : ''}" id="ride-card-${esc(ride.id)}">
            <div class="ride-head">
              <button class="ride-author-btn" data-open-profile="${esc(author.id)}" type="button">
                <span class="avatar-md" style="background:${esc(author.avatarColor)}">${esc(author.initials)}</span>
                <span class="ride-author-meta">
                  <strong>${esc(author.name)}${author.progression ? ` <span class="level-chip-sm">Lv ${author.progression.level}</span>` : ''}</strong>
                  <span>${esc(author.handle)} · ${formatTimeAgo(ride.createdAt)}</span>
                </span>
              </button>
              <div class="ride-head-right">
                <span class="pill pill-${esc(ride.rideType)}">${esc(TYPE_LABELS[ride.rideType] || ride.rideType)}</span>
                <span class="pill pill-diff">${esc(ride.difficulty)}</span>
                ${privacyPill}
                ${
                  !isOwner
                    ? `<button class="follow-btn ${isFollowing ? 'following' : ''}" data-follow-id="${esc(author.id)}" type="button">
                         ${isFollowing ? 'Following' : '+ Follow'}
                       </button>`
                    : ''
                }
              </div>
            </div>

            <h3 class="ride-title">${esc(ride.title)}</h3>
            ${ride.description ? `<p class="ride-desc">${esc(ride.description)}</p>` : ''}

            ${mapCoverHtml}
            ${mediaHtml}

            <div class="ride-actions-row">
              <div class="action-group">
                <button class="reaction-btn ${hasKudos ? 'active' : ''}" data-kudos-ride="${esc(ride.id)}" type="button">
                  <span>&#9650;</span> Kudos (${ride.kudos.length})
                </button>
                <span class="muted-sm">${ride.comments.length} comment${ride.comments.length === 1 ? '' : 's'}</span>
              </div>
              <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                ${safetyControls}
                ${ownerControls}
              </div>
            </div>

            <div class="comments-box">
              ${commentsHtml}
              <form class="comment-form" data-comment-form="${esc(ride.id)}">
                <input type="text" placeholder="Add a trail comment..." maxlength="400" required />
                <button class="btn-secondary" type="submit">Reply</button>
              </form>
            </div>
          </article>
        `;
      })
      .join('');
  }

  updateHomeMap(rides);

  requestAnimationFrame(() => {
    for (const ride of rides) {
      const coverCanvas = document.querySelector(`[data-ride-cover="${ride.id}"]`);
      if (coverCanvas) renderRideMapCover(coverCanvas, ride);
    }
  });
}

let homeExploreTimer = null;
let trailsExploreTimer = null;

function updateHomeMap(rides) {
  const canvas = document.getElementById('homeMapCanvas');
  if (!canvas) return;
  if (!homeMap) {
    homeMap = new TopoMap(canvas, {
      onPinClick: (pin) => {
        if (state.homeMapMode === 'explore') {
          state.homeSelectedTrailId = pin.id;
          renderHomeExplorePanel();
          updateHomeMap(rides);
        } else {
          highlightAndScrollToRide(pin.id);
        }
      },
      onRouteClick: (route) => {
        if (state.homeMapMode === 'explore') {
          state.homeSelectedTrailId = route.id;
          renderHomeExplorePanel();
          updateHomeMap(rides);
        } else {
          highlightAndScrollToRide(route.id);
        }
      },
      onViewportChange: ({ center }) => {
        if (state.homeMapMode !== 'explore') return;
        state.homeExploreCoords = center;
        clearTimeout(homeExploreTimer);
        homeExploreTimer = setTimeout(() => {
          loadHomeExploreTrails({ fitBounds: false });
        }, 250);
      },
    });
  }

  if (state.homeMapMode === 'explore') {
    const data = state.homeExploreData;
    const trails = data?.trails || [];
    const center = state.homeExploreCoords || data?.center || { lat: 36.3729, lng: -94.2088 };
    homeMap.setData({
      center,
      pins: trails.map((t) => ({
        id: t.id,
        name: t.name,
        status: t.status,
        lengthMiles: t.lengthMiles,
        difficulty: t.difficulty,
        distanceAwayMiles: t.distanceAwayMiles,
        lat: t.lat,
        lng: t.lng,
        color: t.status === 'closed' ? '#dc2626' : '#0f766e',
      })),
      routes: trails,
      selectedId: state.homeSelectedTrailId,
      fitBounds: false,
    });
    return;
  }

  // Strictly show only PUBLIC rides with locations on the community map
  const publicWithLoc = rides.filter((r) => r.privacy === 'public' && r.location);
  const pins = publicWithLoc.map((r) => ({
    id: r.id,
    title: r.title,
    lat: r.location.lat,
    lng: r.location.lng,
    color: '#ea580c',
  }));
  const routes = publicWithLoc.map((r) => ({
    id: r.id,
    name: r.title,
    difficulty: r.difficulty,
    route: r.location.route || [],
  }));

  homeMap.setData({
    pins,
    routes,
    selectedId: state.highlightedRideId,
    fitBounds: true,
  });
}

async function loadHomeExploreTrails({ fitBounds = false } = {}) {
  const user = getCurrentUser();
  const regionObj = state.regions.find((r) => r.id === user?.homeRegion) || state.regions[0] || { lat: 36.3729, lng: -94.2088 };
  const center = state.homeExploreCoords || { lat: regionObj.lat, lng: regionObj.lng };
  const params = new URLSearchParams({
    userId: state.currentUserId,
    lat: String(center.lat),
    lng: String(center.lng),
    radius: '30',
    type: state.homeExploreType,
    explore: '1',
  });
  const data = await api(`/api/trails?${params.toString()}`);
  state.homeExploreData = data;
  if (data.trails?.length && !data.trails.some((t) => t.id === state.homeSelectedTrailId)) {
    state.homeSelectedTrailId = data.trails[0].id;
  }

  const hint = document.getElementById('homeMapHint');
  if (hint) {
    hint.textContent = `Pan map · ${data.trails.length} trails match here`;
  }

  if (homeMap && fitBounds) {
    homeMap.setData({ center, fitBounds: false });
  }
  updateHomeMap(getVisibleRidesForTab(state.feedTab));
  renderHomeExplorePanel();
}

function renderHomeExplorePanel() {
  const panel = document.getElementById('homeExplorePanel');
  if (!panel) return;
  if (state.homeMapMode !== 'explore') {
    panel.classList.add('hidden');
    return;
  }
  panel.classList.remove('hidden');
  const data = state.homeExploreData;
  if (!data) {
    panel.innerHTML = '<span class="muted-sm">Scanning map area for trails...</span>';
    return;
  }

  const trail = data.trails.find((t) => t.id === state.homeSelectedTrailId) || data.trails[0];
  if (!trail) {
    panel.innerHTML = '<span class="muted-sm">No matching trails in this spot — pan to another area or switch style filter.</span>';
    return;
  }

  panel.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
      <div>
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <strong style="font-size:0.9rem;">${esc(trail.name)}</strong>
          <span class="status-pill ${trail.status === 'closed' ? 'closed' : 'open'}">${esc(trail.statusLabel || (trail.status === 'closed' ? 'Closed' : 'Open'))}</span>
        </div>
        <div class="muted-sm">${trail.lengthMiles} mi · +${trail.elevationGainFt} ft · ${esc(trail.difficulty)}</div>
        <div class="muted-sm">${esc(trail.status === 'closed' ? trail.statusReason : `${trail.forecast?.dirtGrip || trail.condition} · ${trail.forecast?.tempF || 68}°F`)}</div>
      </div>
      <span class="distance-badge">${trail.distanceAwayMiles} mi</span>
    </div>
    <div style="display:flex;gap:6px;margin-top:8px;">
      <button class="btn-secondary" id="homeTrailGpxBtn" type="button" style="flex:1;padding:5px 8px;font-size:0.78rem;">GPX</button>
      <button class="btn-primary" id="homeTrailOpenBtn" type="button" style="flex:2;padding:5px 8px;font-size:0.78rem;">Open in Nearby Trails</button>
    </div>
  `;

  document.getElementById('homeTrailGpxBtn')?.addEventListener('click', () => downloadTrailGpx(trail));
  document.getElementById('homeTrailOpenBtn')?.addEventListener('click', () => {
    state.customCoords = state.homeExploreCoords || data.center;
    state.selectedTrailId = trail.id;
    switchView('trails');
  });
}

function highlightAndScrollToRide(rideId) {
  state.highlightedRideId = rideId;
  renderFeed();
  const el = document.getElementById(`ride-card-${rideId}`);
  el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function renderGoalsMarkup(goals) {
  if (!goals) return '';
  const milesDone = goals.weeklyMilesDone || 0;
  const ridesDone = goals.weeklyRidesDone || 0;
  const elevDone = goals.weeklyElevationDone || 0;

  return `
    <div class="goals-stack">
      <div>
        <div class="goal-row-head">
          <span><strong>Miles This Week</strong></span>
          <span><strong>${milesDone} / ${goals.weeklyMilesTarget} mi</strong> (${goals.weeklyMilesPct}%)</span>
        </div>
        <div class="goal-track"><div class="goal-fill ${goals.weeklyMilesPct >= 100 ? 'complete' : ''}" style="width:${goals.weeklyMilesPct}%"></div></div>
      </div>
      <div>
        <div class="goal-row-head">
          <span><strong>Rides This Week</strong></span>
          <span><strong>${ridesDone} / ${goals.weeklyRidesTarget} rides</strong> (${goals.weeklyRidesPct}%)</span>
        </div>
        <div class="goal-track"><div class="goal-fill ${goals.weeklyRidesPct >= 100 ? 'complete' : ''}" style="width:${goals.weeklyRidesPct}%"></div></div>
      </div>
      ${
        goals.weeklyElevationTarget > 0
          ? `<div>
               <div class="goal-row-head">
                 <span><strong>Climbing This Week</strong></span>
                 <span><strong>${elevDone.toLocaleString()} / ${goals.weeklyElevationTarget.toLocaleString()} ft</strong> (${goals.weeklyElevationPct}%)</span>
               </div>
               <div class="goal-track"><div class="goal-fill ${goals.weeklyElevationPct >= 100 ? 'complete' : ''}" style="width:${goals.weeklyElevationPct}%"></div></div>
             </div>`
          : ''
      }
      <div class="muted-sm">
        ${
          goals.allWeeklyGoalsMet
            ? 'All weekly goals hit! Great riding this week.'
            : `${goals.milesRemaining} mi and ${goals.ridesRemaining} ride(s) left to reach this week's goal.`
        }
      </div>
    </div>
  `;
}

function renderMobileGlanceCard() {
  const card = document.getElementById('mobileGlanceCard');
  const user = getCurrentUser();
  if (!card || !user) return;
  const g = user.goals || {};
  const p = user.progression || {};
  card.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;">
      <div>
        <strong style="font-size:1.08rem;">${esc(user.name)} · Level ${p.level || 1}</strong>
        <div style="font-size:0.82rem;opacity:0.9;">Your Riding Snapshot (Last 7 Days &amp; Lifetime)</div>
      </div>
      <button class="btn-secondary" id="mobileGlanceGoalsBtn" type="button" style="min-height:36px;padding:6px 12px;">Goals</button>
    </div>
    <div class="mobile-glance-grid">
      <div class="mobile-glance-tile">
        <small>Miles This Week</small>
        <strong>${g.weeklyMilesDone ?? 0} / ${g.weeklyMilesTarget ?? 25} mi</strong>
      </div>
      <div class="mobile-glance-tile">
        <small>Rides This Week</small>
        <strong>${g.weeklyRidesDone ?? 0} / ${g.weeklyRidesTarget ?? 3}</strong>
      </div>
      <div class="mobile-glance-tile">
        <small>Lifetime Miles</small>
        <strong>${(p.lifetimeMiles ?? 0).toLocaleString()} mi</strong>
      </div>
      <div class="mobile-glance-tile">
        <small>Lifetime Climb</small>
        <strong>${(p.lifetimeElevationFt ?? 0).toLocaleString()} ft</strong>
      </div>
      <div class="mobile-glance-tile">
        <small>Air Time (7d)</small>
        <strong>${g.weeklyAirTimeSec ?? 0}s</strong>
      </div>
      <div class="mobile-glance-tile">
        <small>Lifetime Air Time</small>
        <strong>${p.lifetimeAirTimeSec ?? 0}s</strong>
      </div>
    </div>
    ${
      hasActiveTrackedSession()
        ? `<div style="margin-top:10px;">
             <button class="btn-accent full-width" data-open-lock-hud type="button">Open Lock Screen Stats (Live Ride)</button>
           </div>`
        : ''
    }
  `;
  document.getElementById('mobileGlanceGoalsBtn')?.addEventListener('click', () => openGoalsModal());
  card.querySelector('[data-open-lock-hud]')?.addEventListener('click', () => openLockScreenHud());
}

function renderSidebar() {
  const currentUser = getCurrentUser();
  document.getElementById('followingSummaryText').textContent = `Following ${currentUser.following.length}`;

  renderMobileGlanceCard();
  const goalsBody = document.getElementById('sidebarGoalsBody');
  if (goalsBody) {
    goalsBody.innerHTML = renderGoalsMarkup(currentUser.goals);
  }

  const promoCard = document.getElementById('sidebarPromoCard');
  const exploreBtn = document.getElementById('sidebarExploreBtn');
  if (exploreBtn) exploreBtn.textContent = 'Open Nearby Trails Map';
  const promoHighlight = promoCard?.querySelector('.pricing-highlight');
  if (promoHighlight) {
    promoHighlight.innerHTML = '<strong>Always Free</strong><span>All nearby trails, GPS &amp; forecasts included</span>';
  }

  const riderQ = state.riderSearch.trim().toLowerCase();
  const others = state.users.filter((u) => {
    if (u.id === currentUser.id) return false;
    if (riderQ) {
      if (u.name === 'Guest Rider' && u.handle === '@guestrider') return false;
      const name = String(u.name || '').toLowerCase();
      const handle = String(u.handle || '').toLowerCase();
      return name.includes(riderQ) || handle.includes(riderQ);
    }
    return currentUser.following.includes(u.id);
  });
  const dirEl = document.getElementById('ridersDirectory');
  dirEl.innerHTML = others.length
    ? others
        .map((u) => {
          const isFollowing = currentUser.following.includes(u.id);
          return `
            <div class="rider-row">
              <button class="rider-row-left" data-open-profile="${esc(u.id)}" type="button">
                <span class="avatar-sm" style="background:${esc(u.avatarColor)}">${esc(u.initials)}</span>
                <div>
                  <strong>${esc(u.name)} <span class="level-chip-sm">Lv ${u.progression?.level || 1}</span></strong>
                  <small>${esc(u.handle)} · ${u.followerCount} follower${u.followerCount === 1 ? '' : 's'}</small>
                </div>
              </button>
              <button class="follow-btn ${isFollowing ? 'following' : ''}" data-follow-id="${esc(u.id)}" type="button">
                ${isFollowing ? 'Following' : '+ Follow'}
              </button>
            </div>
          `;
        })
        .join('')
    : `<p class="muted-sm" style="margin:6px 0;">${
        riderQ
          ? 'No matching riders found.'
          : "You aren't following anyone yet. Search a friend's username above to follow them."
      }</p>`;
}

async function loadTrails({ explore = false, fitBounds = true } = {}) {
  const params = new URLSearchParams({
    userId: state.currentUserId,
    region: state.customCoords ? 'custom' : state.trailsRegion,
    radius: String(state.trailsRadius),
    type: state.trailsType,
    difficulty: state.trailsDifficulty,
    status: state.trailsStatus,
  });
  if (explore) {
    params.set('explore', '1');
  }
  if (state.customCoords) {
    params.set('lat', String(state.customCoords.lat));
    params.set('lng', String(state.customCoords.lng));
  }

  const data = await api(`/api/trails?${params.toString()}`);
  state.trailsData = data;
  if (data.trails?.length && !data.trails.some((t) => t.id === state.selectedTrailId)) {
    state.selectedTrailId = data.trails[0].id;
  }
  renderTrailsView({ fitBounds });
}

function renderTrailsView({ fitBounds = true } = {}) {
  const data = state.trailsData;
  if (!data) return;

  const listCount = document.getElementById('trailsListCount');
  const planNote = document.getElementById('trailsActivePlanNote');
  const trailsList = document.getElementById('trailsList');
  const drawer = document.getElementById('selectedTrailDrawer');
  const exploreStatus = document.getElementById('trailsExploreStatus');
  const offlineBtn = document.getElementById('offlineOnlyToggle');

  const offlineTrails = getOfflineTrails();
  if (offlineBtn) {
    offlineBtn.textContent = `Offline Saved (${offlineTrails.length})`;
    offlineBtn.classList.toggle('active', state.offlineOnly);
  }

  document.getElementById('trailsMapTitle').textContent = `Trails Around ${data.center.regionLabel}`;

  const displayTrails = state.offlineOnly ? offlineTrails : data.trails;
  if (exploreStatus) {
    exploreStatus.textContent = state.offlineOnly
      ? `Showing ${displayTrails.length} Offline Saved trail(s)`
      : `Pan map to explore · ${displayTrails.length} matching trail(s) here`;
  }

  listCount.textContent = state.offlineOnly
    ? `${displayTrails.length} Offline Saved Trails`
    : `${displayTrails.length} Trails Around You`;
  if (planNote) planNote.textContent = 'Free for Everyone';

  if (!displayTrails.length) {
    trailsList.innerHTML = `<div class="card empty-state"><p class="muted-sm">${
      state.offlineOnly
        ? 'No trails saved offline yet. Click "Save Offline" on any trail to cache it here.'
        : `No trails match these filters within ${state.trailsRadius} miles. Try panning the map or expanding the radius.`
    }</p></div>`;
    drawer.classList.add('hidden');
    renderTrailsCanvas(data.center, [], { fitBounds });
    return;
  }

  trailsList.innerHTML = displayTrails
    .map((t) => {
      const selected = t.id === state.selectedTrailId;
      const saved = isTrailSavedOffline(t.id);
      const isClosed = t.status === 'closed';
      return `
        <div class="card trail-card ${selected ? 'selected' : ''}" data-select-trail="${esc(t.id)}">
          <div class="trail-card-top">
            <h4>${esc(t.name)}</h4>
            <span class="distance-badge">${t.distanceAwayMiles} mi away</span>
          </div>
          <div class="trail-meta-row">
            <span class="status-pill ${isClosed ? 'closed' : 'open'}">${esc(t.statusLabel || (isClosed ? 'Closed' : 'Open'))}</span>
            ${t.types.map((rt) => `<span class="pill pill-${esc(rt)}">${esc(TYPE_LABELS[rt] || rt)}</span>`).join('')}
            <span class="pill pill-diff">${esc(t.difficulty)}</span>
            <span class="muted-sm">${t.lengthMiles} mi · +${t.elevationGainFt} ft</span>
            ${saved ? '<span class="pill pill-mtb">Offline</span>' : ''}
          </div>
          <p class="muted-sm">${esc(isClosed ? t.statusReason : t.condition)}</p>
        </div>
      `;
    })
    .join('');

  const activeTrail = displayTrails.find((t) => t.id === state.selectedTrailId) || displayTrails[0];
  if (activeTrail) {
    const saved = isTrailSavedOffline(activeTrail.id);
    const isClosed = activeTrail.status === 'closed';
    const fc = activeTrail.forecast || { tempF: 68, windMph: 6, precipChancePct: 5, dirtGrip: 'Hero dirt', bestWindow: 'Morning' };
    const gb = activeTrail.gradeBreakdown || { easyPct: 40, moderatePct: 40, steepPct: 20 };

    drawer.classList.remove('hidden');
    drawer.innerHTML = `
      <div class="card-head-row">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <h3 style="margin:0;">${esc(activeTrail.name)}</h3>
            <span class="status-pill ${isClosed ? 'closed' : 'open'}">${esc(activeTrail.statusLabel || (isClosed ? 'Closed' : 'Open'))}</span>
          </div>
          <p class="muted-sm">${activeTrail.distanceAwayMiles} mi from center · ${activeTrail.lengthMiles} mi · +${activeTrail.elevationGainFt} ft gain</p>
        </div>
        <button class="btn-primary" id="postFromTrailBtn" type="button">+ Post Ride Here</button>
      </div>
      <div class="closure-banner ${isClosed ? 'closed' : 'open'}">
        ${esc(activeTrail.statusReason || (isClosed ? 'Closed — check local trail alerts' : 'Open — trail is clear for riding'))}
      </div>
      <p style="margin:6px 0;font-size:0.9rem;"><strong>Surface:</strong> ${esc(activeTrail.surface)}</p>

      <div class="pro-analytics-grid">
        <div class="pro-stat-box">
          <strong>Weather &amp; Dirt Forecast</strong>
          <div>${fc.tempF}°F · Wind ${fc.windMph} mph · Rain ${fc.precipChancePct}%</div>
          <div class="muted-sm">Grip: ${esc(fc.dirtGrip)} · Best: ${esc(fc.bestWindow)}</div>
        </div>
        <div class="pro-stat-box">
          <strong>Climb Grade Breakdown</strong>
          <div class="grade-bar" aria-label="Climb grade split">
            <span class="grade-seg-easy" style="width:${gb.easyPct}%"></span>
            <span class="grade-seg-mod" style="width:${gb.moderatePct}%"></span>
            <span class="grade-seg-steep" style="width:${gb.steepPct}%"></span>
          </div>
          <div class="muted-sm">Easy ${gb.easyPct}% · Moderate ${gb.moderatePct}% · Steep ${gb.steepPct}%</div>
        </div>
      </div>

      <div style="margin-top:8px;">
        <div class="muted-sm" style="margin-bottom:4px;">Elevation Profile</div>
        ${renderElevationSvg(activeTrail.elevationProfile)}
      </div>

      <div class="drawer-actions-row">
        <button class="btn-secondary" id="downloadTrailGpxBtn" type="button">Download GPX</button>
        <button class="btn-secondary" id="toggleOfflineTrailBtn" type="button">${saved ? 'Saved Offline ✓' : 'Save Offline'}</button>
        <button class="btn-secondary" id="reportTrailStatusBtn" type="button">${isClosed ? 'Report Open' : 'Report Closed'}</button>
      </div>
    `;

    document.getElementById('downloadTrailGpxBtn')?.addEventListener('click', () => {
      downloadTrailGpx(activeTrail);
    });

    document.getElementById('toggleOfflineTrailBtn')?.addEventListener('click', () => {
      toggleOfflineTrail(activeTrail);
      renderTrailsView({ fitBounds: false });
    });

    document.getElementById('reportTrailStatusBtn')?.addEventListener('click', async () => {
      const nextStatus = isClosed ? 'open' : 'closed';
      await api('/api/trails/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: state.currentUserId,
          trailId: activeTrail.id,
          status: nextStatus,
        }),
      });
      await loadTrails({ explore: Boolean(state.customCoords), fitBounds: false });
    });

    document.getElementById('postFromTrailBtn')?.addEventListener('click', () => {
      openPostRideModal({
        title: `${activeTrail.name} Session`,
        rideType: activeTrail.types[0] || 'mtb',
        difficulty: activeTrail.difficulty,
        distanceMiles: activeTrail.lengthMiles,
        elevationGainFt: activeTrail.elevationGainFt,
        locationName: `${activeTrail.name}, ${activeTrail.regionLabel}`,
        lat: activeTrail.lat,
        lng: activeTrail.lng,
        route: activeTrail.route,
      });
    });
  }

  renderTrailsCanvas(data.center, displayTrails, { fitBounds });
}

function renderTrailsCanvas(center, trails, { fitBounds = true } = {}) {
  const canvas = document.getElementById('trailsMapCanvas');
  if (!canvas) return;
  if (!trailsMap) {
    trailsMap = new TopoMap(canvas, {
      onRouteClick: (trail) => {
        state.selectedTrailId = trail.id;
        renderTrailsView({ fitBounds: false });
      },
      onPinClick: (pin) => {
        state.selectedTrailId = pin.id;
        renderTrailsView({ fitBounds: false });
      },
      onViewportChange: ({ center: newCenter }) => {
        if (!state.trailsData || state.offlineOnly) return;
        state.customCoords = {
          lat: Number(newCenter.lat.toFixed(5)),
          lng: Number(newCenter.lng.toFixed(5)),
        };
        clearTimeout(trailsExploreTimer);
        trailsExploreTimer = setTimeout(() => {
          loadTrails({ explore: true, fitBounds: false });
        }, 260);
      },
    });
  }

  trailsMap.resize();
  trailsMap.setData({
    center: fitBounds ? { lat: center.lat, lng: center.lng } : undefined,
    userLocation: { lat: center.lat, lng: center.lng },
    routes: trails,
    pins: trails.map((t) => ({
      id: t.id,
      name: t.name,
      status: t.status,
      lengthMiles: t.lengthMiles,
      difficulty: t.difficulty,
      distanceAwayMiles: t.distanceAwayMiles,
      lat: t.lat,
      lng: t.lng,
      color: t.status === 'closed' ? '#dc2626' : '#0f766e',
    })),
    selectedId: state.selectedTrailId,
    fitBounds,
  });
}

function switchView(view) {
  state.activeView = view;
  document.getElementById('homeView').classList.toggle('hidden', view !== 'home');
  document.getElementById('recordView').classList.toggle('hidden', view !== 'record');
  document.getElementById('trailsView').classList.toggle('hidden', view !== 'trails');
  document.getElementById('profileView').classList.toggle('hidden', view !== 'profile');
  document.getElementById('helpView').classList.toggle('hidden', view !== 'help');
  document.querySelectorAll('.nav-pill').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });

  if (view === 'trails') {
    loadTrails();
  } else if (view === 'record') {
    renderTrackerView({ fitBounds: true });
  } else if (view === 'profile') {
    renderProfileView();
  } else if (view === 'home') {
    homeMap?.resize();
    homeMap?.fitAll();
  }
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function buildCertificateSvg(cert) {
  const dateText = new Date(cert.awardedAt).toLocaleDateString();
  const safeName = String(cert.riderName || 'Rider').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const safeHandle = String(cert.riderHandle || '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 620" width="900" height="620">
  <rect width="900" height="620" fill="#f8faf6"/>
  <rect x="24" y="24" width="852" height="572" rx="18" fill="#ffffff" stroke="#0f766e" stroke-width="5"/>
  <rect x="38" y="38" width="824" height="544" rx="12" fill="none" stroke="#ea580c" stroke-width="2" stroke-dasharray="6 4"/>
  <circle cx="450" cy="112" r="42" fill="#0f766e"/>
  <text x="450" y="121" text-anchor="middle" font-family="sans-serif" font-size="24" font-weight="800" fill="#ffffff">LV ${cert.milestoneLevel}</text>
  <text x="450" y="186" text-anchor="middle" font-family="sans-serif" font-size="16" font-weight="700" fill="#0f766e" letter-spacing="3">OPEN BERM OFFICIAL ACHIEVEMENT CERTIFICATE</text>
  <text x="450" y="252" text-anchor="middle" font-family="Georgia, serif" font-size="42" font-weight="700" fill="#111c16">${safeName}</text>
  <text x="450" y="286" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#3d4f43">${safeHandle}</text>
  <text x="450" y="346" text-anchor="middle" font-family="sans-serif" font-size="20" fill="#111c16">Awarded for reaching Milestone Level ${cert.milestoneLevel}</text>
  <text x="450" y="378" text-anchor="middle" font-family="sans-serif" font-size="17" fill="#ea580c" font-weight="700">Includes +2 Bonus Free Rider Levels!</text>
  <rect x="140" y="418" width="620" height="82" rx="12" fill="#f0fdfa" stroke="#ccebe4"/>
  <text x="245" y="452" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#3d4f43">LIFETIME MILES</text>
  <text x="245" y="482" text-anchor="middle" font-family="sans-serif" font-size="22" font-weight="800" fill="#111c16">${cert.lifetimeMiles} mi</text>
  <text x="450" y="452" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#3d4f43">LIFETIME CLIMB</text>
  <text x="450" y="482" text-anchor="middle" font-family="sans-serif" font-size="22" font-weight="800" fill="#111c16">${Number(cert.lifetimeElevationFt).toLocaleString()} ft</text>
  <text x="655" y="452" text-anchor="middle" font-family="sans-serif" font-size="13" fill="#3d4f43">TOTAL RIDES</text>
  <text x="655" y="482" text-anchor="middle" font-family="sans-serif" font-size="22" font-weight="800" fill="#111c16">${cert.ridesCount}</text>
  <text x="450" y="548" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#3d4f43">Issued on ${dateText} · Verified by Open Berm</text>
</svg>`;
}

function openCertificateModal(cert, { celebratory = false } = {}) {
  document.getElementById('certificateModalBadge').textContent = celebratory
    ? `Milestone Unlocked! +${cert.bonusAwarded || 2} Bonus Free Levels`
    : 'Official Milestone Award';
  document.getElementById('certificateModalTitle').textContent = cert.title;

  document.getElementById('certificateModalBody').innerHTML = `
    <div class="certificate-frame">
      <div class="certificate-seal">LV ${cert.milestoneLevel}</div>
      <div class="promo-badge">Open Berm Official Online Certificate</div>
      <h2 style="margin:8px 0 4px;font-size:1.85rem;">${esc(cert.riderName)}</h2>
      <div class="muted-sm">${esc(cert.riderHandle)}</div>
      <p style="margin:14px 0 6px;font-size:1.05rem;">
        Recognized for reaching <strong>Level ${cert.milestoneLevel}</strong> through consistent trail riding, distance, and climbing.
      </p>
      <p style="margin:0;color:var(--accent);font-weight:700;">
        Includes +${cert.bonusAwarded || 2} Bonus Free Rider Levels!
      </p>
      <div class="certificate-stats-row">
        <div><small class="muted-sm">Lifetime Miles</small><div><strong>${cert.lifetimeMiles} mi</strong></div></div>
        <div><small class="muted-sm">Lifetime Climb</small><div><strong>${Number(cert.lifetimeElevationFt).toLocaleString()} ft</strong></div></div>
        <div><small class="muted-sm">Total Rides</small><div><strong>${cert.ridesCount}</strong></div></div>
      </div>
      <div class="muted-sm">Issued ${new Date(cert.awardedAt).toLocaleDateString()} · Certificate ID: ${esc(cert.id)}</div>
    </div>
    <div style="display:flex;gap:12px;justify-content:flex-end;flex-wrap:wrap;margin-top:16px;">
      <button class="btn-secondary" id="downloadCertSvgBtn" type="button">Download Certificate (SVG)</button>
      <button class="btn-primary" id="printCertBtn" type="button">Print / Save as PDF</button>
    </div>
  `;

  document.getElementById('printCertBtn')?.addEventListener('click', () => window.print());
  document.getElementById('downloadCertSvgBtn')?.addEventListener('click', () => {
    const svg = buildCertificateSvg(cert);
    const blob = new Blob([svg], { type: 'image/svg+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `open-berm-level-${cert.milestoneLevel}-certificate.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  openModal('certificateModal');
}

function renderProfileView() {
  const container = document.getElementById('profileDashboard');
  const user = getCurrentUser();
  if (!container || !user) return;
  const prog = user.progression || {
    level: 1,
    rankTitle: 'Trail Newcomer',
    totalXp: 0,
    milesXp: 0,
    elevationXp: 0,
    frequencyXp: 0,
    xpIntoLevel: 0,
    xpForNextLevel: 100,
    lifetimeMiles: 0,
    lifetimeElevationFt: 0,
    ridesCount: 0,
    activeWeeks: 0,
    bonusLevels: 0,
    nextMilestone: 50,
    levelsToNextMilestone: 49,
    certificates: [],
  };
  const myRides = state.rides.filter((r) => r.authorId === user.id);

  container.innerHTML = `
    <div class="profile-stack">
      <div class="card level-hero-card">
        <div class="level-hero-top">
          <div style="display:flex;align-items:center;gap:16px;">
            <span class="avatar-md" style="width:62px;height:62px;font-size:1.3rem;background:${esc(user.avatarColor)}">${esc(user.initials)}</span>
            <div>
              <h1 style="margin:0 0 4px;font-size:1.65rem;">${esc(user.name)}</h1>
              <div class="muted-sm">${esc(user.handle)} · <strong>${esc(prog.rankTitle)}</strong> · ${prog.bonusLevels} Bonus Free Levels Earned</div>
            </div>
          </div>
          <div class="level-badge-big">
            <small>Rider Level</small>
            <strong>Level ${prog.level}</strong>
          </div>
        </div>

        <div class="xp-track" aria-label="Level XP progress">
          <div class="xp-fill" style="width:${prog.xpIntoLevel}%"></div>
        </div>
        <div style="display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap;">
          <span><strong>${prog.xpIntoLevel} / ${prog.xpForNextLevel} XP</strong> toward Level ${prog.level + 1} (${prog.totalXp.toLocaleString()} Total XP)</span>
          <span style="color:var(--primary);font-weight:700;">
            ${prog.levelsToNextMilestone} level${prog.levelsToNextMilestone === 1 ? '' : 's'} to Level ${prog.nextMilestone} (Online Certificate + 2 Bonus Levels!)
          </span>
        </div>
      </div>

      <div class="lifetime-stats-grid">
        <div class="card stat-card-lg">
          <small>Lifetime Miles</small>
          <strong>${prog.lifetimeMiles.toLocaleString()} mi</strong>
          <div class="muted-sm">+${prog.milesXp.toLocaleString()} XP (10 XP / mile)</div>
        </div>
        <div class="card stat-card-lg">
          <small>Lifetime Elevation</small>
          <strong>${prog.lifetimeElevationFt.toLocaleString()} ft</strong>
          <div class="muted-sm">+${prog.elevationXp.toLocaleString()} XP (1 XP / 25 ft)</div>
        </div>
        <div class="card stat-card-lg">
          <small>Total Rides Logged</small>
          <strong>${prog.ridesCount}</strong>
          <div class="muted-sm">40 XP per ride logged</div>
        </div>
        <div class="card stat-card-lg">
          <small>Riding Frequency</small>
          <strong>${prog.activeWeeks} Active Weeks</strong>
          <div class="muted-sm">+${prog.frequencyXp.toLocaleString()} XP total frequency bonus</div>
        </div>
        <div class="card stat-card-lg">
          <small>Lifetime Air Time</small>
          <strong>${prog.lifetimeAirTimeSec ?? 0}s</strong>
          <div class="muted-sm">Best single ride: ${prog.bestRideAirTimeSec ?? 0}s</div>
        </div>
      </div>

      <div class="card" style="padding:24px;">
        <div class="card-head-row">
          <div>
            <h2 style="margin:0 0 4px;">This Week's Riding Goals</h2>
            <p class="muted-sm">Set how many miles, how many rides, and how much climbing you aim for each week.</p>
          </div>
          <button class="btn-secondary" id="profileEditGoalsBtn" type="button">Edit Goals</button>
        </div>
        ${renderGoalsMarkup(user.goals)}
      </div>

      <div class="card" style="padding:24px;">
        <div class="card-head-row">
          <div>
            <h2 style="margin:0 0 4px;">My Online Certificates (Every 50 Levels)</h2>
            <p class="muted-sm">Reach Level 50, 100, 150, and beyond to earn an official certificate plus +2 Bonus Free Levels each time.</p>
          </div>
          <button class="btn-primary" id="profilePostRideBtn" type="button">+ Post Ride to Level Up</button>
        </div>

        ${
          prog.certificates.length
            ? `<div class="certificate-grid">
                ${prog.certificates
                  .map(
                    (c, idx) => `
                      <div class="certificate-card">
                        <span class="promo-badge">Milestone Level ${c.milestoneLevel}</span>
                        <strong style="font-size:1.05rem;">${esc(c.title)}</strong>
                        <div class="muted-sm">${c.lifetimeMiles} mi · ${Number(c.lifetimeElevationFt).toLocaleString()} ft · +2 Bonus Levels</div>
                        <button class="btn-primary" data-open-cert="${idx}" type="button">View / Print Certificate</button>
                      </div>
                    `
                  )
                  .join('')}
              </div>`
            : `<div class="empty-state" style="padding:24px 12px;">
                 <p style="margin:0 0 8px;"><strong>No certificates yet — you are ${prog.levelsToNextMilestone} level(s) away from Level ${prog.nextMilestone}!</strong></p>
                 <p class="muted-sm">Post rides to add miles, elevation, and weekly consistency XP.</p>
               </div>`
        }
      </div>

      <div class="card" style="padding:24px;">
        <h2 style="margin:0 0 12px;">My Logged Rides (${myRides.length})</h2>
        <div style="display:flex;flex-direction:column;gap:10px;">
          ${
            myRides.length
              ? myRides
                  .map(
                    (r) => `
                      <div class="card" style="padding:14px 16px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
                        <div>
                          <strong>${esc(r.title)}</strong>
                          <div class="muted-sm">${esc(TYPE_LABELS[r.rideType])} · ${r.distanceMiles} mi · +${r.elevationGainFt} ft · ${esc(r.privacy)}</div>
                        </div>
                        <button class="btn-secondary" data-jump-home-ride="${esc(r.id)}" type="button">View on Home Feed</button>
                      </div>
                    `
                  )
                  .join('')
              : '<p class="muted-sm">You have not posted any rides yet.</p>'
          }
        </div>
      </div>

      <div class="card danger-zone-card" style="padding:24px;display:flex;flex-direction:column;gap:16px;">
        <div class="card-head-row">
          <div>
            <h2 style="margin:0 0 4px;">Account, Privacy &amp; Safety</h2>
            <p class="muted-sm">Signed in as <strong>${esc(user.name)}</strong>${state.authToken ? ' · Active session' : ''}</p>
          </div>
          <div style="display:flex;gap:10px;flex-wrap:wrap;">
            <button class="btn-secondary" id="profileAuthBtn" type="button">${state.authToken ? 'Switch / Sign Out' : 'Sign In / Register'}</button>
            <button class="btn-danger" id="openDeleteAccountBtn" type="button">Delete My Account</button>
          </div>
        </div>

        <div>
          <strong style="font-size:0.92rem;">Blocked Riders (${(user.blockedUsers || []).length})</strong>
          <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;">
            ${
              (user.blockedUsers || []).length
                ? (user.blockedUsers || [])
                    .map((blockedId) => {
                      const bUser = getUserById(blockedId);
                      return `
                        <div class="blocked-rider-row">
                          <span><strong>${esc(bUser?.name || blockedId)}</strong> <span class="muted-sm">${esc(bUser?.handle || '')}</span></span>
                          <button class="btn-secondary" data-unblock-user="${esc(blockedId)}" type="button">Unblock</button>
                        </div>
                      `;
                    })
                    .join('')
                : '<p class="muted-sm" style="margin:0;">You have not blocked any riders.</p>'
            }
          </div>
        </div>

        <div class="footer-links">
          <a href="/privacy.html">Privacy Policy</a>
          <a href="/terms.html">Terms of Service</a>
          <a href="/support.html">Support</a>
        </div>
      </div>
    </div>
  `;

  document.getElementById('profilePostRideBtn')?.addEventListener('click', () => openPostRideModal());
  document.getElementById('profileEditGoalsBtn')?.addEventListener('click', () => openGoalsModal());
  document.getElementById('profileAuthBtn')?.addEventListener('click', async () => {
    if (state.authToken) {
      await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
      state.authToken = '';
      localStorage.removeItem('openberm_token');
    }
    openAuthModal('login');
  });
  document.getElementById('openDeleteAccountBtn')?.addEventListener('click', () => {
    document.getElementById('deleteAccountSummary').textContent =
      `Permanently delete ${user.name} (${user.handle}) and all posted rides, comments, and sessions?`;
    openModal('deleteAccountModal');
  });
  container.querySelectorAll('[data-unblock-user]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api('/api/users/unblock', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: state.currentUserId, targetId: btn.dataset.unblockUser }),
      });
      await loadState();
    });
  });
  container.querySelectorAll('[data-open-cert]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cert = prog.certificates[Number(btn.dataset.openCert)];
      if (cert) openCertificateModal(cert);
    });
  });
  container.querySelectorAll('[data-jump-home-ride]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchView('home');
      highlightAndScrollToRide(btn.dataset.jumpHomeRide);
    });
  });
}

function openModal(id) {
  document.getElementById(id).classList.remove('hidden');
}

function openGoalsModal() {
  const user = getCurrentUser();
  const g = user?.goals || {};
  document.getElementById('goalMilesInput').value = g.weeklyMilesTarget ?? 25;
  document.getElementById('goalRidesInput').value = g.weeklyRidesTarget ?? 3;
  document.getElementById('goalElevationInput').value = g.weeklyElevationTarget ?? 1500;
  openModal('goalsModal');
}

async function openPhoneViewModal() {
  const user = getCurrentUser();
  const g = user?.goals || {};
  const p = user?.progression || {};
  const body = document.getElementById('phoneViewBody');

  let net = { localUrl: window.location.origin, lanUrls: [] };
  try {
    net = await api('/api/network-info');
  } catch {
    // fallback to current origin
  }
  const phoneUrl = net.lanUrls?.[0] || window.location.origin;

  body.innerHTML = `
    <div class="phone-preview-shell">
      <div class="phone-preview-hero">
        <div style="font-size:0.75rem;opacity:0.88;text-transform:uppercase;letter-spacing:0.05em;">Open Berm Mobile Glance</div>
        <strong style="font-size:1.2rem;display:block;margin:2px 0;">${esc(user.name)} · Level ${p.level || 1}</strong>
        <div style="font-size:0.82rem;opacity:0.9;">${esc(p.rankTitle || 'Trail Rider')}</div>
        <div class="mobile-glance-grid">
          <div class="mobile-glance-tile">
            <small>This Week</small>
            <strong>${g.weeklyMilesDone ?? 0} / ${g.weeklyMilesTarget ?? 25} mi</strong>
          </div>
          <div class="mobile-glance-tile">
            <small>Rides / Wk</small>
            <strong>${g.weeklyRidesDone ?? 0} / ${g.weeklyRidesTarget ?? 3}</strong>
          </div>
          <div class="mobile-glance-tile">
            <small>Lifetime Miles</small>
            <strong>${(p.lifetimeMiles ?? 0).toLocaleString()} mi</strong>
          </div>
          <div class="mobile-glance-tile">
            <small>Total Climb</small>
            <strong>${(p.lifetimeElevationFt ?? 0).toLocaleString()} ft</strong>
          </div>
          <div class="mobile-glance-tile">
            <small>Air Time (7d)</small>
            <strong>${g.weeklyAirTimeSec ?? 0}s</strong>
          </div>
          <div class="mobile-glance-tile">
            <small>Lifetime Air Time</small>
            <strong>${p.lifetimeAirTimeSec ?? 0}s</strong>
          </div>
        </div>
      </div>
      <div class="phone-preview-body">
        ${renderGoalsMarkup(g)}
      </div>
    </div>

    <div class="payment-detail-box">
      <strong>Open This on Your Phone (Same Wi-Fi)</strong>
      <div style="margin:6px 0;word-break:break-all;">
        <a href="${esc(phoneUrl)}" target="_blank" rel="noopener noreferrer"><strong>${esc(phoneUrl)}</strong></a>
      </div>
      <ol style="margin:6px 0 0;padding-left:20px;font-size:0.88rem;">
        <li>Open that address in Safari (iPhone) or Chrome (Android) while on the same Wi-Fi.</li>
        <li>Tap <strong>Share → Add to Home Screen</strong> (iPhone) or <strong>Menu → Install App</strong> (Android) so Open Berm works like a phone app!</li>
        <li>When you open it on your phone, your weekly miles, rides, lifetime miles, and level appear right at the top.</li>
      </ol>
    </div>
  `;

  openModal('phoneViewModal');
}

function closeModal(id) {
  document.getElementById(id).classList.add('hidden');
}


const TRACKED_RIDES_STORAGE_KEY = 'openberm_tracked_rides';

function hasActiveTrackedSession() {
  return Boolean(
    trackerSession &&
      (trackerSession.status === 'recording' ||
        trackerSession.status === 'paused' ||
        (trackerSession.points?.length || 0) > 0 ||
        (trackerSession.elapsedMs || 0) > 0)
  );
}

function buildLiveActiveTrackedRecord() {
  const user = getCurrentUser();
  const prefill = buildRidePrefillFromSession(trackerSession, {
    regionId: user?.homeRegion || 'bentonville',
  });
  return {
    ...prefill,
    id: '__active_tracker__',
    finishedAt: new Date().toISOString(),
    isLiveSession: true,
    posted: false,
  };
}

function updateQuickPostTrackedButton() {
  const btn = document.getElementById('quickPostTrackedBtn');
  if (!btn) return;
  const hasReady = hasActiveTrackedSession() || getSavedTrackedRides().some((r) => !r.posted);
  btn.classList.toggle('hidden', !hasReady);
}

function getSavedTrackedRides() {
  try {
    const raw = JSON.parse(localStorage.getItem(TRACKED_RIDES_STORAGE_KEY) || '[]');
    return sortTrackedRidesNewestFirst(Array.isArray(raw) ? raw : []);
  } catch {
    return [];
  }
}

function saveTrackedRideRecord(record) {
  const list = getSavedTrackedRides().filter((r) => r.id !== record.id);
  list.unshift(record);
  const sorted = sortTrackedRidesNewestFirst(list).slice(0, 50);
  try {
    localStorage.setItem(TRACKED_RIDES_STORAGE_KEY, JSON.stringify(sorted));
  } catch {
    // ignore storage quota errors
  }
  return sorted;
}

function markTrackedRidePosted(trackedId) {
  if (!trackedId) return;
  const list = getSavedTrackedRides().map((r) => (r.id === trackedId ? { ...r, posted: true } : r));
  try {
    localStorage.setItem(TRACKED_RIDES_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
}

function deleteTrackedRideRecord(trackedId) {
  const list = getSavedTrackedRides().filter((r) => r.id !== trackedId);
  try {
    localStorage.setItem(TRACKED_RIDES_STORAGE_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
  return list;
}

function resolveTrackedRecordById(id) {
  if (!id) return null;
  if (id === '__active_tracker__') {
    return hasActiveTrackedSession() ? buildLiveActiveTrackedRecord() : null;
  }
  return getSavedTrackedRides().find((r) => r.id === id) || null;
}

function renderTrackedRidePicker(selectedId = null) {
  const selectEl = document.getElementById('trackedRidePickerSelect');
  const quickListEl = document.getElementById('trackedRideQuickList');
  const pickerBox = document.getElementById('trackedRidePickerBox');
  if (!selectEl || !quickListEl || !pickerBox) return;

  const saved = getSavedTrackedRides(); // Already newest first!
  const pickerItems = hasActiveTrackedSession() ? [buildLiveActiveTrackedRecord(), ...saved] : saved;

  selectEl.innerHTML = [
    ...pickerItems.map((r, idx) => {
      const when = r.isLiveSession
        ? 'Just Tracked (Current GPS Session)'
        : r.finishedAt
          ? formatTimeAgo(r.finishedAt)
          : 'Recent';
      const prefix = r.isLiveSession ? '⚡ ' : idx === 0 ? '★ Most Recent · ' : '';
      const postedLabel = r.posted ? ' [Posted ✓]' : '';
      return `<option value="${esc(r.id)}" ${r.id === selectedId ? 'selected' : ''}>${prefix}${esc(r.title)} · ${r.distanceMiles} mi · ${when}${postedLabel}</option>`;
    }),
    `<option value="" ${!selectedId ? 'selected' : ''}>Manual / Custom Ride (Enter Details Below)</option>`,
  ].join('');

  if (!pickerItems.length) {
    quickListEl.innerHTML = '<div class="muted-sm">No tracked rides saved yet — tap <strong>+ Track New Ride (GPS)</strong> or type your ride below.</div>';
    return;
  }

  quickListEl.innerHTML = pickerItems
    .map((r, idx) => {
      const when = r.isLiveSession
        ? 'Just Tracked (Current GPS Session)'
        : r.finishedAt
          ? new Date(r.finishedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
          : '';
      const active = r.id === selectedId;
      return `
        <button class="tracked-quick-item ${active ? 'selected' : ''}" data-pick-tracked="${esc(r.id)}" type="button">
          <div style="min-width:0;">
            <strong>${r.isLiveSession ? '⚡ ' : idx === 0 ? '★ ' : ''}${esc(r.title)}</strong>
            <div class="muted-sm">${esc(when)} · ${r.distanceMiles} mi · +${r.elevationGainFt} ft · ${r.durationMin}m</div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-shrink:0;">
            ${r.posted ? '<span class="posted-chip">Posted ✓</span>' : '<span class="promo-badge" style="margin:0;">Ready</span>'}
          </div>
        </button>
      `;
    })
    .join('');
}

function applyTrackedRideToComposer(prefill = null, { fitRoute = true } = {}) {
  const user = getCurrentUser();
  const regionId = user?.homeRegion || 'bentonville';
  const regionObj = state.regions.find((r) => r.id === regionId) || state.regions[0] || { id: 'bentonville', name: 'Bentonville, AR', lat: 36.3729, lng: -94.2088 };

  state.postFromTracker = Boolean(prefill?.fromTracker || state.selectedTrackedRideId);
  const trackedBanner = document.getElementById('trackedRideBanner');
  if (trackedBanner) trackedBanner.classList.toggle('hidden', !state.postFromTracker);

  document.getElementById('rideTitleInput').value = prefill?.title || '';
  document.getElementById('rideTypeInput').value = prefill?.rideType || 'mtb';
  document.getElementById('rideDifficultyInput').value = prefill?.difficulty || 'Intermediate';
  document.getElementById('rideDistanceInput').value = prefill?.distanceMiles ?? 12.4;
  document.getElementById('rideElevationInput').value = prefill?.elevationGainFt ?? 1350;
  document.getElementById('rideDurationInput').value = prefill?.durationMin ?? 75;
  document.getElementById('rideAirTimeInput').value = prefill?.airTimeSec ?? 0;
  document.getElementById('rideDescInput').value = prefill?.description || '';
  document.getElementById('rideLocationNameInput').value =
    prefill?.locationName || `${regionObj.name} Trailhead`;

  state.composerLocation = {
    region: regionObj.id,
    lat: prefill?.lat ?? regionObj.lat,
    lng: prefill?.lng ?? regionObj.lng,
    route: prefill?.route || null,
  };
  document.getElementById('rideRegionSelect').value = regionObj.id;
  updateComposerCoordsReadout();
  refreshComposerMap({ fitBounds: Boolean(fitRoute && prefill?.route?.length >= 2) });
}

function openPostRideModal(prefill = null) {
  state.pendingMedia = [];
  renderPendingMedia();

  const errEl = document.getElementById('postRideErrorMsg');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  const elevStatEl = document.getElementById('recalcElevationStatus');
  if (elevStatEl) elevStatEl.textContent = '';

  const saved = getSavedTrackedRides(); // Most recent first
  let activePrefill = prefill;
  if (!prefill && hasActiveTrackedSession()) {
    state.selectedTrackedRideId = '__active_tracker__';
    activePrefill = buildLiveActiveTrackedRecord();
  } else if (prefill?.id && saved.some((r) => r.id === prefill.id)) {
    state.selectedTrackedRideId = prefill.id;
  } else if (!prefill && saved.length > 0) {
    const newest = saved.find((r) => !r.posted) || saved[0];
    state.selectedTrackedRideId = newest.id;
    activePrefill = newest;
  } else {
    state.selectedTrackedRideId = null;
  }

  renderTrackedRidePicker(state.selectedTrackedRideId);
  applyTrackedRideToComposer(activePrefill, { fitRoute: false });

  // Reset privacy to public
  document.querySelectorAll('input[name="ridePrivacy"]').forEach((r) => {
    r.checked = r.value === 'public';
    r.closest('.privacy-card').classList.toggle('selected', r.checked);
  });

  openModal('postRideModal');
  document.querySelector('#postRideModal .modal-card')?.scrollTo?.(0, 0);

  requestAnimationFrame(() => {
    const canvas = document.getElementById('composerMapCanvas');
    if (!composerMap) {
      composerMap = new TopoMap(canvas, {
        interactivePinMode: true,
        showHud: false,
        onMapClick: (coords) => {
          if (!Array.isArray(state.composerLocation.route) || !state.composerLocation.route.length) {
            state.composerLocation.lat = coords.lat;
            state.composerLocation.lng = coords.lng;
            state.composerLocation.route = [coords];
          } else {
            state.composerLocation.route.push(coords);
          }
          updateComposerCoordsReadout();
          refreshComposerMap();
        },
      });
    }
    composerMap.resize();
    refreshComposerMap({ fitBounds: Boolean(activePrefill?.route?.length >= 2) });
  });
}

function updateComposerCoordsReadout() {
  document.getElementById('rideCoordsReadout').textContent =
    `${state.composerLocation.lat.toFixed(4)}, ${state.composerLocation.lng.toFixed(4)}`;
}

function refreshComposerMap({ fitBounds = false } = {}) {
  if (!composerMap) return;
  const { lat, lng, route } = state.composerLocation;
  composerMap.setData({
    center: { lat, lng },
    pins: [{ id: 'new-pin', title: 'Ride Pin', lat, lng, color: '#ea580c' }],
    routes: route ? [{ id: 'new-route', difficulty: 'Intermediate', route }] : [],
    fitBounds,
  });
}

function renderPendingMedia() {
  const grid = document.getElementById('uploadPreviewGrid');
  grid.innerHTML = state.pendingMedia
    .map((m, idx) => {
      const src = apiUrl(m.url);
      const inner =
        m.kind === 'video'
          ? `<video src="${esc(src)}" muted playsinline webkit-playsinline></video>`
          : `<img src="${esc(src)}" alt="${esc(m.name)}" />`;
      return `
        <div class="upload-thumb">
          ${inner}
          <button class="remove-media-btn" data-remove-media="${idx}" type="button" aria-label="Remove">&times;</button>
        </div>
      `;
    })
    .join('');
}

async function handleMediaFiles(fileList) {
  const submitBtn = document.getElementById('submitRideBtn');
  submitBtn.disabled = true;
  submitBtn.textContent = 'Uploading media...';
  try {
    for (const file of Array.from(fileList)) {
      if (isFirebaseEnabled()) {
        if (state.pendingMedia.length >= 4) {
          throw new Error('Up to 4 compressed photos can be attached per ride.');
        }
        const data = await firebaseUploadMedia(file);
        state.pendingMedia.push(data);
        continue;
      }
      const res = await fetch(apiUrl('/api/upload'), {
        method: 'POST',
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'X-Filename': file.name,
        },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      state.pendingMedia.push(data);
    }
    renderPendingMedia();
  } catch (err) {
    alert(err.message);
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Publish Ride';
  }
}

function openRiderProfile(userId) {
  const rider = getUserById(userId);
  if (!rider) return;
  const currentUser = getCurrentUser();
  const isSelf = rider.id === currentUser.id;
  const isFollowing = currentUser.following.includes(rider.id);
  const riderRides = state.rides.filter((r) => r.authorId === rider.id);

  document.getElementById('riderProfileTitle').textContent = `${rider.name} — Level ${rider.progression?.level || 1}`;
  document.getElementById('riderProfileBody').innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;">
      <div style="display:flex;align-items:center;gap:12px;">
        <span class="avatar-md" style="background:${esc(rider.avatarColor)}">${esc(rider.initials)}</span>
        <div>
          <strong>${esc(rider.name)}</strong> <span class="level-chip-sm">Lv ${rider.progression?.level || 1}</span> <span class="muted-sm">${esc(rider.handle)}</span>
          <div class="muted-sm">${esc(rider.progression?.rankTitle || 'Trail Rider')} · ${rider.progression?.lifetimeMiles || 0} mi · ${rider.followerCount} follower${rider.followerCount === 1 ? '' : 's'}</div>
        </div>
      </div>
      ${
        !isSelf
          ? `<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
               <button class="follow-btn ${isFollowing ? 'following' : ''}" id="profileFollowBtn" type="button">
                 ${isFollowing ? 'Following' : '+ Follow'}
               </button>
               <button class="btn-ghost-sm" id="profileBlockBtn" type="button">Block Rider</button>
             </div>`
          : ''
      }
    </div>
    <p>${esc(rider.bio)}</p>
    <h4>Visible Rides (${riderRides.length})</h4>
    <div style="display:flex;flex-direction:column;gap:8px;">
      ${
        riderRides.length
          ? riderRides
              .map(
                (r) => `
                  <div class="card" style="padding:10px 12px;">
                    <strong>${esc(r.title)}</strong>
                    <div class="muted-sm">${esc(TYPE_LABELS[r.rideType])} · ${r.distanceMiles} mi · ${
                      r.privacy === 'hide_location' && !isSelf
                        ? 'Location hidden'
                        : esc(r.location?.name || 'Trail ride')
                    }</div>
                  </div>
                `
              )
              .join('')
          : '<p class="muted-sm">No visible rides yet.</p>'
      }
    </div>
  `;

  document.getElementById('profileFollowBtn')?.addEventListener('click', async () => {
    await api('/api/follow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ followerId: state.currentUserId, targetId: rider.id }),
    });
    await loadState();
    openRiderProfile(rider.id);
  });

  document.getElementById('profileBlockBtn')?.addEventListener('click', async () => {
    if (!confirm(`Block ${rider.name}? Their rides and comments will be hidden from your feed.`)) return;
    await api('/api/users/block', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: state.currentUserId, targetId: rider.id }),
    });
    closeModal('riderProfileModal');
    await loadState();
  });

  openModal('riderProfileModal');
}

function openAuthModal(tab = 'login') {
  const isReg = tab === 'register';
  document.getElementById('authTabLogin').classList.toggle('active', !isReg);
  document.getElementById('authTabRegister').classList.toggle('active', isReg);
  document.getElementById('loginForm').classList.toggle('hidden', isReg);
  document.getElementById('registerForm').classList.toggle('hidden', !isReg);
  document.getElementById('authErrorMsg').classList.add('hidden');
  document.getElementById('regErrorMsg').classList.add('hidden');
  openModal('authModal');
}

function bindEvents() {
  // Navigation & Easy Shortcuts
  document.getElementById('brandBtn').addEventListener('click', () => switchView('home'));
  document.querySelectorAll('.nav-pill').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  document.querySelectorAll('[data-jump-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.jumpView));
  });
  document.getElementById('openTrackRideBtn').addEventListener('click', () => switchView('record'));
  document.getElementById('quickTrackRideBtn').addEventListener('click', () => switchView('record'));
  document.getElementById('quickPostTrackedBtn')?.addEventListener('click', () => openPostRideModal());
  document.getElementById('sidebarExploreBtn').addEventListener('click', () => switchView('trails'));
  document.getElementById('quickPostRideBtn').addEventListener('click', () => openPostRideModal());
  document.getElementById('quickGoalsBtn').addEventListener('click', () => openGoalsModal());
  document.getElementById('openGoalsBtn').addEventListener('click', () => openGoalsModal());
  document.getElementById('goalsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    await api('/api/users/goals', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: state.currentUserId,
        weeklyMilesTarget: Number(document.getElementById('goalMilesInput').value),
        weeklyRidesTarget: Number(document.getElementById('goalRidesInput').value),
        weeklyElevationTarget: Number(document.getElementById('goalElevationInput').value),
      }),
    });
    closeModal('goalsModal');
    await loadState();
  });
  document.getElementById('helpPostRideBtn').addEventListener('click', () => openPostRideModal());
  document.getElementById('helpOpenPhoneBtn')?.addEventListener('click', () => openPhoneViewModal());

  // Feed tabs & filters
  document.getElementById('tabFollowing').addEventListener('click', () => {
    state.feedTab = 'following';
    renderFeed();
  });
  document.getElementById('tabMyRides').addEventListener('click', () => {
    state.feedTab = 'mine';
    renderFeed();
  });
  document.getElementById('findRiderInput')?.addEventListener('input', (e) => {
    state.riderSearch = e.target.value;
    renderSidebar();
  });
  document.getElementById('feedTypeFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-chip');
    if (!btn) return;
    state.feedType = btn.dataset.type;
    document.querySelectorAll('.filter-chip').forEach((c) => c.classList.toggle('active', c === btn));
    renderFeed();
  });
  document.getElementById('feedSearchInput').addEventListener('input', (e) => {
    state.feedSearch = e.target.value;
    renderFeed();
  });

  document.getElementById('resetHomeMapBtn').addEventListener('click', () => homeMap?.fitAll());
  document.getElementById('resetTrailsMapBtn').addEventListener('click', () => trailsMap?.fitAll());
  document.getElementById('trailsZoomInBtn').addEventListener('click', () => trailsMap?.zoomIn());
  document.getElementById('trailsZoomOutBtn').addEventListener('click', () => trailsMap?.zoomOut());
  document.getElementById('trailsMapLayerHud').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-map-layer]');
    if (!btn) return;
    state.trailsMapLayer = btn.dataset.mapLayer;
    document.querySelectorAll('#trailsMapLayerHud .hud-pill').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    trailsMap?.setLayer(state.trailsMapLayer);
  });

  // Dropdowns
  const positionMobileDropdown = (triggerBtn, panel) => {
    if (!triggerBtn || !panel) return;
    if (window.innerWidth <= 720) {
      const rect = triggerBtn.getBoundingClientRect();
      panel.style.top = `${Math.max(56, Math.round(rect.bottom + 8))}px`;
    } else {
      panel.style.top = '';
    }
  };
  document.getElementById('notifBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    document.getElementById('accountPanel').classList.add('hidden');
    const panel = document.getElementById('notifPanel');
    panel.classList.toggle('hidden');
    if (!panel.classList.contains('hidden')) positionMobileDropdown(e.currentTarget, panel);
  });
  document.getElementById('accountBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    document.getElementById('notifPanel').classList.add('hidden');
    const panel = document.getElementById('accountPanel');
    panel.classList.toggle('hidden');
    if (!panel.classList.contains('hidden')) positionMobileDropdown(e.currentTarget, panel);
  });
  document.addEventListener('click', () => {
    document.getElementById('notifPanel').classList.add('hidden');
    document.getElementById('accountPanel').classList.add('hidden');
  });
  document.getElementById('notifPanel').addEventListener('click', (e) => e.stopPropagation());
  document.getElementById('accountPanel').addEventListener('click', (e) => e.stopPropagation());

  document.getElementById('markReadBtn').addEventListener('click', async () => {
    await api('/api/notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: state.currentUserId }),
    });
    await loadState();
  });

  document.getElementById('notifList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-jump-ride]');
    if (!btn) return;
    document.getElementById('notifPanel').classList.add('hidden');
    switchView('home');
    highlightAndScrollToRide(btn.dataset.jumpRide);
  });

  document.getElementById('accountList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-switch-user]');
    if (!btn) return;
    state.currentUserId = btn.dataset.switchUser;
    state.customCoords = null;
    document.getElementById('accountPanel').classList.add('hidden');
    await loadState();
  });

  // Modals
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.add('hidden');
    });
  });

  document.getElementById('openPostRideBtn').addEventListener('click', () => openPostRideModal());
  document.getElementById('openAuthBtn').addEventListener('click', () => {
    document.getElementById('accountPanel').classList.add('hidden');
    openAuthModal('login');
  });
  document.getElementById('openNewRiderBtn').addEventListener('click', () => {
    document.getElementById('accountPanel').classList.add('hidden');
    openModal('newRiderModal');
  });

  // Auth modal (Sign In / Register)
  document.getElementById('authTabLogin').addEventListener('click', () => openAuthModal('login'));
  document.getElementById('authTabRegister').addEventListener('click', () => openAuthModal('register'));
  document.getElementById('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('authErrorMsg');
    errEl.classList.add('hidden');
    try {
      const { user, token } = await api('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('loginUsernameInput').value,
          password: document.getElementById('loginPasswordInput').value,
        }),
      });
      state.currentUserId = user.id;
      state.authToken = token;
      localStorage.setItem('openberm_token', token);
      closeModal('authModal');
      e.target.reset();
      await loadState();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
  document.getElementById('registerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('regErrorMsg');
    errEl.classList.add('hidden');
    try {
      const usernameVal = document.getElementById('regNameInput').value;
      const { user, token } = await api('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: usernameVal,
          username: usernameVal,
          password: document.getElementById('regPasswordInput').value,
        }),
      });
      state.currentUserId = user.id;
      state.authToken = token;
      localStorage.setItem('openberm_token', token);
      closeModal('authModal');
      e.target.reset();
      await loadState();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  // Report modal
  document.getElementById('reportForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const targetType = document.getElementById('reportTargetTypeInput').value || 'ride';
    const targetId = document.getElementById('reportTargetIdInput').value;
    const baseReason = document.getElementById('reportReasonSelect').value;
    const notes = document.getElementById('reportNotesInput').value.trim();
    await api('/api/reports', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reporterId: state.currentUserId,
        targetType,
        targetId,
        reason: notes ? `${baseReason}: ${notes}` : baseReason,
      }),
    });
    closeModal('reportModal');
    e.target.reset();
    await loadState();
  });

  // Delete account confirmation
  document.getElementById('confirmDeleteAccountBtn').addEventListener('click', async () => {
    const deletedId = state.currentUserId;
    await api(`/api/users/${encodeURIComponent(deletedId)}`, { method: 'DELETE' });
    state.authToken = '';
    localStorage.removeItem('openberm_token');
    localStorage.removeItem('openberm_user');
    closeModal('deleteAccountModal');
    const remaining = state.users.find((u) => u.id !== deletedId);
    state.currentUserId = remaining ? remaining.id : 'alex';
    await loadState();
  });

  // New Rider form
  document.getElementById('newRiderForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const { user } = await api('/api/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: document.getElementById('newRiderName').value,
        bio: document.getElementById('newRiderBio').value,
      }),
    });
    state.currentUserId = user.id;
    closeModal('newRiderModal');
    e.target.reset();
    await loadState();
  });

  // Post Ride privacy cards
  document.getElementById('privacyOptions').addEventListener('change', (e) => {
    if (e.target.name !== 'ridePrivacy') return;
    document.querySelectorAll('.privacy-card').forEach((card) => {
      card.classList.toggle('selected', card.querySelector('input').checked);
    });
  });

  document.getElementById('rideRegionSelect').addEventListener('change', (e) => {
    const reg = state.regions.find((r) => r.id === e.target.value);
    if (!reg) return;
    state.composerLocation = { region: reg.id, lat: reg.lat, lng: reg.lng, route: null };
    document.getElementById('rideLocationNameInput').value = `${reg.name} Trailhead`;
    updateComposerCoordsReadout();
    refreshComposerMap();
  });

  document.getElementById('clearRoutePinsBtn').addEventListener('click', () => {
    const reg = state.regions.find((r) => r.id === state.composerLocation.region) || state.regions[0];
    state.composerLocation = { region: reg.id, lat: reg.lat, lng: reg.lng, route: null };
    updateComposerCoordsReadout();
    refreshComposerMap();
  });

  // Media upload input + drag/drop
  const mediaInput = document.getElementById('rideMediaInput');
  const dropzone = document.getElementById('uploadDropzone');
  mediaInput.addEventListener('change', (e) => {
    if (e.target.files?.length) handleMediaFiles(e.target.files);
    e.target.value = '';
  });
  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files?.length) handleMediaFiles(e.dataTransfer.files);
  });
  document.getElementById('uploadPreviewGrid').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-remove-media]');
    if (!btn) return;
    state.pendingMedia.splice(Number(btn.dataset.removeMedia), 1);
    renderPendingMedia();
  });

  // Submit new ride
  document.getElementById('postRideForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = document.getElementById('postRideErrorMsg');
    const submitBtn = document.getElementById('submitRideBtn');
    const quickPubBtn = document.getElementById('quickPublishTrackedBtn');
    if (errEl) {
      errEl.textContent = '';
      errEl.classList.add('hidden');
    }
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Publishing Ride...';
    }
    if (quickPubBtn) {
      quickPubBtn.disabled = true;
      quickPubBtn.textContent = 'Publishing...';
    }

    try {
      const privacy = document.querySelector('input[name="ridePrivacy"]:checked')?.value || 'public';
      const payload = {
        authorId: state.currentUserId,
        title: document.getElementById('rideTitleInput').value,
        description: document.getElementById('rideDescInput').value,
        rideType: document.getElementById('rideTypeInput').value,
        difficulty: document.getElementById('rideDifficultyInput').value,
        distanceMiles: Number(document.getElementById('rideDistanceInput').value),
        elevationGainFt: Number(document.getElementById('rideElevationInput').value),
        durationMin: Number(document.getElementById('rideDurationInput').value),
        airTimeSec: Number(document.getElementById('rideAirTimeInput').value),
        privacy,
        location: {
          name: document.getElementById('rideLocationNameInput').value,
          region: state.composerLocation.region,
          lat: state.composerLocation.lat,
          lng: state.composerLocation.lng,
          route: state.composerLocation.route,
        },
        media: state.pendingMedia,
      };
      const result = await api('/api/rides', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (state.selectedTrackedRideId === '__active_tracker__') {
        if (trackerSession.status === 'recording') {
          pauseTracker();
        } else {
          stopTrackerListeners();
        }
        if (trackerMotionActive) stopMotionAirSensor();
        const user = getCurrentUser();
        const record = {
          ...createTrackedRideRecord(trackerSession, {
            regionId: user?.homeRegion || 'bentonville',
          }),
          posted: true,
        };
        saveTrackedRideRecord(record);
        clearTrackerSession();
        state.selectedTrackedRideId = null;
      } else if (state.selectedTrackedRideId) {
        markTrackedRidePosted(state.selectedTrackedRideId);
        state.selectedTrackedRideId = null;
      }
      state.postFromTracker = false;
      renderSavedTrackedRidesList();
      updateQuickPostTrackedButton();
      closeModal('postRideModal');
      await loadState();
      switchView('home');
      if (result.ride?.id) {
        highlightAndScrollToRide(result.ride.id);
      }
      if (result.newlyEarnedCertificates?.length) {
        openCertificateModal(result.newlyEarnedCertificates[0], { celebratory: true });
      }
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || 'Could not publish ride. Please check your connection and try again.';
        errEl.classList.remove('hidden');
        errEl.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      } else {
        alert(err?.message || 'Could not publish ride.');
      }
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'Publish Ride';
      }
      if (quickPubBtn) {
        quickPubBtn.disabled = false;
        quickPubBtn.textContent = 'Publish Tracked Ride Now';
      }
    }
  });

  // Delegated Feed & Sidebar interactions
  document.addEventListener('click', async (e) => {
    const followBtn = e.target.closest('[data-follow-id]');
    if (followBtn) {
      await api('/api/follow', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          followerId: state.currentUserId,
          targetId: followBtn.dataset.followId,
        }),
      });
      await loadState();
      return;
    }

    const kudosBtn = e.target.closest('[data-kudos-ride]');
    if (kudosBtn) {
      await api(`/api/rides/${encodeURIComponent(kudosBtn.dataset.kudosRide)}/kudos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: state.currentUserId }),
      });
      await loadState();
      return;
    }

    const delBtn = e.target.closest('[data-delete-ride]');
    if (delBtn) {
      await api(
        `/api/rides/${encodeURIComponent(delBtn.dataset.deleteRide)}?userId=${encodeURIComponent(state.currentUserId)}`,
        { method: 'DELETE' }
      );
      await loadState();
      return;
    }

    const focusPinBtn = e.target.closest('[data-focus-pin]');
    if (focusPinBtn) {
      highlightAndScrollToRide(focusPinBtn.dataset.focusPin);
      return;
    }

    const profileBtn = e.target.closest('[data-open-profile]');
    if (profileBtn) {
      openRiderProfile(profileBtn.dataset.openProfile);
      return;
    }

    const reportBtn = e.target.closest('[data-report-ride]');
    if (reportBtn) {
      document.getElementById('reportTargetTypeInput').value = 'ride';
      document.getElementById('reportTargetIdInput').value = reportBtn.dataset.reportRide;
      openModal('reportModal');
      return;
    }

    const blockBtn = e.target.closest('[data-block-user]');
    if (blockBtn) {
      const targetId = blockBtn.dataset.blockUser;
      const targetName = blockBtn.dataset.blockName || 'this rider';
      if (!confirm(`Block ${targetName}? All their rides and comments will be hidden from your feed.`)) return;
      await api('/api/users/block', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: state.currentUserId, targetId }),
      });
      await loadState();
      return;
    }

    const lightboxTile = e.target.closest('[data-lightbox-kind]');
    if (lightboxTile && e.target.tagName !== 'VIDEO') {
      const kind = lightboxTile.dataset.lightboxKind;
      const src = lightboxTile.dataset.lightboxSrc;
      const caption = lightboxTile.dataset.lightboxCaption;
      document.getElementById('lightboxContent').innerHTML =
        kind === 'video'
          ? `<video src="${esc(src)}" controls autoplay playsinline webkit-playsinline></video>`
          : `<img src="${esc(src)}" alt="${esc(caption)}" />`;
      document.getElementById('lightboxCaption').textContent = caption;
      openModal('lightboxModal');
      return;
    }

    const trailCard = e.target.closest('[data-select-trail]');
    if (trailCard && state.trailsData) {
      state.selectedTrailId = trailCard.dataset.selectTrail;
      renderTrailsView({ fitBounds: false });
    }
  });

  document.addEventListener('change', async (e) => {
    const sel = e.target.closest('[data-privacy-select]');
    if (sel) {
      await api(`/api/rides/${encodeURIComponent(sel.dataset.privacySelect)}/privacy`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: state.currentUserId, privacy: sel.value }),
      });
      await loadState();
    }
  });

  document.addEventListener('submit', async (e) => {
    const form = e.target.closest('[data-comment-form]');
    if (!form) return;
    e.preventDefault();
    const input = form.querySelector('input');
    const text = input.value.trim();
    if (!text) return;
    await api(`/api/rides/${encodeURIComponent(form.dataset.commentForm)}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: state.currentUserId, text }),
    });
    input.value = '';
    await loadState();
  });

  // Home Map Explore & Expand Controls
  document.querySelectorAll('[data-home-map-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.homeMapMode = btn.dataset.homeMapMode;
      document.querySelectorAll('[data-home-map-mode]').forEach((b) => {
        b.classList.toggle('active', b === btn);
      });
      const isExplore = state.homeMapMode === 'explore';
      document.getElementById('homeExploreFilters').classList.toggle('hidden', !isExplore);
      document.getElementById('homeMapHeading').textContent = isExplore ? 'Explore New Trails' : 'Community Ride Map';
      document.getElementById('homeMapSubheading').textContent = isExplore
        ? 'Pan anywhere on the map to find matching trails'
        : 'Pan & zoom · click pins or explore trails';
      if (isExplore) {
        loadHomeExploreTrails({ fitBounds: true });
      } else {
        renderHomeExplorePanel();
        document.getElementById('homeMapHint').textContent = 'Click a pin to jump to the ride';
        updateHomeMap(getVisibleRidesForTab(state.feedTab));
      }
    });
  });

  document.getElementById('homeMapExpandBtn').addEventListener('click', () => {
    state.homeMapExpanded = !state.homeMapExpanded;
    document.getElementById('homeMapFrame').classList.toggle('expanded', state.homeMapExpanded);
    document.getElementById('homeMapExpandBtn').textContent = state.homeMapExpanded ? 'Shrink' : 'Expand';
    homeMap?.resize();
  });

  document.getElementById('homeExploreFilters').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-home-explore-type]');
    if (!btn) return;
    state.homeExploreType = btn.dataset.homeExploreType;
    document.querySelectorAll('#homeExploreFilters .filter-chip').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    loadHomeExploreTrails({ fitBounds: false });
  });

  // My Riding Style preference toggles
  document.getElementById('myStyleChips').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-style-type]');
    if (!btn) return;
    const type = btn.dataset.styleType;
    const user = getCurrentUser();
    const current = new Set(user?.favoriteTypes || ['mtb']);
    if (current.has(type) && current.size > 1) {
      current.delete(type);
    } else {
      current.add(type);
    }
    await api('/api/users/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: state.currentUserId, favoriteTypes: [...current] }),
    });
    await loadState();
    state.trailsType = 'my_style';
    document.getElementById('trailsTypeSelect').value = 'my_style';
    document.getElementById('styleSavedNotice').textContent = 'Saved! Showing trails matching your riding style.';
    loadTrails({ fitBounds: false });
  });

  document.getElementById('offlineOnlyToggle').addEventListener('click', () => {
    state.offlineOnly = !state.offlineOnly;
    renderTrailsView({ fitBounds: false });
  });

  // Nearby Trails toolbar & gate actions
  document.getElementById('trailsRegionSelect').addEventListener('change', (e) => {
    if (e.target.value !== 'custom') {
      state.customCoords = null;
      state.trailsRegion = e.target.value;
    }
    loadTrails();
  });
  document.getElementById('trailsRadiusSelect').addEventListener('change', (e) => {
    state.trailsRadius = Number(e.target.value);
    loadTrails();
  });
  document.getElementById('trailsTypeSelect').addEventListener('change', (e) => {
    state.trailsType = e.target.value;
    loadTrails();
  });
  document.getElementById('trailsDifficultySelect').addEventListener('change', (e) => {
    state.trailsDifficulty = e.target.value;
    loadTrails();
  });
  document.getElementById('trailsStatusSelect').addEventListener('change', (e) => {
    state.trailsStatus = e.target.value;
    loadTrails({ fitBounds: false });
  });

  document.getElementById('useGpsBtn').addEventListener('click', async () => {
    const btn = document.getElementById('useGpsBtn');
    const capGeo = window.Capacitor?.Plugins?.Geolocation;
    btn.textContent = 'Locating...';

    if (capGeo?.getCurrentPosition) {
      try {
        const pos = await capGeo.getCurrentPosition({ enableHighAccuracy: true, timeout: 6000 });
        btn.textContent = 'Use My Location';
        state.customCoords = {
          lat: Number(pos.coords.latitude.toFixed(5)),
          lng: Number(pos.coords.longitude.toFixed(5)),
        };
        populateRegionSelects();
        loadTrails();
        return;
      } catch {
        // Fall through to browser geolocation
      }
    }

    if (!navigator.geolocation) {
      btn.textContent = 'Use My Location';
      alert('Geolocation is not supported on this device. Choose a region from the dropdown.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        btn.textContent = 'Use My Location';
        state.customCoords = {
          lat: Number(pos.coords.latitude.toFixed(5)),
          lng: Number(pos.coords.longitude.toFixed(5)),
        };
        populateRegionSelects();
        loadTrails();
      },
      () => {
        btn.textContent = 'Use My Location';
        alert('Location access was denied or unavailable. Showing your selected riding region instead.');
      },
      { timeout: 6000 }
    );
  });

  initTrackerBindings();
}

const TRACKER_STORAGE_KEY = 'openberm_active_ride';
let trackerSession = loadSavedTrackerSession();
let trackerWatchId = null;
let trackerCapWatchId = null;
let trackerClockTimer = null;
let trackerDemoTimer = null;
let trackerWakeLock = null;
let trackerDemoStep = 0;
let trackerDemoAltM = 310;
let trackerDemoCenter = null;
let trackerMotionActive = false;
let trackerMotionHandler = null;
let trackerJumpDetector = createJumpDetector();
let trackerAutoJumpWanted = localStorage.getItem('openberm_auto_jump') !== '0';
let trackerTickCount = 0;
let trackerFollowGps = true;
let trackerLockNotifEnabled = localStorage.getItem('openberm_lock_notif') !== '0';
let trackerSwReg = null;
let lastLockNotifMs = 0;
let lockHudTimer = null;
let lockHudWakeLock = null;

function isIosDevice() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent || '')
    || (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1);
}

function isStandalonePwa() {
  return window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator?.standalone === true;
}

async function ensureNotificationSw() {
  if (!('serviceWorker' in navigator)) return null;
  if (trackerSwReg) return trackerSwReg;
  try {
    trackerSwReg = await navigator.serviceWorker.register('/sw.js');
    return trackerSwReg;
  } catch {
    return null;
  }
}

function updateLockNotifButtons() {
  const isOn = Boolean(trackerLockNotifEnabled && 'Notification' in window && Notification.permission === 'granted');
  for (const id of ['trackerLockNotifBtn', 'lockHudNotifBtn']) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.classList.toggle('active', isOn);
    btn.setAttribute('aria-pressed', String(isOn));
    btn.textContent = isOn ? 'Lock Screen Banner: On ✓' : 'Lock Screen Banner: Off';
  }
}

async function clearLockScreenNotification() {
  try {
    const reg = await ensureNotificationSw();
    if (reg?.getNotifications) {
      const list = await reg.getNotifications({ tag: 'openberm-live-ride' });
      list.forEach((n) => n.close());
    }
  } catch {
    // ignore SW cleanup errors
  }
}

async function pushLockScreenNotification({ force = false, allowIdle = false } = {}) {
  if (!trackerLockNotifEnabled || !('Notification' in window) || Notification.permission !== 'granted') return;
  if (!allowIdle && !hasActiveTrackedSession()) return;
  const now = Date.now();
  if (!force && now - lastLockNotifMs < 4500) return;
  lastLockNotifMs = now;

  const { title, body } = buildLockScreenNotificationPayload(trackerSession, now);
  const baseOptions = {
    body,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: 'openberm-live-ride',
    renotify: false,
    silent: false,
    requireInteraction: true,
  };
  try {
    const reg = await ensureNotificationSw();
    if (reg?.showNotification) {
      try {
        await reg.showNotification(title, {
          ...baseOptions,
          actions: [
            { action: 'jump', title: '+ Log Jump' },
            { action: 'open', title: 'Open Ride' },
          ],
        });
      } catch {
        // iOS Safari Web Push throws when `actions` is present; retry cleanly without actions.
        await reg.showNotification(title, {
          body,
          icon: '/icons/icon-192.png',
          badge: '/icons/icon-192.png',
          tag: 'openberm-live-ride',
        });
      }
      return;
    }
    new Notification(title, baseOptions);
  } catch {
    // ignore notification delivery errors
  }
}

async function sendLockScreenNotificationNow() {
  const hintEl = document.getElementById('trackerLockHint');
  if (!('Notification' in window)) {
    if (hintEl) {
      hintEl.textContent = isIosDevice() && !isStandalonePwa()
        ? 'On iPhone Safari, tap Share → Add to Home Screen and open Open Berm from your Home Screen to enable Lock Screen alerts — or tap Open Lock Screen View right now.'
        : 'Lock-screen notifications are not supported on this browser — tap Open Lock Screen View for always-awake stats.';
    }
    return;
  }

  let perm = Notification.permission;
  if (perm === 'default') {
    try {
      perm = await Notification.requestPermission();
    } catch {
      perm = 'denied';
    }
  }
  if (perm !== 'granted') {
    trackerLockNotifEnabled = false;
    localStorage.setItem('openberm_lock_notif', '0');
    updateLockNotifButtons();
    if (hintEl) {
      hintEl.textContent = isIosDevice()
        ? 'Notifications are blocked on iPhone. Open Settings → Notifications → Open Berm → Allow Notifications, or use Open Lock Screen View.'
        : 'Notifications are blocked in Chrome. Tap the lock/sliders icon next to open-berm-8421.web.app → Notifications → Allow, or use Open Lock Screen View.';
    }
    return;
  }

  trackerLockNotifEnabled = true;
  localStorage.setItem('openberm_lock_notif', '1');
  await ensureNotificationSw();
  updateLockNotifButtons();
  await pushLockScreenNotification({ force: true, allowIdle: true });
  if (hintEl) {
    hintEl.textContent = "Sent to your phone's lock screen! Lock your phone and press power to see your live Open Berm stats without unlocking.";
  }
}

async function toggleLockScreenNotifications() {
  const hintEl = document.getElementById('trackerLockHint');
  if (trackerLockNotifEnabled && 'Notification' in window && Notification.permission === 'granted') {
    trackerLockNotifEnabled = false;
    localStorage.setItem('openberm_lock_notif', '0');
    updateLockNotifButtons();
    await clearLockScreenNotification();
    if (hintEl) {
      hintEl.textContent = 'Lock Screen Banner turned off. You can still use Open Lock Screen View anytime without signing in.';
    }
    return;
  }

  if (!('Notification' in window)) {
    if (hintEl) {
      hintEl.textContent = isIosDevice() && !isStandalonePwa()
        ? 'On iPhone Safari, tap Share → Add to Home Screen and open Open Berm from your Home Screen to enable Lock Screen alerts — or tap Open Lock Screen View right now.'
        : 'Lock-screen notifications are not supported on this browser — tap Open Lock Screen View for always-awake stats.';
    }
    return;
  }

  let perm = Notification.permission;
  if (perm !== 'granted') {
    perm = await Notification.requestPermission();
  }
  if (perm !== 'granted') {
    trackerLockNotifEnabled = false;
    localStorage.setItem('openberm_lock_notif', '0');
    updateLockNotifButtons();
    if (hintEl) {
      hintEl.textContent = isIosDevice()
        ? 'Notifications are blocked on iPhone. Open Settings → Notifications → Open Berm → Allow Notifications, or use Open Lock Screen View.'
        : 'Notification permission was blocked. Allow notifications or tap Open Lock Screen View to keep stats visible on screen.';
    }
    return;
  }

  trackerLockNotifEnabled = true;
  localStorage.setItem('openberm_lock_notif', '1');
  await ensureNotificationSw();
  updateLockNotifButtons();
  await pushLockScreenNotification({ force: true, allowIdle: true });
  if (hintEl) {
    hintEl.textContent = "Sent to your phone's lock screen! Lock your phone and press power to see your live Open Berm stats without unlocking.";
  }
}

function renderLockScreenHud() {
  const overlay = document.getElementById('lockScreenHudOverlay');
  if (!overlay || overlay.classList.contains('hidden')) return;

  const stats = getLiveRideStats(trackerSession);
  const isRec = trackerSession.status === 'recording';
  const isPaused = trackerSession.status === 'paused';

  const statusEl = document.getElementById('lockHudStatus');
  if (statusEl) {
    statusEl.textContent = isRec ? 'Recording Live' : isPaused ? 'Paused' : 'Ready';
    statusEl.className = `status-pill ${isRec ? 'closed' : 'open'}`;
  }
  const clockEl = document.getElementById('lockHudClock');
  if (clockEl) {
    clockEl.textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  const setText = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  };
  setText('lockHudMiles', `${stats.distanceMiles.toFixed(2)} mi`);
  setText('lockHudElapsed', stats.elapsedClock);
  setText('lockHudAggroLabel', stats.aggressiveness.label);
  setText('lockHudAggroScore', `${stats.aggressiveness.score}/100`);
  const fillEl = document.getElementById('lockHudAggroFill');
  if (fillEl) {
    fillEl.style.width = `${stats.aggressiveness.score}%`;
    fillEl.style.background = stats.aggressiveness.color;
  }
  setText('lockHudAir', `${stats.airTimeSec.toFixed(1)}s`);
  setText('lockHudJumps', `${stats.jumpCount} jump${stats.jumpCount === 1 ? '' : 's'} logged`);
  setText('lockHudTopSpeed', `${stats.maxSpeedMph.toFixed(1)} mph`);
  setText('lockHudNowSpeed', `Now: ${stats.currentSpeedMph.toFixed(1)} mph`);
  setText('lockHudAvgSpeed', `${stats.avgSpeedMph.toFixed(1)} mph`);
  setText('lockHudElev', `+${stats.elevationGainFt.toLocaleString()} ft`);

  const toggleBtn = document.getElementById('lockHudToggleRecBtn');
  if (toggleBtn) {
    toggleBtn.textContent = isRec ? 'Pause Ride' : isPaused ? 'Resume Ride' : 'Start Ride';
  }
  updateLockNotifButtons();
}

async function requestLockHudWakeLock() {
  try {
    if (!lockHudWakeLock && navigator.wakeLock?.request) {
      lockHudWakeLock = await navigator.wakeLock.request('screen');
      lockHudWakeLock?.addEventListener?.('release', () => {
        lockHudWakeLock = null;
      });
    }
  } catch {
    // ignore wake lock restrictions
  }
}

async function openLockScreenHud() {
  const overlay = document.getElementById('lockScreenHudOverlay');
  if (!overlay) return;
  overlay.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
  renderLockScreenHud();
  if (!lockHudTimer) {
    lockHudTimer = setInterval(() => renderLockScreenHud(), 1000);
  }
  await requestLockHudWakeLock();
}

function closeLockScreenHud() {
  document.getElementById('lockScreenHudOverlay')?.classList.add('hidden');
  document.body.style.overflow = '';
  if (lockHudTimer) {
    clearInterval(lockHudTimer);
    lockHudTimer = null;
  }
  if (lockHudWakeLock) {
    lockHudWakeLock.release?.().catch(() => {});
    lockHudWakeLock = null;
  }
}

function updateFollowGpsButton() {
  const btn = document.getElementById('trackerFollowGpsBtn');
  if (!btn) return;
  btn.classList.toggle('active', trackerFollowGps);
  btn.setAttribute('aria-pressed', String(trackerFollowGps));
  btn.textContent = trackerFollowGps ? 'Following GPS ✓' : 'Follow GPS';
}

function renderSavedTrackedRidesList() {
  const el = document.getElementById('savedTrackedRidesList');
  if (!el) {
    updateQuickPostTrackedButton();
    return;
  }
  const saved = getSavedTrackedRides(); // Most recent first
  updateQuickPostTrackedButton();
  if (!saved.length) {
    el.innerHTML = '<p class="muted-sm" style="margin:0;">No saved tracked rides yet. Tap <strong>Start Ride</strong> above, then save or post when done.</p>';
    return;
  }
  el.innerHTML = saved
    .map((r, idx) => {
      const when = r.finishedAt ? new Date(r.finishedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
      return `
        <div class="tracked-ride-row">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong>${idx === 0 ? '★ ' : ''}${esc(r.title)}</strong>
              ${r.posted ? '<span class="posted-chip">Posted ✓</span>' : ''}
            </div>
            <div class="muted-sm">${esc(when)} · ${r.distanceMiles} mi · +${r.elevationGainFt} ft · ${r.durationMin} min${r.airTimeSec > 0 ? ` · ${r.airTimeSec}s air` : ''}</div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <button class="btn-primary" data-post-tracked="${esc(r.id)}" type="button">Post This Ride</button>
            <button class="btn-ghost-sm" data-delete-tracked="${esc(r.id)}" type="button">Delete</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function loadSavedTrackerSession() {
  try {
    const raw = JSON.parse(localStorage.getItem(TRACKER_STORAGE_KEY) || 'null');
    if (raw && Array.isArray(raw.points) && (raw.points.length > 0 || raw.elapsedMs > 0)) {
      if (raw.status === 'recording') {
        if (raw.lastResumeMs) {
          raw.elapsedMs = (raw.elapsedMs || 0) + Math.max(0, Date.now() - raw.lastResumeMs);
        }
        raw.status = 'paused';
        raw.lastResumeMs = null;
      }
      return raw;
    }
  } catch {
    // ignore corrupt draft
  }
  return createTrackerSession();
}

function saveTrackerSession() {
  try {
    localStorage.setItem(TRACKER_STORAGE_KEY, JSON.stringify(trackerSession));
  } catch {
    // ignore storage quota errors
  }
}

let nativeListenersBound = false;
let nativeSyncInFlight = false;
let lastNativeCoordTs = 0;

function getNativeRideTracker() {
  return window.Capacitor?.Plugins?.NativeRideTracker || null;
}

function syncNativeLockScreenStats() {
  const nativeTracker = getNativeRideTracker();
  if (!nativeTracker || nativeSyncInFlight || trackerSession.mode !== 'gps') return;
  if (trackerSession.status !== 'recording' && trackerSession.status !== 'paused') return;
  nativeSyncInFlight = true;
  const stats = getLiveRideStats(trackerSession);
  nativeTracker
    .syncStats({
      rideType: trackerSession.rideType || 'mtb',
      distanceMiles: stats.distanceMiles,
      elapsedMs: stats.elapsedMs,
      currentSpeedMph: stats.currentSpeedMph,
      maxSpeedMph: stats.maxSpeedMph,
      elevationGainFt: stats.elevationGainFt,
      airTimeSec: stats.airTimeSec,
      jumpCount: stats.jumpCount,
      hardHitCount: trackerSession.hardHitCount || 0,
    })
    .catch(() => {})
    .finally(() => {
      nativeSyncInFlight = false;
    });
}

async function drainNativeBufferedData() {
  const nativeTracker = getNativeRideTracker();
  if (!nativeTracker || trackerSession.mode !== 'gps') return false;
  try {
    const res = await nativeTracker.drainBufferedPoints();
    let changed = false;
    if (Array.isArray(res?.points) && res.points.length) {
      for (const pt of res.points) {
        const ts = Number(pt?.timestamp) || 0;
        if (ts && ts <= lastNativeCoordTs) continue;
        if (ts) lastNativeCoordTs = ts;
        const appended = appendGpsPoint(trackerSession, {
          lat: pt.lat,
          lng: pt.lng,
          altitudeMeters: pt.altitude,
          altitudeAccuracyMeters: pt.altitudeAccuracy,
          accuracyMeters: pt.accuracy ?? 15,
          speedMps: pt.speed,
          timestampMs: ts || Date.now(),
        });
        if (appended.accepted) changed = true;
      }
    }
    const missedSeconds = Array.isArray(res?.pendingJumpSeconds) ? res.pendingJumpSeconds : null;
    if (missedSeconds && missedSeconds.length) {
      for (const sec of missedSeconds) {
        recordAirTimeBurst(trackerSession, Number(sec) || 0.5);
      }
      changed = true;
    } else {
      const missedJumps = Number(res?.pendingJumps) || 0;
      if (missedJumps > 0) {
        for (let i = 0; i < missedJumps; i += 1) {
          recordAirTimeBurst(trackerSession, 0.8);
        }
        changed = true;
      }
    }
    if (changed) {
      saveTrackerSession();
      renderTrackerView({ fitBounds: false });
      maybeSyncLiveDemElevation();
    }
    return changed;
  } catch {
    return false;
  }
}

function bindNativeTrackerListeners() {
  const nativeTracker = getNativeRideTracker();
  if (!nativeTracker || nativeListenersBound || typeof nativeTracker.addListener !== 'function') return;
  nativeListenersBound = true;

  nativeTracker.addListener('locationUpdate', (pt) => {
    if (!pt || trackerSession.status !== 'recording' || trackerSession.mode !== 'gps') return;
    handleIncomingTrackerCoord({
      lat: pt.lat,
      lng: pt.lng,
      altitude: pt.altitude,
      altitudeAccuracy: pt.altitudeAccuracy,
      accuracy: pt.accuracy,
      speed: pt.speed,
      timestamp: pt.timestamp || Date.now(),
      fromNative: true,
    });
  });

  nativeTracker.addListener('jumpLogged', (ev) => {
    if (trackerSession.status !== 'recording' && trackerSession.status !== 'paused') return;
    recordAirTimeBurst(trackerSession, Number(ev?.seconds) || 0.8);
    saveTrackerSession();
    renderTrackerView({ fitBounds: false });
  });

  nativeTracker.addListener('pauseToggled', (ev) => {
    const isPaused = Boolean(ev?.paused);
    if (isPaused && trackerSession.status === 'recording') {
      if (trackerSession.lastResumeMs) {
        trackerSession.elapsedMs = (trackerSession.elapsedMs || 0) + Math.max(0, Date.now() - trackerSession.lastResumeMs);
      }
      trackerSession.status = 'paused';
      trackerSession.lastResumeMs = null;
      stopGpsWatchers();
      saveTrackerSession();
      renderTrackerView({ fitBounds: false });
    } else if (!isPaused && trackerSession.status === 'paused') {
      trackerSession.status = 'recording';
      trackerSession.lastResumeMs = Date.now();
      saveTrackerSession();
      renderTrackerView({ fitBounds: false });
    }
  });
}

function stopGpsWatchers() {
  if (trackerWatchId !== null && navigator.geolocation) {
    navigator.geolocation.clearWatch(trackerWatchId);
    trackerWatchId = null;
  }
  if (trackerCapWatchId !== null && window.Capacitor?.Plugins?.Geolocation?.clearWatch) {
    window.Capacitor.Plugins.Geolocation.clearWatch({ id: trackerCapWatchId }).catch(() => {});
    trackerCapWatchId = null;
  }
}

function stopTrackerListeners() {
  stopGpsWatchers();
  if (trackerClockTimer) {
    clearInterval(trackerClockTimer);
    trackerClockTimer = null;
  }
  if (trackerDemoTimer) {
    clearInterval(trackerDemoTimer);
    trackerDemoTimer = null;
  }
  if (trackerWakeLock) {
    trackerWakeLock.release?.().catch(() => {});
    trackerWakeLock = null;
  }
}

async function requestTrackerWakeLock() {
  try {
    if (!trackerWakeLock && navigator.wakeLock?.request) {
      trackerWakeLock = await navigator.wakeLock.request('screen');
      trackerWakeLock?.addEventListener?.('release', () => {
        trackerWakeLock = null;
      });
    }
  } catch {
    // ignore wake lock restrictions
  }
}

function clearTrackerSession() {
  stopTrackerListeners();
  if (trackerMotionActive) stopMotionAirSensor();
  trackerSession = createTrackerSession({
    rideType: document.getElementById('trackerRideTypeSelect')?.value || 'mtb',
    mode: document.getElementById('trackerModeSelect')?.value || 'gps',
  });
  trackerDemoStep = 0;
  trackerDemoCenter = null;
  lastDemFetchMs = 0;
  lastDemPointCount = 0;
  lastNativeCoordTs = 0;
  localStorage.removeItem(TRACKER_STORAGE_KEY);
  clearLockScreenNotification();
  const nativeTracker = getNativeRideTracker();
  if (nativeTracker) {
    nativeTracker.stopTracking().catch(() => {});
  }
  const statusEl = document.getElementById('trackerGpsStatus');
  if (statusEl) statusEl.textContent = 'Tap Start Ride to lock onto your GPS signal.';
  renderTrackerView({ fitBounds: true });
}

function updateTrackerHeaderBadge() {
  const btn = document.getElementById('openTrackRideBtn');
  const dot = document.getElementById('topbarRecDot');
  const navDot = document.getElementById('navRecordDot');
  const label = document.getElementById('openTrackRideLabel');
  const isRec = trackerSession.status === 'recording';
  const isPaused = trackerSession.status === 'paused';
  const clock = formatElapsedClock(getSessionElapsedMs(trackerSession));

  btn?.classList.toggle('recording', isRec);
  dot?.classList.toggle('hidden', !isRec);
  navDot?.classList.toggle('hidden', !isRec);
  if (label) {
    label.textContent = isRec ? `Recording · ${clock}` : isPaused ? `Paused · ${clock}` : 'Track Ride';
  }
}

function updateTrackerClockDisplay() {
  if (decayIdleSpeed(trackerSession)) {
    saveTrackerSession();
  }
  const stats = getLiveRideStats(trackerSession);
  const timeEl = document.getElementById('trackerTimeVal');
  if (timeEl) {
    timeEl.textContent = stats.elapsedClock;
  }
  const nowSpeedEl = document.getElementById('trackerNowSpeedSub');
  if (nowSpeedEl) nowSpeedEl.textContent = `Now: ${stats.currentSpeedMph.toFixed(1)} mph`;
  const maxSpeedEl = document.getElementById('trackerMaxSpeedVal');
  if (maxSpeedEl) maxSpeedEl.textContent = `${stats.maxSpeedMph.toFixed(1)} mph`;
  const avgEl = document.getElementById('trackerAvgSpeedVal');
  if (avgEl) avgEl.textContent = `${stats.avgSpeedMph.toFixed(1)} mph`;
  const aggroEl = document.getElementById('trackerAggroVal');
  if (aggroEl) aggroEl.textContent = `${stats.aggressiveness.label} · ${stats.aggressiveness.score}/100`;
  const aggroFill = document.getElementById('trackerAggroFill');
  if (aggroFill) {
    aggroFill.style.width = `${stats.aggressiveness.score}%`;
    aggroFill.style.background = stats.aggressiveness.color;
  }
  updateTrackerHeaderBadge();
  renderLockScreenHud();
  if (trackerSession.status === 'recording') {
    pushLockScreenNotification();
  }
}

let lastDemFetchMs = 0;
let lastDemPointCount = 0;
let demFetchInFlight = false;

async function fetchDemElevationsMeters(points = []) {
  const sampled = sampleRoutePoints(points, 80);
  if (sampled.length < 2) return null;

  const lats = sampled.map((p) => p.lat.toFixed(5)).join(',');
  const lngs = sampled.map((p) => p.lng.toFixed(5)).join(',');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await fetch(
      `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lngs}`,
      { signal: ctrl.signal }
    );
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data?.elevation) ? data.elevation : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function maybeSyncLiveDemElevation({ force = false } = {}) {
  if (trackerSession.mode !== 'gps' || (trackerSession.points?.length || 0) < 2) return null;
  const ptsLen = trackerSession.points.length;
  const now = Date.now();
  if (!force) {
    const needInitialFallback =
      (trackerSession.validGpsAltCount || 0) === 0 &&
      ptsLen >= 3 &&
      ptsLen - lastDemPointCount >= 3 &&
      now - lastDemFetchMs >= 8000;
    const periodicRefresh = ptsLen - lastDemPointCount >= 6 && now - lastDemFetchMs >= 20000;
    if (!needInitialFallback && !periodicRefresh) return null;
  }
  if (demFetchInFlight) return null;

  demFetchInFlight = true;
  lastDemFetchMs = now;
  try {
    const elevMeters = await fetchDemElevationsMeters(trackerSession.points);
    if (!elevMeters) return null;
    lastDemPointCount = trackerSession.points.length;
    const gainFt = applyDemElevationToSession(trackerSession, elevMeters);
    if (gainFt !== null) {
      saveTrackerSession();
      renderTrackerView({ fitBounds: false });
      syncNativeLockScreenStats();
      return gainFt;
    }
    return null;
  } finally {
    demFetchInFlight = false;
  }
}

function handleIncomingTrackerCoord({ lat, lng, altitude, altitudeAccuracy, accuracy, speed, timestamp, fromNative = false }) {
  const ts = Number(timestamp) || Date.now();
  if (fromNative && lastNativeCoordTs && ts <= lastNativeCoordTs) {
    return;
  }
  if (fromNative || (getNativeRideTracker() && trackerSession.mode === 'gps')) {
    if (ts > lastNativeCoordTs) lastNativeCoordTs = ts;
  }
  const res = appendGpsPoint(trackerSession, {
    lat,
    lng,
    altitudeMeters: altitude,
    altitudeAccuracyMeters: altitudeAccuracy,
    accuracyMeters: accuracy ?? 15,
    speedMps: speed,
    timestampMs: ts,
  });
  const gpsStatus = document.getElementById('trackerGpsStatus');
  if (gpsStatus) {
    const accLabel = Number.isFinite(Number(accuracy)) ? ` (±${Math.round(accuracy)} m)` : '';
    if (trackerSession.mode === 'demo') {
      gpsStatus.textContent = `Demo GPS active · ${trackerSession.points.length} route points recorded`;
    } else if (res.reason === 'low_accuracy') {
      gpsStatus.textContent = `Waiting for strong GPS lock${accLabel} — step outside / keep screen awake`;
    } else if (res.relocked) {
      gpsStatus.textContent = `GPS re-locked after signal gap${accLabel} · ${trackerSession.points.length} points`;
    } else if (res.accepted) {
      gpsStatus.textContent = `GPS locked${accLabel} · ${trackerSession.points.length} route points`;
    } else if (res.reason === 'stationary_jitter') {
      gpsStatus.textContent = `GPS locked${accLabel} · stationary · ${trackerSession.points.length} points`;
    } else {
      gpsStatus.textContent = `GPS signal skipped (${res.reason || 'outlier'})${accLabel}`;
    }
  }
  if (res.accepted) {
    saveTrackerSession();
    renderTrackerView({ fitBounds: false });
    if (trackerSession.mode === 'gps') {
      maybeSyncLiveDemElevation();
    }
  }
}

async function startGpsWatchers() {
  stopGpsWatchers();
  const gpsStatus = document.getElementById('trackerGpsStatus');
  if (gpsStatus) gpsStatus.textContent = 'Locking onto phone GPS satellites...';

  const nativeTracker = getNativeRideTracker();
  if (nativeTracker) {
    bindNativeTrackerListeners();
    try {
      const stats = getLiveRideStats(trackerSession);
      await nativeTracker.startTracking({
        rideType: trackerSession.rideType || 'mtb',
        distanceMiles: stats.distanceMiles,
        elapsedMs: stats.elapsedMs,
        maxSpeedMph: stats.maxSpeedMph,
        elevationGainFt: stats.elevationGainFt,
        airTimeSec: stats.airTimeSec,
        jumpCount: stats.jumpCount,
        hardHitCount: trackerSession.hardHitCount || 0,
      });
      if (gpsStatus) {
        gpsStatus.textContent = 'Screen-off GPS service active — safe to lock your phone and ride!';
      }
      return;
    } catch (err) {
      if (gpsStatus) {
        gpsStatus.textContent = `GPS permission needed (${err?.message || 'declined'}). Allow Location to track with screen off.`;
      }
      return;
    }
  }

  const geoOptions = { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 };
  const capGeo = window.Capacitor?.Plugins?.Geolocation;
  if (capGeo?.watchPosition) {
    try {
      trackerCapWatchId = await capGeo.watchPosition(geoOptions, (pos, err) => {
        if (err) {
          if (gpsStatus) gpsStatus.textContent = `GPS error: ${err.message || 'signal unavailable'}. Try Demo / Indoor Test mode indoors.`;
          return;
        }
        if (pos?.coords) {
          handleIncomingTrackerCoord({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            altitude: pos.coords.altitude,
            altitudeAccuracy: pos.coords.altitudeAccuracy,
            accuracy: pos.coords.accuracy,
            speed: pos.coords.speed,
            timestamp: pos.timestamp || Date.now(),
          });
        }
      });
    } catch {
      // fall through to browser geolocation
    }
  }
  if (trackerCapWatchId === null) {
    if (!navigator.geolocation) {
      if (gpsStatus) gpsStatus.textContent = 'GPS is unavailable in this browser. Switch Tracking Source to Demo / Indoor Test to try it out!';
    } else {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          handleIncomingTrackerCoord({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            altitude: pos.coords.altitude,
            altitudeAccuracy: pos.coords.altitudeAccuracy,
            accuracy: pos.coords.accuracy,
            speed: pos.coords.speed,
            timestamp: pos.timestamp || Date.now(),
          });
        },
        () => {},
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
      );
      trackerWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          handleIncomingTrackerCoord({
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            altitude: pos.coords.altitude,
            altitudeAccuracy: pos.coords.altitudeAccuracy,
            accuracy: pos.coords.accuracy,
            speed: pos.coords.speed,
            timestamp: pos.timestamp || Date.now(),
          });
        },
        (err) => {
          if (gpsStatus) {
            gpsStatus.textContent = `GPS unavailable (${err.message || 'permission needed'}). Switch Tracking Source to Demo / Indoor Test if indoors.`;
          }
        },
        geoOptions
      );
    }
  }
}

async function startOrResumeTracker() {
  stopTrackerListeners();
  trackerFollowGps = true;
  updateFollowGpsButton();
  trackerSession.rideType = document.getElementById('trackerRideTypeSelect').value || 'mtb';
  trackerSession.mode = document.getElementById('trackerModeSelect').value || 'gps';
  trackerSession.status = 'recording';
  trackerSession.lastResumeMs = Date.now();
  saveTrackerSession();

  // Trigger iOS DeviceMotionEvent.requestPermission() synchronously inside the tap gesture
  const motionEnablePromise =
    trackerAutoJumpWanted && !trackerMotionActive && (!getNativeRideTracker() || trackerSession.mode !== 'gps')
      ? enableMotionAirSensor({ silent: true })
      : Promise.resolve(false);

  if (trackerLockNotifEnabled && 'Notification' in window) {
    if (Notification.permission === 'default') {
      Notification.requestPermission()
        .then(async (perm) => {
          if (perm === 'granted') {
            await ensureNotificationSw();
            updateLockNotifButtons();
            await pushLockScreenNotification({ force: true, allowIdle: true });
          } else {
            trackerLockNotifEnabled = false;
            localStorage.setItem('openberm_lock_notif', '0');
            updateLockNotifButtons();
          }
        })
        .catch(() => {});
    } else if (Notification.permission === 'granted') {
      ensureNotificationSw().then(() => {
        updateLockNotifButtons();
        pushLockScreenNotification({ force: true, allowIdle: true });
      });
    }
  }

  await requestTrackerWakeLock();
  await motionEnablePromise;

  trackerTickCount = 0;
  trackerClockTimer = setInterval(() => {
    updateTrackerClockDisplay();
    trackerTickCount += 1;
    if (trackerTickCount % 5 === 0) saveTrackerSession();
  }, 1000);

  if (trackerSession.mode === 'demo') {
    const user = getCurrentUser();
    const regObj = state.regions.find((r) => r.id === (user?.homeRegion || 'bentonville')) || state.regions[0] || { lat: 36.3729, lng: -94.2088 };
    if (!trackerDemoCenter) {
      const last = trackerSession.points[trackerSession.points.length - 1];
      trackerDemoCenter = last ? { lat: last.lat, lng: last.lng } : { lat: regObj.lat, lng: regObj.lng };
    }
    const emitDemoFix = () => {
      trackerDemoStep += 1;
      const angle = trackerDemoStep * 0.08;
      const lat = trackerDemoCenter.lat + Math.sin(angle) * 0.0014 + trackerDemoStep * 0.00003;
      const lng = trackerDemoCenter.lng + Math.cos(angle) * 0.0017;
      trackerDemoAltM += Math.sin(angle * 1.4) > 0.1 ? 3.2 : -1.5;
      handleIncomingTrackerCoord({
        lat,
        lng,
        altitude: trackerDemoAltM,
        accuracy: 6,
        timestamp: Date.now(),
      });
      if (trackerDemoStep % 8 === 0) {
        recordAirTimeBurst(trackerSession, 0.9);
        saveTrackerSession();
        renderTrackerView({ fitBounds: true });
      }
    };
    emitDemoFix();
    trackerDemoTimer = setInterval(emitDemoFix, 1200);
  } else {
    await startGpsWatchers();
  }

  renderTrackerView({ fitBounds: true });
  pushLockScreenNotification({ force: true });
}

async function pauseTracker() {
  if (getNativeRideTracker() && trackerSession.mode === 'gps') {
    await drainNativeBufferedData();
    getNativeRideTracker().pauseTracking().catch(() => {});
  }
  if (trackerSession.status === 'recording' && trackerSession.lastResumeMs) {
    trackerSession.elapsedMs = (trackerSession.elapsedMs || 0) + Math.max(0, Date.now() - trackerSession.lastResumeMs);
  }
  trackerSession.status = 'paused';
  trackerSession.lastResumeMs = null;
  stopTrackerListeners();
  saveTrackerSession();
  const gpsStatus = document.getElementById('trackerGpsStatus');
  if (gpsStatus) gpsStatus.textContent = 'Ride paused. Tap Resume Ride to continue or Finish & Post Ride.';
  renderTrackerView({ fitBounds: false });
  pushLockScreenNotification({ force: true });
}

async function finalizeTrackerSession({ openPostModal = true } = {}) {
  if (getNativeRideTracker() && trackerSession.mode === 'gps') {
    await drainNativeBufferedData();
    await getNativeRideTracker().stopTracking().catch(() => {});
  }
  if (trackerSession.status === 'recording') {
    await pauseTracker();
  } else {
    stopTrackerListeners();
  }
  if (trackerMotionActive) stopMotionAirSensor();

  const finishBtn = document.getElementById('trackerFinishBtn');
  const saveBtn = document.getElementById('trackerSaveOnlyBtn');
  if (trackerSession.mode === 'gps' && (trackerSession.points?.length || 0) >= 2) {
    if (finishBtn) {
      finishBtn.disabled = true;
      finishBtn.textContent = 'Syncing Terrain...';
    }
    if (saveBtn) saveBtn.disabled = true;
    await Promise.race([
      maybeSyncLiveDemElevation({ force: true }),
      new Promise((resolve) => setTimeout(resolve, 3500)),
    ]);
    if (finishBtn) {
      finishBtn.disabled = false;
      finishBtn.textContent = 'Finish & Post Ride';
    }
    if (saveBtn) saveBtn.disabled = false;
  }

  const user = getCurrentUser();
  const record = createTrackedRideRecord(trackerSession, {
    regionId: user?.homeRegion || 'bentonville',
  });
  saveTrackedRideRecord(record);
  clearTrackerSession();
  renderSavedTrackedRidesList();

  if (openPostModal) {
    openPostRideModal(record);
  }
}

function finishAndPostTracker() {
  finalizeTrackerSession({ openPostModal: true });
}

function updateMotionSensorButton() {
  const btn = document.getElementById('trackerMotionToggleBtn');
  if (!btn) return;
  const nativeActive = Boolean(getNativeRideTracker() && trackerSession.mode === 'gps');
  const isOn = nativeActive || trackerMotionActive;
  btn.textContent = nativeActive
    ? 'Auto Jump Sensor: On ✓ (Native)'
    : trackerMotionActive
      ? 'Auto Jump Sensor: On ✓'
      : 'Auto Jump Sensor: Off';
  btn.setAttribute('aria-pressed', String(isOn));
  btn.classList.toggle('active', isOn);
}

function stopMotionAirSensor() {
  if (trackerMotionHandler) {
    window.removeEventListener('devicemotion', trackerMotionHandler);
    trackerMotionHandler = null;
  }
  trackerMotionActive = false;
  trackerJumpDetector = createJumpDetector();
  updateMotionSensorButton();
}

async function enableMotionAirSensor({ silent = false } = {}) {
  if (trackerMotionActive) {
    updateMotionSensorButton();
    return true;
  }
  if (getNativeRideTracker() && trackerSession.mode === 'gps') {
    updateMotionSensorButton();
    return true;
  }
  if (typeof DeviceMotionEvent === 'undefined') {
    if (!silent) {
      alert('Motion sensor is not available on this device. Use "+ Log Jump (+0.8s)" instead!');
    }
    updateMotionSensorButton();
    return false;
  }
  if (typeof DeviceMotionEvent.requestPermission === 'function') {
    try {
      const perm = await DeviceMotionEvent.requestPermission();
      if (perm !== 'granted') {
        if (!silent) {
          alert('Motion sensor permission was declined.');
        }
        updateMotionSensorButton();
        return false;
      }
    } catch {
      if (!silent) {
        alert('Unable to enable motion sensor on this browser.');
      }
      updateMotionSensorButton();
      return false;
    }
  }

  trackerJumpDetector = createJumpDetector();
  trackerMotionHandler = (ev) => {
    if (trackerSession.status !== 'recording') return;
    if (getNativeRideTracker() && trackerSession.mode === 'gps') return;
    const acc = ev.accelerationIncludingGravity;
    if (!acc) return;
    const res = processAccelSample(trackerJumpDetector, {
      x: acc.x,
      y: acc.y,
      z: acc.z,
      timestampMs: Date.now(),
    });
    if (res.hardHit) {
      recordHardHit(trackerSession);
      saveTrackerSession();
      renderTrackerView({ fitBounds: false });
      syncNativeLockScreenStats();
    }
    if (res.jumpSeconds > 0) {
      recordAirTimeBurst(trackerSession, res.jumpSeconds);
      saveTrackerSession();
      renderTrackerView({ fitBounds: false });
      renderLockScreenHud();
      const gpsStatus = document.getElementById('trackerGpsStatus');
      if (gpsStatus) {
        gpsStatus.textContent = `Jump detected! +${res.jumpSeconds.toFixed(1)}s air time`;
      }
      pushLockScreenNotification({ force: true });
      syncNativeLockScreenStats();
    }
  };
  window.addEventListener('devicemotion', trackerMotionHandler);
  trackerMotionActive = true;
  updateMotionSensorButton();
  return true;
}

async function toggleMotionAirSensor() {
  if (trackerMotionActive) {
    trackerAutoJumpWanted = false;
    localStorage.setItem('openberm_auto_jump', '0');
    stopMotionAirSensor();
    return;
  }
  trackerAutoJumpWanted = true;
  localStorage.setItem('openberm_auto_jump', '1');
  await enableMotionAirSensor({ silent: false });
}

function renderTrackerView({ fitBounds = false } = {}) {
  updateTrackerHeaderBadge();

  const statusBadge = document.getElementById('trackerStatusBadge');
  const startBtn = document.getElementById('trackerStartBtn');
  const pauseBtn = document.getElementById('trackerPauseBtn');
  const finishBtn = document.getElementById('trackerFinishBtn');
  const saveOnlyBtn = document.getElementById('trackerSaveOnlyBtn');
  const discardBtn = document.getElementById('trackerDiscardBtn');
  const distEl = document.getElementById('trackerDistVal');
  const maxSpeedEl = document.getElementById('trackerMaxSpeedVal');
  const nowSpeedEl = document.getElementById('trackerNowSpeedSub');
  const avgSpeedEl = document.getElementById('trackerAvgSpeedVal');
  const elevEl = document.getElementById('trackerElevVal');
  const airEl = document.getElementById('trackerAirVal');
  const jumpEl = document.getElementById('trackerJumpCount');
  const aggroEl = document.getElementById('trackerAggroVal');
  const aggroFillEl = document.getElementById('trackerAggroFill');
  const routeSummaryEl = document.getElementById('trackerRouteSummary');
  const rideTypeSel = document.getElementById('trackerRideTypeSelect');
  const modeSel = document.getElementById('trackerModeSelect');

  if (!statusBadge) return;

  if (rideTypeSel && trackerSession.rideType) rideTypeSel.value = trackerSession.rideType;
  if (modeSel && trackerSession.mode) modeSel.value = trackerSession.mode;

  const isRec = trackerSession.status === 'recording';
  const isPaused = trackerSession.status === 'paused';
  const hasProgress = isRec || isPaused || trackerSession.points.length > 0 || trackerSession.elapsedMs > 0;

  statusBadge.textContent = isRec ? 'Recording Live' : isPaused ? 'Paused' : 'Ready';
  statusBadge.className = `status-pill ${isRec ? 'closed' : 'open'}`;

  startBtn.textContent = isPaused ? 'Resume Ride' : 'Start Ride';
  startBtn.classList.toggle('hidden', isRec);
  pauseBtn.classList.toggle('hidden', !isRec);
  finishBtn.classList.toggle('hidden', !hasProgress);
  saveOnlyBtn?.classList.toggle('hidden', !hasProgress);
  discardBtn.classList.toggle('hidden', !hasProgress);
  renderSavedTrackedRidesList();
  updateFollowGpsButton();
  updateQuickPostTrackedButton();
  updateLockNotifButtons();
  updateMotionSensorButton();
  renderMobileGlanceCard();
  const lockHintEl = document.getElementById('trackerLockHint');
  if (lockHintEl) {
    if (getNativeRideTracker()) {
      lockHintEl.textContent = 'Native Screen-Off GPS Active ✓ — Turn your phone screen completely off in your pocket; live stats stay updated right on your lock screen.';
    } else if (isIosDevice() && !isStandalonePwa() && !('Notification' in window)) {
      lockHintEl.textContent = 'On iPhone Safari, tap Share → Add to Home Screen and open Open Berm from your Home Screen to enable Lock Screen alerts — or tap Open Lock Screen View right now.';
    }
  }

  const stats = getLiveRideStats(trackerSession);
  updateTrackerClockDisplay();
  distEl.textContent = `${stats.distanceMiles.toFixed(2)} mi`;
  if (maxSpeedEl) maxSpeedEl.textContent = `${stats.maxSpeedMph.toFixed(1)} mph`;
  if (nowSpeedEl) nowSpeedEl.textContent = `Now: ${stats.currentSpeedMph.toFixed(1)} mph`;
  if (avgSpeedEl) avgSpeedEl.textContent = `${stats.avgSpeedMph.toFixed(1)} mph`;
  elevEl.textContent = `+${stats.elevationGainFt.toLocaleString()} ft`;
  const elevSubEl = document.getElementById('trackerElevSub');
  if (elevSubEl) {
    elevSubEl.textContent =
      trackerSession.altSource === 'dem'
        ? 'Terrain DEM ✓'
        : (trackerSession.validGpsAltCount || 0) > 0
          ? 'Phone GPS Altitude'
          : 'GPS / Terrain Auto';
  }
  airEl.textContent = `${stats.airTimeSec.toFixed(1)}s`;
  jumpEl.textContent = `${stats.jumpCount} jump${stats.jumpCount === 1 ? '' : 's'} logged`;
  if (aggroEl) aggroEl.textContent = `${stats.aggressiveness.label} · ${stats.aggressiveness.score}/100`;
  if (aggroFillEl) {
    aggroFillEl.style.width = `${stats.aggressiveness.score}%`;
    aggroFillEl.style.background = stats.aggressiveness.color;
  }

  if (routeSummaryEl) {
    routeSummaryEl.textContent = trackerSession.points.length
      ? `${trackerSession.points.length} GPS points · ${trackerSession.distanceMiles.toFixed(2)} mi recorded`
      : 'Your route draws here as you ride';
  }

  const canvas = document.getElementById('trackerMapCanvas');
  if (!canvas || document.getElementById('recordView')?.classList.contains('hidden')) return;

  if (!trackerMap) {
    trackerMap = new TopoMap(canvas, {
      showHud: true,
      zoom: 2.2,
      onViewportChange: () => {
        if (trackerFollowGps && trackerSession.points.length) {
          trackerFollowGps = false;
          updateFollowGpsButton();
        }
      },
    });
  }
  trackerMap.resize();

  const user = getCurrentUser();
  const regObj = state.regions.find((r) => r.id === (user?.homeRegion || 'bentonville')) || state.regions[0] || { lat: 36.3729, lng: -94.2088 };
  const pts = trackerSession.points || [];
  const latest = pts[pts.length - 1] || { lat: regObj.lat, lng: regObj.lng };

  trackerMap.setData({
    ...(trackerFollowGps || !pts.length ? { center: latest } : {}),
    userLocation: pts.length ? latest : null,
    pins: pts.length ? [{ id: 'start-pin', title: 'Start', lat: pts[0].lat, lng: pts[0].lng, color: '#ea580c' }] : [],
    routes:
      pts.length >= 2
        ? [{ id: 'live-route', difficulty: 'Intermediate', color: '#ea580c', route: pts }]
        : [],
    fitBounds: Boolean(!trackerFollowGps && fitBounds && pts.length >= 2),
  });
}

function updateAndroidApkButtons() {
  const isNative = Boolean(window.Capacitor?.isNativePlatform?.() || getNativeRideTracker());
  const showApk = !isNative && !isIosDevice();
  document.querySelectorAll('.android-apk-only').forEach((el) => {
    el.classList.toggle('hidden', !showApk);
  });
}

function initTrackerBindings() {
  document.getElementById('trackerRideTypeSelect')?.addEventListener('change', (e) => {
    trackerSession.rideType = e.target.value;
    saveTrackerSession();
  });
  document.getElementById('trackerModeSelect')?.addEventListener('change', (e) => {
    trackerSession.mode = e.target.value;
    saveTrackerSession();
  });
  document.getElementById('trackerStartBtn')?.addEventListener('click', () => startOrResumeTracker());
  document.getElementById('trackerPauseBtn')?.addEventListener('click', () => pauseTracker());
  document.getElementById('trackerFinishBtn')?.addEventListener('click', () => finishAndPostTracker());
  document.getElementById('trackerSaveOnlyBtn')?.addEventListener('click', () => finalizeTrackerSession({ openPostModal: false }));
  document.getElementById('trackerDiscardBtn')?.addEventListener('click', () => {
    if (confirm('Discard the currently tracked ride?')) clearTrackerSession();
  });
  document.getElementById('trackerFollowGpsBtn')?.addEventListener('click', () => {
    trackerFollowGps = !trackerFollowGps;
    updateFollowGpsButton();
    if (trackerFollowGps) {
      if (trackerMap && trackerMap.zoom < 1.8) trackerMap.zoom = 2.2;
      renderTrackerView({ fitBounds: false });
    }
  });
  document.getElementById('trackerLogJumpBtn')?.addEventListener('click', () => {
    recordAirTimeBurst(trackerSession, 0.8);
    saveTrackerSession();
    renderTrackerView({ fitBounds: false });
    pushLockScreenNotification({ force: true });
    syncNativeLockScreenStats();
  });
  document.getElementById('trackerMotionToggleBtn')?.addEventListener('click', () => toggleMotionAirSensor());
  document.getElementById('trackerSendLockNowBtn')?.addEventListener('click', () => sendLockScreenNotificationNow());
  document.getElementById('trackerLockNotifBtn')?.addEventListener('click', () => toggleLockScreenNotifications());
  navigator.serviceWorker?.addEventListener('message', (ev) => {
    if (ev.data?.type === 'OPENBERM_LOCK_JUMP') {
      recordAirTimeBurst(trackerSession, 0.8);
      saveTrackerSession();
      renderTrackerView({ fitBounds: false });
      pushLockScreenNotification({ force: true, allowIdle: true });
    }
  });
  document.getElementById('lockHudNotifBtn')?.addEventListener('click', () => toggleLockScreenNotifications());
  document.getElementById('openLockScreenHudBtn')?.addEventListener('click', () => openLockScreenHud());
  document.getElementById('closeLockScreenHudBtn')?.addEventListener('click', () => closeLockScreenHud());
  document.getElementById('lockHudJumpBtn')?.addEventListener('click', () => {
    recordAirTimeBurst(trackerSession, 0.8);
    saveTrackerSession();
    renderTrackerView({ fitBounds: false });
    pushLockScreenNotification({ force: true });
    syncNativeLockScreenStats();
  });
  document.getElementById('lockHudToggleRecBtn')?.addEventListener('click', () => {
    if (trackerSession.status === 'recording') {
      pauseTracker();
    } else {
      startOrResumeTracker();
    }
  });
  document.getElementById('resetTrackerMapBtn')?.addEventListener('click', () => {
    trackerFollowGps = false;
    updateFollowGpsButton();
    renderTrackerView({ fitBounds: true });
    trackerMap?.fitAll();
  });

  document.getElementById('savedTrackedRidesList')?.addEventListener('click', (e) => {
    const postBtn = e.target.closest('[data-post-tracked]');
    if (postBtn) {
      const rec = getSavedTrackedRides().find((r) => r.id === postBtn.dataset.postTracked);
      if (rec) openPostRideModal(rec);
      return;
    }
    const delBtn = e.target.closest('[data-delete-tracked]');
    if (delBtn) {
      deleteTrackedRideRecord(delBtn.dataset.deleteTracked);
      renderSavedTrackedRidesList();
    }
  });

  document.getElementById('trackedRidePickerSelect')?.addEventListener('change', (e) => {
    const pickedId = e.target.value;
    state.selectedTrackedRideId = pickedId || null;
    const rec = resolveTrackedRecordById(pickedId);
    renderTrackedRidePicker(state.selectedTrackedRideId);
    applyTrackedRideToComposer(rec, { fitRoute: true });
  });

  document.getElementById('trackedRideQuickList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pick-tracked]');
    if (!btn) return;
    const pickedId = btn.dataset.pickTracked;
    const rec = resolveTrackedRecordById(pickedId);
    if (!rec) return;
    state.selectedTrackedRideId = rec.id;
    renderTrackedRidePicker(rec.id);
    applyTrackedRideToComposer(rec, { fitRoute: true });
  });

  document.getElementById('composerTrackNewBtn')?.addEventListener('click', () => {
    closeModal('postRideModal');
    switchView('record');
  });

  document.getElementById('recalcElevationBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('recalcElevationBtn');
    const statEl = document.getElementById('recalcElevationStatus');
    const route = state.composerLocation?.route;
    if (!Array.isArray(route) || route.length < 2) {
      if (statEl) statEl.textContent = 'Add at least 2 route points on the map or pick a tracked ride first.';
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Syncing...';
    }
    if (statEl) statEl.textContent = 'Checking terrain elevation...';
    try {
      const elevMeters = await fetchDemElevationsMeters(route);
      if (!elevMeters) {
        if (statEl) statEl.textContent = 'Offline — keep or type elevation manually.';
        return;
      }
      const elevFt = elevMeters
        .filter((m) => m !== null && m !== undefined && Number.isFinite(Number(m)))
        .map((m) => Number(m) * 3.28084);
      const gainFt = computeElevationGainFromProfileFt(elevFt, 5);
      const input = document.getElementById('rideElevationInput');
      if (input) input.value = String(gainFt);
      if (statEl) statEl.textContent = `Updated from terrain map (+${gainFt} ft)`;
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Sync Real Terrain Elevation';
      }
    }
  });

  renderSavedTrackedRidesList();
  updateTrackerHeaderBadge();
  updateLockNotifButtons();
  updateAndroidApkButtons();
  bindNativeTrackerListeners();
  if (getNativeRideTracker() && trackerSession.mode === 'gps') {
    drainNativeBufferedData();
  }
  if (trackerLockNotifEnabled) {
    ensureNotificationSw();
  }

  document.getElementById('forceRefreshAppBtn')?.addEventListener('click', () => {
    forceAppRefresh();
  });
}

let lastUpdateCheckMs = 0;

async function forceAppRefresh(targetVersion = String(Date.now())) {
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    if (navigator.serviceWorker?.getRegistrations) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  } catch {
    // ignore storage/SW errors
  }
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set('v', targetVersion);
  window.location.replace(nextUrl.toString());
}

async function checkForAppUpdate() {
  if (window.Capacitor?.isNativePlatform?.()) return;
  const now = Date.now();
  if (now - lastUpdateCheckMs < 30000) return;
  lastUpdateCheckMs = now;

  try {
    const res = await fetch(`/version.json?t=${now}`, { cache: 'no-store' });
    if (!res.ok) return;
    const data = await res.json();
    if (data?.version && data.version !== APP_VERSION) {
      if (sessionStorage.getItem('openberm_reloaded_v') === data.version) return;
      sessionStorage.setItem('openberm_reloaded_v', data.version);
      await forceAppRefresh(data.version);
    }
  } catch {
    // ignore offline/network hiccups during version check
  }
}

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    checkForAppUpdate();
    const lockHudEl = document.getElementById('lockScreenHudOverlay');
    if (lockHudEl && !lockHudEl.classList.contains('hidden')) {
      requestLockHudWakeLock();
    }
    if (trackerSession.status === 'recording') {
      requestTrackerWakeLock();
      if (trackerSession.mode === 'gps') {
        if (getNativeRideTracker()) {
          await drainNativeBufferedData();
        } else {
          startGpsWatchers();
        }
      }
      updateTrackerClockDisplay();
    }
  }
});

bindEvents();
checkForAppUpdate();
loadState();
