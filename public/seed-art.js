// 100% original procedural SVG landscape illustrations for demo seed rides.

const THEMES = {
  pine_singletrack: {
    skyTop: '#cbe7e3',
    skyBottom: '#f2f7f1',
    farPeak: '#5f8575',
    midHill: '#365f4f',
    nearHill: '#1f4033',
    trail: '#d97706',
    sun: '#fde68a',
  },
  mountain_ridge: {
    skyTop: '#bae6fd',
    skyBottom: '#fef3c7',
    farPeak: '#475569',
    midHill: '#334155',
    nearHill: '#1e293b',
    trail: '#f97316',
    sun: '#fef08a',
  },
  red_rock_canyon: {
    skyTop: '#fed7aa',
    skyBottom: '#fef3c7',
    farPeak: '#c2410c',
    midHill: '#9a3412',
    nearHill: '#7c2d12',
    trail: '#fde047',
    sun: '#fffbeb',
  },
  gravel_road: {
    skyTop: '#dbeafe',
    skyBottom: '#fef9c3',
    farPeak: '#65a30d',
    midHill: '#4d7c0f',
    nearHill: '#365314',
    trail: '#e7e5e4',
    sun: '#fef08a',
  },
  coastal_dirt: {
    skyTop: '#99f6e4',
    skyBottom: '#ecfeff',
    farPeak: '#0f766e',
    midHill: '#115e59',
    nearHill: '#134e4a',
    trail: '#fb923c',
    sun: '#fef9c3',
  },
};

export function getSeedArtworkDataUri(themeName = 'pine_singletrack') {
  const t = THEMES[themeName] || THEMES.pine_singletrack;
  const svg = `
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 400" width="640" height="400">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="${t.skyTop}"/>
        <stop offset="100%" stop-color="${t.skyBottom}"/>
      </linearGradient>
    </defs>
    <rect width="640" height="400" fill="url(#sky)"/>
    <circle cx="510" cy="88" r="42" fill="${t.sun}" fill-opacity="0.92"/>
    <path d="M0 245 L110 155 L220 220 L355 125 L495 215 L640 165 L640 400 L0 400 Z" fill="${t.farPeak}"/>
    <path d="M0 285 L145 205 L285 260 L430 190 L570 250 L640 225 L640 400 L0 400 Z" fill="${t.midHill}"/>
    <path d="M0 320 Q170 275 330 315 T640 295 L640 400 L0 400 Z" fill="${t.nearHill}"/>
    <path d="M240 400 C275 348 355 340 335 305 C318 278 390 266 425 235" fill="none" stroke="${t.trail}" stroke-width="11" stroke-linecap="round"/>
    <path d="M240 400 C275 348 355 340 335 305 C318 278 390 266 425 235" fill="none" stroke="#ffffff" stroke-opacity="0.35" stroke-width="2" stroke-dasharray="8 8"/>
    <g fill="${t.nearHill}" fill-opacity="0.95">
      <polygon points="58,332 76,268 94,332"/>
      <polygon points="88,338 108,262 128,338"/>
      <polygon points="545,326 565,254 585,326"/>
      <polygon points="578,334 596,274 614,334"/>
    </g>
  </svg>`.trim();

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
