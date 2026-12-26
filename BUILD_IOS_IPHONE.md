# Installing & Running Open Berm on iPhone

Open Berm supports every feature on iPhone, with two ways to run it depending on whether you want instant Safari/Home-Screen access or full native screen-off pocket GPS.

---

## Option A — Instant on iPhone Safari (No Mac or Xcode Needed)

1. Open **Safari** on your iPhone and go to `https://open-berm-8421.web.app`.
2. Tap the **Share** button (square with arrow pointing up) and tap **Add to Home Screen**.
3. Open **Open Berm** from your Home Screen icon.
4. Everything works right away on iPhone:
   - Permanent large, easy-to-read text (`17.5px` base) with safe-area notch/Dynamic Island padding and no auto-zoom on forms.
   - Smooth touch panning on **Nearby Trails**, **Community Ride Map**, and **Live GPS Route Map**.
   - Inline iPhone video playback (`playsinline`) and HEIC/MOV photo & video uploads from your Photos library.
   - **Open Lock Screen View** (dark battery-saving HUD with the bordered Ride Stats Table) keeps your iPhone screen awake while riding.
   - Lock-screen notification alerts (Safari Home-Screen Web Push compatible, without unsupported Android action buttons).

> **Note about iPhone Safari:** Apple pauses browser geolocation whenever Safari goes into the background or the screen locks. Keep **Open Lock Screen View** open on your handlebars while riding in Safari/PWA mode, or use **Option B** below for full screen-off pocket GPS tracking.

---

## Option B — Native iPhone App (Screen-Off Pocket GPS + Lock-Screen Alerts)

The Capacitor iOS project in `ios/App/App.xcodeproj` includes a native Swift `NativeRideTracker` plugin in [AppDelegate.swift](ios/App/App/AppDelegate.swift) and [SceneDelegate.swift](ios/App/App/SceneDelegate.swift), configured in [Info.plist](ios/App/App/Info.plist) with background location (`UIBackgroundModes: location`) and CoreMotion jump detection.

### Build Steps (Mac + Xcode required)

1. Install dependencies & sync the latest web bundle into iOS:
   ```bash
   npm install
   npm run cap:sync
   ```
2. Open the iOS project in Xcode:
   ```bash
   npm run cap:ios
   ```
3. In Xcode:
   - Select the **App** target → **Signing & Capabilities** → choose your **Team** (free Apple ID works for installing directly on your own iPhone over USB).
   - Plug in your iPhone, select it at the top of Xcode, and click **Run (▶)**.
4. When prompted on your iPhone during your first ride:
   - Allow Location **Always** (so GPS keeps recording miles, speed, and elevation when your phone is locked in your pocket).
   - Allow **Motion & Fitness** (for automatic jump air-time detection).
   - Allow **Notifications** (for periodic Lock-Screen ride stats notifications with `+ Log Jump` and `Pause / Resume` long-press actions).
