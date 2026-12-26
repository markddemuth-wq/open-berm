# How to Build & Install the Real Open Berm Android App (`open-berm.apk`)

Installing Open Berm as a real `.apk` app lets you press the power button, put your phone in your pocket with the **screen completely off**, and still get:
- Full, uninterrupted GPS ride tracking (`RideTrackingService.java`)
- A live **Android Lock-Screen stats card** showing **Miles, Air Time, Top Speed, Avg Speed, Elevation, and Ride Aggressiveness** (plus a **`+ Log Jump`** button right on the lock screen)

---

## Option 1: Free Cloud Build on GitHub (~3 minutes, nothing to install on your Mac)

1. Create a free account at <https://github.com> if you don't already have one, and create a new repository named `open-berm`.
2. In your Mac Terminal, run:
   ```bash
   cd /Users/markdemuth/.gemini/antigravity/scratch/open-berm
   git init -b main
   git add .
   git commit -m "Open Berm Android APK with screen-off GPS"
   git remote add origin https://github.com/YOUR_USERNAME/open-berm.git
   git push -u origin main
   ```
   *(Replace `YOUR_USERNAME` with your GitHub username.)*
3. On GitHub, open the **Actions** tab in your `open-berm` repo → wait ~3 minutes for **Build Open Berm Android APK** to turn green ✓.
4. Click the finished workflow run → scroll down to **Artifacts** → download **`open-berm-apk`**.
5. Transfer or download `open-berm.apk` (unzip it first if your phone saved `.zip`), tap **`open-berm.apk`** on your Android phone, tap **Install** (allow "Install unknown apps" once for Chrome/Files if asked).
6. Open the installed **Open Berm** app → tap **Track Ride → Start Ride** → allow **Location** (`Allow all the time` if offered) and **Notifications** → lock your phone screen and ride!

---

## Option 2: Build Directly on Your Computer with Android Studio (Free)

1. Download & install **Android Studio** (free) from <https://developer.android.com/studio>.
2. Open the folder `/Users/markdemuth/.gemini/antigravity/scratch/open-berm/android` in Android Studio and let Gradle finish syncing.
3. Click **Build → Build Bundle(s) / APK(s) → Build APK(s)**.
4. Copy `android/app/build/outputs/apk/debug/app-debug.apk` to your Android phone and tap it to install.
