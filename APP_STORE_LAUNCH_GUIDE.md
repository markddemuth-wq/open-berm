# Open Berm — Apple App Store & Google Play Launch Guide

Your **Open Berm** project now includes native **iOS (`ios/`)** and **Android (`android/`)** app projects built with Capacitor (`com.openberm.app`), PNG store icons & splash screens, privacy/terms/support pages, real email/password sign-in, in-app account deletion, post reporting, and rider blocking.

Follow these 4 steps when you are ready to publish to **Google Play** and the **Apple App Store**:

---

## Step 1: Backend & Website — Already Live on Firebase (Free Spark Plan!)

Your **Open Berm** website and cloud database are already live on Firebase Hosting + Firebase Auth + Cloud Firestore at:
- **Live Website:** `https://open-berm-8421.web.app`
- Your `ios/` and `android/` Capacitor apps are already synced with `public/firebase-config.js` so they connect straight to your live Firebase backend out of the box.

To redeploy web or rules changes anytime:
```bash
cd /Users/markdemuth/.gemini/antigravity/scratch/open-berm
npx -y firebase-tools@latest deploy --only hosting,firestore,auth
npm run cap:sync
```

---

## Step 2: Publish to the Apple App Store (iPhone / iPad)

1. **Install Xcode** from the Mac App Store (free, ~7–10 GB). After opening Xcode once to accept its license, run:
   ```bash
   sudo xcode-select --switch /Applications/Xcode.app/Contents/Developer
   ```
2. **Join Apple Developer Program** (\$99/year) at [developer.apple.com](https://developer.apple.com).
3. Open the iOS project in Xcode:
   ```bash
   npm run cap:ios
   ```
4. In Xcode:
   - Click **App** in the left sidebar → **Signing & Capabilities** → select your **Team** and confirm Bundle Identifier is `com.openberm.app` (or change it to a unique ID if taken).
   - Select **Any iOS Device (arm64)** in the top toolbar.
   - Click **Product → Archive**, then click **Distribute App → App Store Connect → Upload**.
5. In [App Store Connect](https://appstoreconnect.apple.com):
   - Create the app, paste the listing metadata from Step 4 below, attach 6.7" iPhone screenshots (you can capture them right from the Xcode Simulator), fill out App Privacy, and click **Add for Review**.

---

## Step 3: Publish to Google Play Store (Android)

1. **Install Android Studio** (free) from [developer.android.com/studio](https://developer.android.com/studio).
2. **Join Google Play Console** (\$25 one-time fee) at [play.google.com/console](https://play.google.com/console).
3. Open the Android project in Android Studio:
   ```bash
   npm run cap:android
   ```
4. Build the Play Store bundle:
   - In Android Studio, wait for Gradle sync to finish, then click **Build → Generate Signed Bundle / APK**.
   - Choose **Android App Bundle (.aab)**, create & back up your upload keystore (keep this `.jks` file safe forever!), and choose the `release` build variant.
5. In **Google Play Console**:
   - Create a new app named **Open Berm**, upload `android/app/build/outputs/bundle/release/app-release.aab`, complete the **Data Safety**, **Content Rating**, and **Store Listing** forms using Step 4 below.
   - *(Note: Personal Google Play accounts created after Nov 2023 require running a 14-day closed test with 12 testers before unlocking Public Production.)*

---

## Step 4: Copy-Paste Store Listing & Review Information

- **App Name:** Open Berm
- **Subtitle (Apple App Store, 30 chars max):** Free Trail Maps & Ride Log
- **Short Description (Google Play, 80 chars max):** Share rides, track weekly miles & air time, and find open trails for free.
- **Full Description:**
  Open Berm is a clean, community-powered trail riding app built for mountain bikers, gravel cyclists, e-bike riders, and off-road explorers — with 100% free trail discovery and zero subscriptions.

  **What you can do on Open Berm:**
  - **Discover Nearby Open Trails (Free):** Find MTB, gravel, e-bike, and off-road trails near your location with Open/Closed trail badges, difficulty tags, climb grade splits, dirt & weather forecasts, GPX exports, and offline trail saves.
  - **Share Rides with Map Covers, Photos & Videos:** Upload ride photos and videos with a custom route map cover card.
  - **Your Privacy, Your Choice:** Keep every ride Public (show location), Hide Location (show photos & stats without revealing where you rode), or Private (only you).
  - **Weekly Goals & Jump Air Time:** Set weekly mile, ride-count, and elevation goals and see your progress plus jump air time as soon as you open the app.
  - **Rider Levels & Certificates:** Earn XP from lifetime miles, climbing, and consistency — unlocking an Official Online Certificate and +2 Bonus Free Levels every 50 levels.
  - **Easy to Read & Navigate:** Built with generous spacing and an instant **Text Size: Large** mode.

- **Keywords (Apple, 100 chars max):** `mountain bike,trail map,gravel,ebike,ride tracker,singletrack,gpx,offroad,cycling,mtb`
- **Category:** Sports (or Health & Fitness)
- **Age Rating:** 12+ (User-Generated Content, with built-in Report & Block tools)
- **Live URLs:**
  - **Website / Marketing URL:** `https://open-berm-8421.web.app`
  - **Privacy Policy URL:** `https://open-berm-8421.web.app/privacy.html`
  - **Terms of Service URL:** `https://open-berm-8421.web.app/terms.html`
  - **Support URL:** `https://open-berm-8421.web.app/support.html`
- **Store Graphics Ready in `public/icons/`:**
  - Apple App Store 1024×1024 icon (RGB, no alpha): `public/icons/icon-1024.png`
  - Google Play 512×512 hi-res icon: `public/icons/icon-512.png`
- **App Review Demo Account (for Apple / Google Reviewers):**
  - **Email:** `alex@openberm.app`
  - **Password:** `openberm`
  - **Notes:** Sign in via the top-right account menu → Sign In / Register. Reporting a ride or blocking a user hides their content immediately. In-app account deletion is under My Profile & Levels → Account, Privacy & Safety → Delete My Account.

- **Data Safety / Privacy Answers:**
  - **Location (Approximate / Precise, Not Linked to Identity / Optional):** Used only when you tap *Use My Location* in Nearby Trails (When In Use).
  - **User Content (Photos, Videos, Ride Notes):** Stored only when posted by the rider; riders can delete rides or delete their entire account in-app.
  - **Purchases / Subscriptions:** None — Open Berm is 100% free.
