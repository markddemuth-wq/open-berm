// Open Berm API Base Configuration
// When deploying your backend online (e.g. Render, Railway, or Fly.io),
// paste your live HTTPS URL into PRODUCTION_API_URL below and run `npm run cap:sync`.

export const PRODUCTION_API_URL = 'https://your-open-berm-server.onrender.com';

export function isNativeApp() {
  return Boolean(
    window.Capacitor?.isNativePlatform?.() ||
      window.location.protocol === 'capacitor:' ||
      window.location.protocol === 'ionic:'
  );
}

export function getApiBase() {
  const saved = localStorage.getItem('openberm_api_base');
  if (saved && /^https?:\/\//i.test(saved)) {
    return saved.replace(/\/+$/, '');
  }
  if (window.OPEN_BERM_API_BASE && /^https?:\/\//i.test(window.OPEN_BERM_API_BASE)) {
    return String(window.OPEN_BERM_API_BASE).replace(/\/+$/, '');
  }
  if (isNativeApp() && !PRODUCTION_API_URL.includes('your-open-berm-server')) {
    return PRODUCTION_API_URL.replace(/\/+$/, '');
  }
  return '';
}

export function setApiBase(url) {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  if (!clean) {
    localStorage.removeItem('openberm_api_base');
    return '';
  }
  localStorage.setItem('openberm_api_base', clean);
  return clean;
}
