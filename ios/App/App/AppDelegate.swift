import UIKit
import Capacitor
import CoreLocation
import CoreMotion
import UserNotifications

@UIApplicationMain
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        NativeRideTrackerManager.shared.configureNotifications()
        return true
    }

    func applicationWillResignActive(_ application: UIApplication) {
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
    }

    func applicationWillTerminate(_ application: UIApplication) {
    }

    func application(_ application: UIApplication,
                     configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: "Default Configuration",
                                          sessionRole: connectingSceneSession.role)
        config.delegateClass = SceneDelegate.self
        return config
    }
}

struct OpenBermTrackedPoint {
    let lat: Double
    let lng: Double
    let altitudeMeters: Double?
    let altitudeAccuracyMeters: Double?
    let accuracyMeters: Double
    let speedMps: Double?
    let timestampMs: Double

    func toJSObject() -> JSObject {
        var obj: JSObject = [
            "lat": lat,
            "lng": lng,
            "accuracy": accuracyMeters,
            "timestamp": timestampMs
        ]
        if let alt = altitudeMeters {
            obj["altitude"] = alt
        }
        if let altAcc = altitudeAccuracyMeters {
            obj["altitudeAccuracy"] = altAcc
        }
        if let spd = speedMps {
            obj["speed"] = spd
        }
        return obj
    }
}

final class NativeRideTrackerManager: NSObject, CLLocationManagerDelegate, UNUserNotificationCenterDelegate {
    static let shared = NativeRideTrackerManager()

    private static let notificationId = "openberm-live-ride"
    private static let categoryId = "OPENBERM_LIVE_RIDE"
    private static let actionLogJump = "OPENBERM_ACTION_LOG_JUMP"
    private static let actionTogglePause = "OPENBERM_ACTION_TOGGLE_PAUSE"
    private static let maxBufferedPoints = 4000

    private let stateLock = NSLock()
    private let locationManager = CLLocationManager()
    private let motionManager = CMMotionManager()
    private let motionQueue = OperationQueue()

    weak var plugin: NativeRideTrackerPlugin?

    private var running = false
    private var paused = false
    private var bufferedPoints: [OpenBermTrackedPoint] = []
    private var pendingJumpSeconds: [Double] = []

    // Telemetry mirror for lock-screen notifications when screen is locked
    private var rideType = "mtb"
    private var distanceMiles = 0.0
    private var baseElapsedMs = 0.0
    private var lastResumeMs = 0.0
    private var currentSpeedMph = 0.0
    private var maxSpeedMph = 0.0
    private var elevationGainFt = 0.0
    private var airTimeSec = 0.0
    private var jumpCount = 0
    private var hardHitCount = 0

    private var lastAltitudeFt: Double?
    private var lastAcceptedPoint: OpenBermTrackedPoint?
    private var pendingRelock: OpenBermTrackedPoint?
    private var speedWindow: [Double] = []
    private var lastMoveTimestampMs = 0.0

    // Calibrated 3-phase jump detector state (m/s^2)
    private var accelHasSample = false
    private var accelSmoothedG = 9.81
    private var accelInAir = false
    private var accelAirStartMs = 0.0
    private var accelBelowTakeoffMs = 0.0
    private var accelMinG = 9.81
    private var accelFlightSamples = 0
    private var accelFlightSumG = 0.0
    private var accelFlightLowGCount = 0
    private var accelLastLowGMs = 0.0
    private var accelPendingLanding = false
    private var accelPendingAirDurationMs = 0.0
    private var accelPendingMinG = 9.81
    private var accelPendingMeanG = 9.81
    private var accelPendingExitMs = 0.0
    private var accelPendingPeakG = 0.0
    private var accelLastJumpConfirmedMs = 0.0
    private var lastHardHitMs = 0.0
    private var accelLastSampleMs = 0.0
    private var lastNotificationSentAt = 0.0
    private var pendingStartCall: CAPPluginCall?
    private var notificationsAuthorized = false

    private override init() {
        super.init()
        locationManager.delegate = self
        locationManager.desiredAccuracy = kCLLocationAccuracyBest
        locationManager.activityType = .fitness
        locationManager.distanceFilter = 3
        if let bgModes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String],
           bgModes.contains("location") {
            locationManager.allowsBackgroundLocationUpdates = true
        }
        locationManager.pausesLocationUpdatesAutomatically = false
        if #available(iOS 11.0, *) {
            locationManager.showsBackgroundLocationIndicator = true
        }
        motionQueue.name = "com.openberm.motion"
        motionQueue.maxConcurrentOperationCount = 1
    }

    func configureNotifications() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self

        let jumpAction = UNNotificationAction(
            identifier: Self.actionLogJump,
            title: "+ Log Jump (+0.8s)",
            options: []
        )
        let toggleAction = UNNotificationAction(
            identifier: Self.actionTogglePause,
            title: "Pause / Resume",
            options: []
        )
        let category = UNNotificationCategory(
            identifier: Self.categoryId,
            actions: [jumpAction, toggleAction],
            intentIdentifiers: [],
            options: [.hiddenPreviewsShowTitle, .hiddenPreviewsShowSubtitle]
        )
        center.setNotificationCategories([category])
        center.getNotificationSettings { [weak self] settings in
            self?.notificationsAuthorized = settings.authorizationStatus == .authorized
                || settings.authorizationStatus == .provisional
        }
    }

    func startTracking(call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge]) { [weak self] granted, _ in
            self?.notificationsAuthorized = granted
        }

        let status: CLAuthorizationStatus
        if #available(iOS 14.0, *) {
            status = locationManager.authorizationStatus
        } else {
            status = CLLocationManager.authorizationStatus()
        }

        switch status {
        case .notDetermined:
            pendingStartCall = call
            DispatchQueue.main.async { [weak self] in
                self?.locationManager.requestAlwaysAuthorization()
            }
        case .denied, .restricted:
            call.reject("Location permission is required to track your ride on iPhone.")
        case .authorizedWhenInUse, .authorizedAlways:
            if status == .authorizedWhenInUse {
                DispatchQueue.main.async { [weak self] in
                    self?.locationManager.requestAlwaysAuthorization()
                }
            }
            beginSession(call: call)
        @unknown default:
            beginSession(call: call)
        }
    }

    private func beginSession(call: CAPPluginCall) {
        let incomingRideType = call.getString("rideType") ?? "mtb"
        let incomingDist = call.getDouble("distanceMiles") ?? 0.0
        let incomingElapsed = call.getDouble("elapsedMs") ?? 0.0
        let incomingMaxSpd = call.getDouble("maxSpeedMph") ?? 0.0
        let incomingElev = call.getDouble("elevationGainFt") ?? 0.0
        let incomingAir = call.getDouble("airTimeSec") ?? 0.0
        let incomingJumps = call.getInt("jumpCount") ?? 0
        let incomingHits = call.getInt("hardHitCount") ?? 0

        stateLock.lock()
        running = true
        paused = false
        bufferedPoints.removeAll()
        pendingJumpSeconds.removeAll()
        rideType = incomingRideType
        distanceMiles = incomingDist
        baseElapsedMs = incomingElapsed
        lastResumeMs = Date().timeIntervalSince1970 * 1000.0
        currentSpeedMph = 0.0
        maxSpeedMph = incomingMaxSpd
        elevationGainFt = incomingElev
        airTimeSec = incomingAir
        jumpCount = incomingJumps
        hardHitCount = incomingHits
        lastAltitudeFt = nil
        lastAcceptedPoint = nil
        pendingRelock = nil
        speedWindow.removeAll()
        lastMoveTimestampMs = 0.0
        resetJumpDetectorLocked()
        lastHardHitMs = 0.0
        stateLock.unlock()

        DispatchQueue.main.async { [weak self] in
            self?.locationManager.startUpdatingLocation()
            self?.startAccelerometerMonitoring()
            self?.sendOrUpdateLockScreenNotification(force: true)
        }
        call.resolve(["started": true])
    }

    func pauseTracking(notifyJS: Bool = false) {
        stateLock.lock()
        guard running else {
            stateLock.unlock()
            return
        }
        if !paused && lastResumeMs > 0 {
            let nowMs = Date().timeIntervalSince1970 * 1000.0
            baseElapsedMs += max(0.0, nowMs - lastResumeMs)
        }
        paused = true
        lastResumeMs = 0.0
        currentSpeedMph = 0.0
        stateLock.unlock()

        DispatchQueue.main.async { [weak self] in
            self?.stopAccelerometerMonitoring()
            self?.sendOrUpdateLockScreenNotification(force: true)
            if notifyJS {
                self?.plugin?.emitPauseToggled(paused: true)
            }
        }
    }

    func resumeTracking(notifyJS: Bool = false) {
        stateLock.lock()
        guard running else {
            stateLock.unlock()
            return
        }
        if paused {
            paused = false
            lastResumeMs = Date().timeIntervalSince1970 * 1000.0
        }
        stateLock.unlock()

        DispatchQueue.main.async { [weak self] in
            self?.locationManager.startUpdatingLocation()
            self?.startAccelerometerMonitoring()
            self?.sendOrUpdateLockScreenNotification(force: true)
            if notifyJS {
                self?.plugin?.emitPauseToggled(paused: false)
            }
        }
    }

    func stopTracking() -> JSObject {
        let drained = drainResult()
        stateLock.lock()
        running = false
        paused = false
        lastResumeMs = 0.0
        currentSpeedMph = 0.0
        stateLock.unlock()

        DispatchQueue.main.async { [weak self] in
            self?.locationManager.stopUpdatingLocation()
            self?.stopAccelerometerMonitoring()
            UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [Self.notificationId])
            UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [Self.notificationId])
        }
        return drained
    }

    func drainResult() -> JSObject {
        stateLock.lock()
        let pts = bufferedPoints
        bufferedPoints.removeAll()
        let jumpsSec = pendingJumpSeconds
        pendingJumpSeconds.removeAll()
        let isRun = running
        let isPaused = paused
        stateLock.unlock()

        let jsPoints: JSArray = pts.map { $0.toJSObject() }
        return [
            "points": jsPoints,
            "pendingJumps": jumpsSec.count,
            "pendingJumpSeconds": jumpsSec,
            "running": isRun,
            "paused": isPaused
        ]
    }

    func syncStats(call: CAPPluginCall) {
        stateLock.lock()
        let isRun = running
        if !isRun {
            stateLock.unlock()
            return
        }
        if let val = call.getString("rideType") { rideType = val }
        if let val = call.getDouble("distanceMiles") { distanceMiles = val }
        if let val = call.getDouble("elapsedMs") {
            baseElapsedMs = val
            lastResumeMs = paused ? 0.0 : Date().timeIntervalSince1970 * 1000.0
        }
        if let val = call.getDouble("currentSpeedMph") { currentSpeedMph = val }
        if let val = call.getDouble("maxSpeedMph") { maxSpeedMph = val }
        if let val = call.getDouble("elevationGainFt") { elevationGainFt = val }
        if let val = call.getDouble("airTimeSec") { airTimeSec = val }
        if let val = call.getInt("jumpCount") { jumpCount = val }
        if let val = call.getInt("hardHitCount") { hardHitCount = val }
        stateLock.unlock()

        sendOrUpdateLockScreenNotification(force: false)
    }

    // MARK: - CLLocationManagerDelegate

    func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        guard let pending = pendingStartCall else { return }
        let status: CLAuthorizationStatus
        if #available(iOS 14.0, *) {
            status = manager.authorizationStatus
        } else {
            status = CLLocationManager.authorizationStatus()
        }
        guard status != .notDetermined else { return }
        pendingStartCall = nil
        if status == .authorizedAlways || status == .authorizedWhenInUse {
            beginSession(call: pending)
        } else {
            pending.reject("Location permission is required to track your ride on iPhone.")
        }
    }

    func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        stateLock.lock()
        let active = running && !paused
        stateLock.unlock()
        guard active else { return }

        for location in locations {
            guard location.horizontalAccuracy >= 0 else { continue }
            let lat = location.coordinate.latitude
            let lng = location.coordinate.longitude
            guard lat.isFinite, lng.isFinite, abs(lat) <= 90.0, abs(lng) <= 180.0 else { continue }

            let altMeters: Double? = location.verticalAccuracy >= 0 ? location.altitude : nil
            let altAccMeters: Double? = location.verticalAccuracy >= 0 ? location.verticalAccuracy : nil
            let speedMps: Double? = location.speed >= 0 ? location.speed : nil
            let tsMs = location.timestamp.timeIntervalSince1970 * 1000.0

            let pt = OpenBermTrackedPoint(
                lat: lat,
                lng: lng,
                altitudeMeters: altMeters,
                altitudeAccuracyMeters: altAccMeters,
                accuracyMeters: max(1.0, location.horizontalAccuracy),
                speedMps: speedMps,
                timestampMs: tsMs
            )

            stateLock.lock()
            if bufferedPoints.count >= Self.maxBufferedPoints {
                bufferedPoints.removeFirst()
            }
            bufferedPoints.append(pt)
            updateMirrorStatsLocked(pt)
            stateLock.unlock()

            DispatchQueue.main.async { [weak self] in
                self?.plugin?.emitLocationUpdate(point: pt)
            }
        }
        sendOrUpdateLockScreenNotification(force: false)
    }

    // MARK: - Motion Sensor (Jump Air Time & Hard Hits)

    private func resetJumpDetectorLocked() {
        accelHasSample = false
        accelSmoothedG = 9.81
        accelInAir = false
        accelAirStartMs = 0.0
        accelBelowTakeoffMs = 0.0
        accelMinG = 9.81
        accelFlightSamples = 0
        accelFlightSumG = 0.0
        accelFlightLowGCount = 0
        accelLastLowGMs = 0.0
        accelPendingLanding = false
        accelPendingAirDurationMs = 0.0
        accelPendingMinG = 9.81
        accelPendingMeanG = 9.81
        accelPendingExitMs = 0.0
        accelPendingPeakG = 0.0
        accelLastSampleMs = 0.0
    }

    private func startAccelerometerMonitoring() {
        guard motionManager.isAccelerometerAvailable, !motionManager.isAccelerometerActive else { return }
        motionManager.accelerometerUpdateInterval = 1.0 / 50.0
        motionManager.startAccelerometerUpdates(to: motionQueue) { [weak self] data, _ in
            guard let self, let acc = data?.acceleration else { return }
            let totalG = sqrt(acc.x * acc.x + acc.y * acc.y + acc.z * acc.z)
            let rawG = totalG * 9.80665
            guard rawG.isFinite else { return }
            let ts = Date().timeIntervalSince1970 * 1000.0

            self.stateLock.lock()
            let active = self.running && !self.paused
            if !active {
                self.resetJumpDetectorLocked()
                self.stateLock.unlock()
                return
            }
            if self.accelLastSampleMs > 0.0 && ts <= self.accelLastSampleMs {
                self.stateLock.unlock()
                return
            }
            if self.accelLastSampleMs > 0.0 && ts - self.accelLastSampleMs > 500.0 {
                self.accelInAir = false
                self.accelAirStartMs = 0.0
                self.accelBelowTakeoffMs = 0.0
                self.accelFlightSamples = 0
                self.accelFlightSumG = 0.0
                self.accelFlightLowGCount = 0
                self.accelPendingLanding = false
                self.accelSmoothedG = rawG
                self.accelHasSample = false
            }

            let smoothedG = self.accelHasSample ? (self.accelSmoothedG * 0.55 + rawG * 0.45) : rawG
            self.accelSmoothedG = smoothedG
            self.accelHasSample = true
            self.accelLastSampleMs = ts

            if rawG > 21.0 && ts - self.lastHardHitMs > 1500.0 {
                self.lastHardHitMs = ts
                self.hardHitCount += 1
            }

            var loggedJumpSec: Double?
            if self.accelPendingLanding {
                self.accelPendingPeakG = max(self.accelPendingPeakG, rawG)
                let shortOrMedOk = self.accelPendingAirDurationMs < 550.0 && self.accelPendingPeakG >= 14.5
                let bigJumpOk = self.accelPendingAirDurationMs >= 550.0
                    && (self.accelPendingPeakG >= 13.0
                    || (self.accelPendingMeanG <= 4.0 && self.accelPendingMinG <= 2.8 && self.accelPendingPeakG >= 11.0))
                if shortOrMedOk || bigJumpOk {
                    let sec = max(0.3, min(3.5, self.accelPendingAirDurationMs / 1000.0))
                    loggedJumpSec = (sec * 10.0).rounded() / 10.0
                    self.accelLastJumpConfirmedMs = ts
                    self.accelPendingLanding = false
                } else if ts - self.accelPendingExitMs >= 180.0 {
                    self.accelPendingLanding = false
                }
            } else if !self.accelInAir {
                if rawG < 7.2 && self.accelBelowTakeoffMs == 0.0 {
                    self.accelBelowTakeoffMs = ts
                } else if rawG >= 8.2 {
                    self.accelBelowTakeoffMs = 0.0
                }
                if (smoothedG <= 4.6 || rawG <= 3.8) && ts - self.accelLastJumpConfirmedMs >= 1100.0 {
                    self.accelInAir = true
                    self.accelAirStartMs = (self.accelBelowTakeoffMs > 0.0 && ts - self.accelBelowTakeoffMs <= 45.0)
                        ? self.accelBelowTakeoffMs
                        : ts
                    self.accelMinG = rawG
                    self.accelFlightSamples = 1
                    self.accelFlightSumG = rawG
                    self.accelFlightLowGCount = rawG < 5.5 ? 1 : 0
                    self.accelLastLowGMs = ts
                }
            } else {
                let elapsedAir = ts - self.accelAirStartMs
                if elapsedAir > 3500.0 {
                    self.accelInAir = false
                    self.accelBelowTakeoffMs = 0.0
                    self.accelFlightSamples = 0
                    self.accelFlightSumG = 0.0
                    self.accelFlightLowGCount = 0
                } else if rawG >= 10.5
                    || (rawG >= 6.4 && smoothedG >= 6.4 && ts - self.accelLastLowGMs >= 55.0) {
                    let exitMs = rawG >= 10.5 ? ts : self.accelLastLowGMs
                    let airDurationMs = exitMs - self.accelAirStartMs
                    let minG = self.accelMinG
                    let meanG = self.accelFlightSamples > 0 ? (self.accelFlightSumG / Double(self.accelFlightSamples)) : 9.81
                    let lowGFraction = self.accelFlightSamples > 0 ? (Double(self.accelFlightLowGCount) / Double(self.accelFlightSamples)) : 0.0
                    let samples = self.accelFlightSamples

                    self.accelInAir = false
                    self.accelBelowTakeoffMs = 0.0
                    self.accelFlightSamples = 0
                    self.accelFlightSumG = 0.0
                    self.accelFlightLowGCount = 0

                    if airDurationMs >= 300.0 && airDurationMs <= 3500.0
                        && samples >= 3
                        && minG <= 3.6
                        && meanG <= 4.8
                        && lowGFraction >= 0.72 {
                        self.accelPendingLanding = true
                        self.accelPendingAirDurationMs = airDurationMs
                        self.accelPendingMinG = minG
                        self.accelPendingMeanG = meanG
                        self.accelPendingExitMs = exitMs
                        self.accelPendingPeakG = rawG

                        if rawG >= 14.5 || (airDurationMs >= 550.0 && rawG >= 13.0) {
                            let sec = max(0.3, min(3.5, airDurationMs / 1000.0))
                            loggedJumpSec = (sec * 10.0).rounded() / 10.0
                            self.accelLastJumpConfirmedMs = ts
                            self.accelPendingLanding = false
                        }
                    }
                } else {
                    self.accelMinG = min(self.accelMinG, rawG)
                    self.accelFlightSamples += 1
                    self.accelFlightSumG += rawG
                    if rawG < 5.5 { self.accelFlightLowGCount += 1 }
                    if rawG < 5.8 || smoothedG < 5.8 {
                        self.accelLastLowGMs = ts
                    }
                }
            }

            if let jumpSec = loggedJumpSec {
                self.airTimeSec = ((self.airTimeSec + jumpSec) * 10.0).rounded() / 10.0
                self.jumpCount += 1
                if self.plugin == nil {
                    self.pendingJumpSeconds.append(jumpSec)
                }
            }
            self.stateLock.unlock()

            if let jumpSec = loggedJumpSec {
                DispatchQueue.main.async {
                    self.plugin?.emitJumpLogged(seconds: jumpSec)
                    self.sendOrUpdateLockScreenNotification(force: true)
                }
            }
        }
    }

    private func stopAccelerometerMonitoring() {
        if motionManager.isAccelerometerActive {
            motionManager.stopAccelerometerUpdates()
        }
        stateLock.lock()
        resetJumpDetectorLocked()
        stateLock.unlock()
    }

    // MARK: - Telemetry & Notifications

    private func updateMirrorStatsLocked(_ pt: OpenBermTrackedPoint) {
        guard let prev = lastAcceptedPoint else {
            if pt.accuracyMeters > 35.0 { return }
            lastAcceptedPoint = pt
            lastMoveTimestampMs = pt.timestampMs
            applyMirrorAltitudeLocked(pt, maxStepFt: 250.0)
            return
        }

        if pt.accuracyMeters > 45.0 { return }
        if pt.timestampMs <= prev.timestampMs { return }

        let dtSec = (pt.timestampMs - prev.timestampMs) / 1000.0
        let segMiles = Self.haversineMiles(lat1: prev.lat, lng1: prev.lng, lat2: pt.lat, lng2: pt.lng)
        let segMeters = segMiles * 1609.344
        let minMoveMeters = max(6.5, min(28.0, (prev.accuracyMeters + pt.accuracyMeters) * 0.55))
        let hasChipSpeed = (pt.speedMps ?? -1.0) >= 0.0
        let chipMph = hasChipSpeed ? (pt.speedMps ?? 0.0) * 2.23693629 : 0.0
        let maxPlausibleMph = rideType == "offroad" ? 68.0 : 48.0

        if segMeters < minMoveMeters || (hasChipSpeed && chipMph < 0.8 && segMeters < max(18.0, prev.accuracyMeters + pt.accuracyMeters)) {
            if hasChipSpeed && chipMph < 1.0 {
                currentSpeedMph = 0.0
            }
            return
        }

        if dtSec < 0.6 && !hasChipSpeed { return }

        let impliedMph = (segMiles / dtSec) * 3600.0
        if impliedMph > maxPlausibleMph {
            if let relock = pendingRelock, pt.timestampMs > relock.timestampMs {
                let relockDt = (pt.timestampMs - relock.timestampMs) / 1000.0
                let relockMiles = Self.haversineMiles(lat1: relock.lat, lng1: relock.lng, lat2: pt.lat, lng2: pt.lng)
                let relockMph = relockDt > 0 ? (relockMiles / relockDt) * 3600.0 : 999.0
                if relockDt >= 1.0 && relockMph <= maxPlausibleMph {
                    pendingRelock = nil
                    speedWindow.removeAll()
                    currentSpeedMph = (hasChipSpeed && chipMph <= maxPlausibleMph) ? chipMph : 0.0
                    lastMoveTimestampMs = pt.timestampMs
                    applyMirrorAltitudeLocked(pt, maxStepFt: 1500.0)
                    lastAcceptedPoint = pt
                    return
                }
            }
            pendingRelock = pt
            return
        }
        pendingRelock = nil

        let rawSpeedMph: Double
        if hasChipSpeed && pt.accuracyMeters <= 30.0 && chipMph <= maxPlausibleMph {
            rawSpeedMph = chipMph
        } else if dtSec >= 1.0 && segMeters >= max(8.0, (prev.accuracyMeters + pt.accuracyMeters) * 0.65) {
            rawSpeedMph = min(maxPlausibleMph, impliedMph)
        } else {
            rawSpeedMph = currentSpeedMph
        }

        distanceMiles += segMiles
        currentSpeedMph = rawSpeedMph
        lastMoveTimestampMs = pt.timestampMs
        speedWindow.append(rawSpeedMph)
        if speedWindow.count > 3 {
            speedWindow.removeFirst()
        }

        var confirmedSpeed = 0.0
        if dtSec >= 5.0 && segMeters >= 25.0 && rawSpeedMph >= 1.5 {
            confirmedSpeed = rawSpeedMph
        } else if speedWindow.count >= 2 {
            confirmedSpeed = min(speedWindow[speedWindow.count - 1], speedWindow[speedWindow.count - 2])
        }
        if confirmedSpeed >= 1.5 && confirmedSpeed > maxSpeedMph {
            maxSpeedMph = confirmedSpeed
        }

        applyMirrorAltitudeLocked(pt, maxStepFt: 250.0)
        lastAcceptedPoint = pt
    }

    private func applyMirrorAltitudeLocked(_ pt: OpenBermTrackedPoint, maxStepFt: Double) {
        guard let altM = pt.altitudeMeters else { return }
        if altM == 0.0 && pt.altitudeAccuracyMeters == nil { return }
        if let altAcc = pt.altitudeAccuracyMeters, altAcc > 35.0 { return }

        let altFt = altM * 3.28084
        guard let lastFt = lastAltitudeFt else {
            lastAltitudeFt = altFt
            return
        }
        let delta = altFt - lastFt
        if abs(delta) > maxStepFt { return }
        if delta >= 5.0 {
            elevationGainFt += delta
            lastAltitudeFt = altFt
        } else if delta <= -5.0 {
            lastAltitudeFt = altFt
        }
    }

    private func sendOrUpdateLockScreenNotification(force: Bool) {
        let nowSec = Date().timeIntervalSince1970
        if !force && nowSec - lastNotificationSentAt < 10.0 {
            return
        }

        stateLock.lock()
        guard running else {
            stateLock.unlock()
            return
        }
        let dist = distanceMiles
        let nowMs = nowSec * 1000.0
        let elapsedMs = (!paused && lastResumeMs > 0.0)
            ? baseElapsedMs + max(0.0, nowMs - lastResumeMs)
            : baseElapsedMs
        let maxSpd = maxSpeedMph
        let elev = elevationGainFt
        let air = airTimeSec
        let jumps = jumpCount
        let hits = hardHitCount
        let isPaused = paused
        stateLock.unlock()

        let elapsedHours = elapsedMs / 3_600_000.0
        let avgSpd = (elapsedHours > 0.0 && dist > 0.0) ? min(80.0, dist / elapsedHours) : 0.0
        let aggroScore = Self.computeAggroScore(
            dist: dist,
            maxSpd: maxSpd,
            avgSpd: avgSpd,
            air: air,
            jumps: jumps,
            elev: elev,
            hits: hits
        )
        let aggroLabel = Self.aggroLabel(score: aggroScore)
        let clock = Self.formatClock(ms: elapsedMs)

        let center = UNUserNotificationCenter.current()
        center.getNotificationSettings { [weak self] settings in
            guard let self else { return }
            let allowed = settings.authorizationStatus == .authorized
                || settings.authorizationStatus == .provisional
            guard allowed else { return }

            self.lastNotificationSentAt = Date().timeIntervalSince1970
            let content = UNMutableNotificationContent()
            content.title = String(
                format: "%@Open Berm · %.2f mi · %@",
                isPaused ? "Paused · " : "",
                dist,
                clock
            )
            content.subtitle = String(format: "%@ (%d/100)", aggroLabel, aggroScore)
            content.body = String(
                format: "Miles: %.2f mi  |  Air: %.1fs (%d jumps)\nTop: %.1f mph  |  Avg: %.1f mph  |  +%d ft",
                dist,
                air,
                jumps,
                maxSpd,
                avgSpd,
                Int(elev.rounded())
            )
            content.categoryIdentifier = Self.categoryId
            content.sound = nil
            if #available(iOS 15.0, *) {
                content.interruptionLevel = .passive
            }

            let request = UNNotificationRequest(
                identifier: Self.notificationId,
                content: content,
                trigger: nil
            )
            center.add(request, withCompletionHandler: nil)
        }
    }

    // MARK: - UNUserNotificationCenterDelegate

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                willPresent notification: UNNotification,
                                withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        if #available(iOS 14.0, *) {
            completionHandler([.banner, .list])
        } else {
            completionHandler([.alert])
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter,
                                didReceive response: UNNotificationResponse,
                                withCompletionHandler completionHandler: @escaping () -> Void) {
        switch response.actionIdentifier {
        case Self.actionLogJump:
            stateLock.lock()
            airTimeSec = ((airTimeSec + 0.8) * 10.0).rounded() / 10.0
            jumpCount += 1
            if plugin == nil {
                pendingJumpSeconds.append(0.8)
            }
            stateLock.unlock()
            DispatchQueue.main.async { [weak self] in
                self?.plugin?.emitJumpLogged(seconds: 0.8)
                self?.sendOrUpdateLockScreenNotification(force: true)
            }
        case Self.actionTogglePause:
            stateLock.lock()
            let wasPaused = paused
            stateLock.unlock()
            if wasPaused {
                resumeTracking(notifyJS: true)
            } else {
                pauseTracking(notifyJS: true)
            }
        default:
            break
        }
        completionHandler()
    }

    // MARK: - Pure Math Helpers

    private static func haversineMiles(lat1: Double, lng1: Double, lat2: Double, lng2: Double) -> Double {
        let r = 3958.8
        let dLat = (lat2 - lat1) * .pi / 180.0
        let dLng = (lng2 - lng1) * .pi / 180.0
        let a = pow(sin(dLat / 2.0), 2)
            + cos(lat1 * .pi / 180.0) * cos(lat2 * .pi / 180.0) * pow(sin(dLng / 2.0), 2)
        return 2.0 * r * atan2(sqrt(a), sqrt(max(0.0, 1.0 - a)))
    }

    private static func formatClock(ms: Double) -> String {
        let totalSec = max(0, Int((ms / 1000.0).rounded(.down)))
        let hrs = totalSec / 3600
        let mins = (totalSec % 3600) / 60
        let secs = totalSec % 60
        if hrs > 0 {
            return String(format: "%d:%02d:%02d", hrs, mins, secs)
        }
        return String(format: "%02d:%02d", mins, secs)
    }

    private static func computeAggroScore(
        dist: Double,
        maxSpd: Double,
        avgSpd: Double,
        air: Double,
        jumps: Int,
        elev: Double,
        hits: Int
    ) -> Int {
        if maxSpd == 0.0 && avgSpd == 0.0 && air == 0.0 && jumps == 0 && elev == 0.0 && hits == 0 {
            return 0
        }
        let speedPts = min(25.0, maxSpd * 0.95) + min(10.0, avgSpd * 0.6)
        let airPts = min(25.0, air * 4.5) + min(10.0, Double(jumps) * 2.5)
        let elevPerMile = dist >= 0.05 ? elev / dist : elev * 2.0
        let climbPts = min(20.0, elev / 40.0 + min(10.0, elevPerMile / 35.0))
        let hitPts = min(10.0, Double(hits) * 2.5)
        return Int(max(1.0, min(100.0, speedPts + airPts + climbPts + hitPts)).rounded())
    }

    private static func aggroLabel(score: Int) -> String {
        if score <= 0 { return "Ready" }
        if score < 25 { return "Cruising" }
        if score < 50 { return "Flowing" }
        if score < 75 { return "Charging" }
        if score < 90 { return "Rowdy" }
        return "Full Send"
    }
}

@objc(NativeRideTrackerPlugin)
public class NativeRideTrackerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeRideTrackerPlugin"
    public let jsName = "NativeRideTracker"
    public let pluginMethods: [CAPPluginMethod] = [
        .init(name: "startTracking", returnType: CAPPluginReturnPromise),
        .init(name: "pauseTracking", returnType: CAPPluginReturnPromise),
        .init(name: "resumeTracking", returnType: CAPPluginReturnPromise),
        .init(name: "stopTracking", returnType: CAPPluginReturnPromise),
        .init(name: "drainBufferedPoints", returnType: CAPPluginReturnPromise),
        .init(name: "syncStats", returnType: CAPPluginReturnPromise)
    ]

    public override func load() {
        super.load()
        NativeRideTrackerManager.shared.plugin = self
    }

    deinit {
        if NativeRideTrackerManager.shared.plugin === self {
            NativeRideTrackerManager.shared.plugin = nil
        }
    }

    @objc func startTracking(_ call: CAPPluginCall) {
        NativeRideTrackerManager.shared.startTracking(call: call)
    }

    @objc func pauseTracking(_ call: CAPPluginCall) {
        NativeRideTrackerManager.shared.pauseTracking()
        call.resolve()
    }

    @objc func resumeTracking(_ call: CAPPluginCall) {
        NativeRideTrackerManager.shared.resumeTracking()
        call.resolve()
    }

    @objc func stopTracking(_ call: CAPPluginCall) {
        call.resolve(NativeRideTrackerManager.shared.stopTracking())
    }

    @objc func drainBufferedPoints(_ call: CAPPluginCall) {
        call.resolve(NativeRideTrackerManager.shared.drainResult())
    }

    @objc func syncStats(_ call: CAPPluginCall) {
        NativeRideTrackerManager.shared.syncStats(call: call)
        call.resolve()
    }

    func emitLocationUpdate(point: OpenBermTrackedPoint) {
        notifyListeners("locationUpdate", data: point.toJSObject())
    }

    func emitJumpLogged(seconds: Double) {
        notifyListeners("jumpLogged", data: ["seconds": seconds])
    }

    func emitPauseToggled(paused: Bool) {
        notifyListeners("pauseToggled", data: ["paused": paused])
    }
}
