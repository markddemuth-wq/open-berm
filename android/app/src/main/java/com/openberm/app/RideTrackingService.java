package com.openberm.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.widget.RemoteViews;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

public class RideTrackingService extends Service implements SensorEventListener {

    public static final String ACTION_START = "com.openberm.app.action.START";
    public static final String ACTION_PAUSE = "com.openberm.app.action.PAUSE";
    public static final String ACTION_RESUME = "com.openberm.app.action.RESUME";
    public static final String ACTION_STOP = "com.openberm.app.action.STOP";
    public static final String ACTION_LOG_JUMP = "com.openberm.app.action.LOG_JUMP";
    public static final String ACTION_SYNC_STATS = "com.openberm.app.action.SYNC_STATS";
    public static final String ACTION_TOGGLE_PAUSE = "com.openberm.app.action.TOGGLE_PAUSE";

    private static final String CHANNEL_ID = "openberm_live_ride";
    private static final int NOTIF_ID = 8421;
    private static final int MAX_BUFFERED_POINTS = 4000;

    public static class TrackedPoint {
        public final double lat;
        public final double lng;
        public final Double altitudeMeters;
        public final Double altitudeAccuracyMeters;
        public final double accuracyMeters;
        public final Double speedMps;
        public final long timestampMs;

        public TrackedPoint(
                double lat,
                double lng,
                Double altitudeMeters,
                Double altitudeAccuracyMeters,
                double accuracyMeters,
                Double speedMps,
                long timestampMs
        ) {
            this.lat = lat;
            this.lng = lng;
            this.altitudeMeters = altitudeMeters;
            this.altitudeAccuracyMeters = altitudeAccuracyMeters;
            this.accuracyMeters = accuracyMeters;
            this.speedMps = speedMps;
            this.timestampMs = timestampMs;
        }
    }

    public interface Callbacks {
        void onLocationUpdate(TrackedPoint point);
        void onJumpLogged(double seconds);
        void onPauseToggled(boolean isPaused);
    }

    private static final Object LOCK = new Object();
    private static final List<TrackedPoint> bufferedPoints = new ArrayList<>();
    private static final List<Double> pendingJumpSeconds = new ArrayList<>();
    private static volatile boolean running = false;
    private static volatile boolean paused = false;
    private static volatile Callbacks callbacks = null;

    // Live telemetry mirror so lock-screen notification updates cleanly while screen is completely off
    private static String rideType = "mtb";
    private static double distanceMiles = 0.0;
    private static long baseElapsedMs = 0L;
    private static long lastResumeMs = 0L;
    private static double currentSpeedMph = 0.0;
    private static double maxSpeedMph = 0.0;
    private static double elevationGainFt = 0.0;
    private static double airTimeSec = 0.0;
    private static int jumpCount = 0;
    private static int hardHitCount = 0;
    private static Double lastAltitudeFt = null;
    private static TrackedPoint lastAcceptedPoint = null;
    private static TrackedPoint pendingRelock = null;
    private static final List<Double> speedWindow = new ArrayList<>();
    private static long lastMoveTimestampMs = 0L;

    private LocationManager locationManager;
    private SensorManager sensorManager;
    private Sensor accelerometerSensor;
    private boolean accelRegistered = false;
    private PowerManager.WakeLock wakeLock;
    private final Handler tickerHandler = new Handler(Looper.getMainLooper());
    private boolean tickerActive = false;

    // Calibrated 3-phase accelerometer jump detector state (m/s^2)
    private boolean accelHasSample = false;
    private double accelSmoothedG = 9.81;
    private boolean accelInAir = false;
    private long accelAirStartMs = 0L;
    private long accelBelowTakeoffMs = 0L;
    private double accelMinG = 9.81;
    private int accelFlightSamples = 0;
    private double accelFlightSumG = 0.0;
    private int accelFlightLowGCount = 0;
    private long accelLastLowGMs = 0L;
    private boolean accelPendingLanding = false;
    private long accelPendingAirDurationMs = 0L;
    private double accelPendingMinG = 9.81;
    private double accelPendingMeanG = 9.81;
    private long accelPendingExitMs = 0L;
    private double accelPendingPeakG = 0.0;
    private long accelLastJumpConfirmedMs = 0L;
    private long accelLastHardHitMs = 0L;
    private long accelLastSampleMs = 0L;

    private final Runnable tickerRunnable = new Runnable() {
        @Override
        public void run() {
            if (!running) {
                tickerActive = false;
                return;
            }
            if (!paused) {
                long now = System.currentTimeMillis();
                synchronized (LOCK) {
                    if (lastMoveTimestampMs > 0 && now - lastMoveTimestampMs > 6000L && currentSpeedMph > 0) {
                        currentSpeedMph = 0.0;
                    }
                }
                updateNotification();
            }
            tickerHandler.postDelayed(this, 2000L);
        }
    };

    private final LocationListener gpsListener = new LocationListener() {
        @Override
        public void onLocationChanged(@NonNull Location location) {
            handleLocation(location);
        }

        @Override
        public void onStatusChanged(String provider, int status, Bundle extras) {}

        @Override
        public void onProviderEnabled(@NonNull String provider) {}

        @Override
        public void onProviderDisabled(@NonNull String provider) {}
    };

    private final LocationListener fallbackListener = new LocationListener() {
        @Override
        public void onLocationChanged(@NonNull Location location) {
            handleLocation(location);
        }

        @Override
        public void onStatusChanged(String provider, int status, Bundle extras) {}

        @Override
        public void onProviderEnabled(@NonNull String provider) {}

        @Override
        public void onProviderDisabled(@NonNull String provider) {}
    };

    public static void setCallbacks(@Nullable Callbacks cb) {
        callbacks = cb;
    }

    public static boolean isServiceRunning() {
        return running;
    }

    public static boolean isServicePaused() {
        return paused;
    }

    public static List<TrackedPoint> drainBufferedPoints() {
        synchronized (LOCK) {
            List<TrackedPoint> copy = new ArrayList<>(bufferedPoints);
            bufferedPoints.clear();
            return copy;
        }
    }

    public static List<Double> drainPendingJumpSeconds() {
        synchronized (LOCK) {
            List<Double> copy = new ArrayList<>(pendingJumpSeconds);
            pendingJumpSeconds.clear();
            return copy;
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        sensorManager = (SensorManager) getSystemService(Context.SENSOR_SERVICE);
        if (sensorManager != null) {
            accelerometerSensor = sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER);
        }
        createNotificationChannel();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null && intent.getAction() != null ? intent.getAction() : ACTION_START;

        if (ACTION_STOP.equals(action)) {
            stopEverythingAndSelf();
            return START_NOT_STICKY;
        }

        if (ACTION_PAUSE.equals(action)) {
            pauseRecording(false);
            return START_STICKY;
        }

        if (ACTION_RESUME.equals(action)) {
            resumeRecording(false);
            return START_STICKY;
        }

        if (ACTION_TOGGLE_PAUSE.equals(action)) {
            if (paused) {
                resumeRecording(true);
            } else {
                pauseRecording(true);
            }
            return START_STICKY;
        }

        if (ACTION_LOG_JUMP.equals(action)) {
            synchronized (LOCK) {
                airTimeSec = Math.round((airTimeSec + 0.8) * 10.0) / 10.0;
                jumpCount += 1;
            }
            Callbacks cb = callbacks;
            if (cb != null) {
                cb.onJumpLogged(0.8);
            } else {
                synchronized (LOCK) {
                    pendingJumpSeconds.add(0.8);
                }
            }
            updateNotification();
            return START_STICKY;
        }

        if (ACTION_SYNC_STATS.equals(action)) {
            if (intent != null) {
                synchronized (LOCK) {
                    if (intent.hasExtra("rideType")) rideType = intent.getStringExtra("rideType");
                    if (intent.hasExtra("distanceMiles")) distanceMiles = intent.getDoubleExtra("distanceMiles", distanceMiles);
                    if (intent.hasExtra("elapsedMs")) {
                        baseElapsedMs = intent.getLongExtra("elapsedMs", baseElapsedMs);
                        lastResumeMs = paused ? 0L : System.currentTimeMillis();
                    }
                    if (intent.hasExtra("currentSpeedMph")) currentSpeedMph = intent.getDoubleExtra("currentSpeedMph", currentSpeedMph);
                    if (intent.hasExtra("maxSpeedMph")) maxSpeedMph = intent.getDoubleExtra("maxSpeedMph", maxSpeedMph);
                    if (intent.hasExtra("elevationGainFt")) elevationGainFt = intent.getDoubleExtra("elevationGainFt", elevationGainFt);
                    if (intent.hasExtra("airTimeSec")) airTimeSec = intent.getDoubleExtra("airTimeSec", airTimeSec);
                    if (intent.hasExtra("jumpCount")) jumpCount = intent.getIntExtra("jumpCount", jumpCount);
                    if (intent.hasExtra("hardHitCount")) hardHitCount = intent.getIntExtra("hardHitCount", hardHitCount);
                }
            }
            updateNotification();
            return START_STICKY;
        }

        // ACTION_START
        synchronized (LOCK) {
            if (intent != null) {
                String rt = intent.getStringExtra("rideType");
                rideType = (rt != null && !rt.isEmpty()) ? rt : "mtb";
                distanceMiles = intent.getDoubleExtra("distanceMiles", 0.0);
                baseElapsedMs = intent.getLongExtra("elapsedMs", 0L);
                maxSpeedMph = intent.getDoubleExtra("maxSpeedMph", 0.0);
                elevationGainFt = intent.getDoubleExtra("elevationGainFt", 0.0);
                airTimeSec = intent.getDoubleExtra("airTimeSec", 0.0);
                jumpCount = intent.getIntExtra("jumpCount", 0);
                hardHitCount = intent.getIntExtra("hardHitCount", 0);
            }
            currentSpeedMph = 0.0;
            lastAltitudeFt = null;
            lastAcceptedPoint = null;
            pendingRelock = null;
            speedWindow.clear();
            lastMoveTimestampMs = 0L;
            bufferedPoints.clear();
            pendingJumpSeconds.clear();
            paused = false;
            running = true;
            lastResumeMs = System.currentTimeMillis();
        }
        resetJumpDetector();

        Notification initialNotif = buildNotification();
        int fgType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                ? ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
                : 0;
        ServiceCompat.startForeground(this, NOTIF_ID, initialNotif, fgType);

        acquireWakeLock();
        startLocationUpdates();
        startAccelerometerUpdates();
        startTicker();
        return START_STICKY;
    }

    private void pauseRecording(boolean notifyCallbacks) {
        synchronized (LOCK) {
            if (!paused && lastResumeMs > 0L) {
                baseElapsedMs += Math.max(0L, System.currentTimeMillis() - lastResumeMs);
            }
            paused = true;
            lastResumeMs = 0L;
            currentSpeedMph = 0.0;
        }
        stopLocationUpdates();
        stopAccelerometerUpdates();
        releaseWakeLock();
        updateNotification();
        if (notifyCallbacks && callbacks != null) {
            callbacks.onPauseToggled(true);
        }
    }

    private void resumeRecording(boolean notifyCallbacks) {
        synchronized (LOCK) {
            if (!running) {
                running = true;
            }
            paused = false;
            lastResumeMs = System.currentTimeMillis();
        }
        resetJumpDetector();
        int fgType = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                ? ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
                : 0;
        ServiceCompat.startForeground(this, NOTIF_ID, buildNotification(), fgType);
        acquireWakeLock();
        startLocationUpdates();
        startAccelerometerUpdates();
        startTicker();
        updateNotification();
        if (notifyCallbacks && callbacks != null) {
            callbacks.onPauseToggled(false);
        }
    }

    private void stopEverythingAndSelf() {
        running = false;
        paused = false;
        tickerActive = false;
        tickerHandler.removeCallbacks(tickerRunnable);
        stopLocationUpdates();
        stopAccelerometerUpdates();
        releaseWakeLock();
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.cancel(NOTIF_ID);
        }
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    private void startTicker() {
        if (!tickerActive) {
            tickerActive = true;
            tickerHandler.postDelayed(tickerRunnable, 2000L);
        }
    }

    private void acquireWakeLock() {
        try {
            if (wakeLock == null) {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "OpenBerm:RideGPS");
                    wakeLock.setReferenceCounted(false);
                }
            }
            if (wakeLock != null && !wakeLock.isHeld()) {
                wakeLock.acquire(12L * 60L * 60L * 1000L);
            }
        } catch (Exception ignored) {
        }
    }

    private void releaseWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Exception ignored) {
        }
    }

    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private void startLocationUpdates() {
        if (locationManager == null || !hasLocationPermission()) return;
        stopLocationUpdates();
        try {
            if (locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1500L, 0f, gpsListener, Looper.getMainLooper());
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && locationManager.hasProvider(LocationManager.FUSED_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.FUSED_PROVIDER, 2500L, 0f, fallbackListener, Looper.getMainLooper());
            } else if (!locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)
                    && locationManager.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                locationManager.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 3000L, 0f, fallbackListener, Looper.getMainLooper());
            }
        } catch (SecurityException | IllegalArgumentException ignored) {
        }
    }

    private void stopLocationUpdates() {
        if (locationManager == null) return;
        try {
            locationManager.removeUpdates(gpsListener);
            locationManager.removeUpdates(fallbackListener);
        } catch (Exception ignored) {
        }
    }

    private void resetJumpDetector() {
        accelHasSample = false;
        accelSmoothedG = 9.81;
        accelInAir = false;
        accelAirStartMs = 0L;
        accelBelowTakeoffMs = 0L;
        accelMinG = 9.81;
        accelFlightSamples = 0;
        accelFlightSumG = 0.0;
        accelFlightLowGCount = 0;
        accelLastLowGMs = 0L;
        accelPendingLanding = false;
        accelPendingAirDurationMs = 0L;
        accelPendingMinG = 9.81;
        accelPendingMeanG = 9.81;
        accelPendingExitMs = 0L;
        accelPendingPeakG = 0.0;
        accelLastSampleMs = 0L;
    }

    private void startAccelerometerUpdates() {
        if (sensorManager == null || accelerometerSensor == null || accelRegistered) return;
        try {
            sensorManager.registerListener(this, accelerometerSensor, SensorManager.SENSOR_DELAY_GAME);
            accelRegistered = true;
        } catch (Exception ignored) {
        }
    }

    private void stopAccelerometerUpdates() {
        if (sensorManager != null && accelRegistered) {
            try {
                sensorManager.unregisterListener(this);
            } catch (Exception ignored) {
            }
            accelRegistered = false;
        }
        resetJumpDetector();
    }

    @Override
    public void onAccuracyChanged(Sensor sensor, int accuracy) {}

    @Override
    public void onSensorChanged(SensorEvent event) {
        if (!running || paused || event == null || event.sensor == null) return;
        if (event.sensor.getType() != Sensor.TYPE_ACCELEROMETER) return;

        double rawG = Math.sqrt(
                event.values[0] * event.values[0]
                        + event.values[1] * event.values[1]
                        + event.values[2] * event.values[2]
        );
        if (Double.isNaN(rawG) || Double.isInfinite(rawG)) return;

        long ts = System.currentTimeMillis();
        if (accelLastSampleMs > 0L && ts <= accelLastSampleMs) return;

        if (accelLastSampleMs > 0L && ts - accelLastSampleMs > 500L) {
            accelInAir = false;
            accelAirStartMs = 0L;
            accelBelowTakeoffMs = 0L;
            accelFlightSamples = 0;
            accelFlightSumG = 0.0;
            accelFlightLowGCount = 0;
            accelPendingLanding = false;
            accelSmoothedG = rawG;
            accelHasSample = false;
        }

        double smoothedG = accelHasSample ? (accelSmoothedG * 0.55 + rawG * 0.45) : rawG;
        accelSmoothedG = smoothedG;
        accelHasSample = true;
        accelLastSampleMs = ts;

        boolean hitLogged = false;
        if (rawG > 21.0 && ts - accelLastHardHitMs > 1500L) {
            accelLastHardHitMs = ts;
            synchronized (LOCK) {
                hardHitCount += 1;
            }
            hitLogged = true;
        }

        double confirmedJumpSec = 0.0;

        if (accelPendingLanding) {
            accelPendingPeakG = Math.max(accelPendingPeakG, rawG);
            boolean shortOrMedOk = accelPendingAirDurationMs < 550L && accelPendingPeakG >= 14.5;
            boolean bigJumpOk = accelPendingAirDurationMs >= 550L
                    && (accelPendingPeakG >= 13.0
                    || (accelPendingMeanG <= 4.0 && accelPendingMinG <= 2.8 && accelPendingPeakG >= 11.0));
            if (shortOrMedOk || bigJumpOk) {
                double sec = Math.max(0.3, Math.min(3.5, accelPendingAirDurationMs / 1000.0));
                confirmedJumpSec = Math.round(sec * 10.0) / 10.0;
                accelLastJumpConfirmedMs = ts;
                accelPendingLanding = false;
            } else if (ts - accelPendingExitMs >= 180L) {
                accelPendingLanding = false;
            }
        } else if (!accelInAir) {
            if (rawG < 7.2 && accelBelowTakeoffMs == 0L) {
                accelBelowTakeoffMs = ts;
            } else if (rawG >= 8.2) {
                accelBelowTakeoffMs = 0L;
            }
            if ((smoothedG <= 4.6 || rawG <= 3.8) && ts - accelLastJumpConfirmedMs >= 1100L) {
                accelInAir = true;
                accelAirStartMs = (accelBelowTakeoffMs > 0L && ts - accelBelowTakeoffMs <= 45L)
                        ? accelBelowTakeoffMs
                        : ts;
                accelMinG = rawG;
                accelFlightSamples = 1;
                accelFlightSumG = rawG;
                accelFlightLowGCount = rawG < 5.5 ? 1 : 0;
                accelLastLowGMs = ts;
            }
        } else {
            long elapsedAir = ts - accelAirStartMs;
            if (elapsedAir > 3500L) {
                accelInAir = false;
                accelBelowTakeoffMs = 0L;
                accelFlightSamples = 0;
                accelFlightSumG = 0.0;
                accelFlightLowGCount = 0;
            } else if (rawG >= 10.5
                    || (rawG >= 6.4 && smoothedG >= 6.4 && ts - accelLastLowGMs >= 55L)) {
                long exitMs = rawG >= 10.5 ? ts : accelLastLowGMs;
                long airDurationMs = exitMs - accelAirStartMs;
                double minG = accelMinG;
                double meanG = accelFlightSamples > 0 ? (accelFlightSumG / accelFlightSamples) : 9.81;
                double lowGFraction = accelFlightSamples > 0 ? ((double) accelFlightLowGCount / accelFlightSamples) : 0.0;
                int samples = accelFlightSamples;

                accelInAir = false;
                accelBelowTakeoffMs = 0L;
                accelFlightSamples = 0;
                accelFlightSumG = 0.0;
                accelFlightLowGCount = 0;

                if (airDurationMs >= 300L && airDurationMs <= 3500L
                        && samples >= 3
                        && minG <= 3.6
                        && meanG <= 4.8
                        && lowGFraction >= 0.72) {
                    accelPendingLanding = true;
                    accelPendingAirDurationMs = airDurationMs;
                    accelPendingMinG = minG;
                    accelPendingMeanG = meanG;
                    accelPendingExitMs = exitMs;
                    accelPendingPeakG = rawG;

                    if (rawG >= 14.5 || (airDurationMs >= 550L && rawG >= 13.0)) {
                        double sec = Math.max(0.3, Math.min(3.5, airDurationMs / 1000.0));
                        confirmedJumpSec = Math.round(sec * 10.0) / 10.0;
                        accelLastJumpConfirmedMs = ts;
                        accelPendingLanding = false;
                    }
                }
            } else {
                accelMinG = Math.min(accelMinG, rawG);
                accelFlightSamples += 1;
                accelFlightSumG += rawG;
                if (rawG < 5.5) accelFlightLowGCount += 1;
                if (rawG < 5.8 || smoothedG < 5.8) {
                    accelLastLowGMs = ts;
                }
            }
        }

        if (confirmedJumpSec > 0.0) {
            synchronized (LOCK) {
                airTimeSec = Math.round((airTimeSec + confirmedJumpSec) * 10.0) / 10.0;
                jumpCount += 1;
                if (callbacks == null) {
                    pendingJumpSeconds.add(confirmedJumpSec);
                }
            }
            Callbacks cb = callbacks;
            if (cb != null) {
                cb.onJumpLogged(confirmedJumpSec);
            }
            updateNotification();
        } else if (hitLogged) {
            updateNotification();
        }
    }

    private void handleLocation(Location location) {
        if (!running || paused || location == null) return;

        double lat = location.getLatitude();
        double lng = location.getLongitude();
        if (Double.isNaN(lat) || Double.isNaN(lng) || Math.abs(lat) > 90.0 || Math.abs(lng) > 180.0) return;

        double acc = location.hasAccuracy() && location.getAccuracy() > 0f ? location.getAccuracy() : 15.0;
        Double altMeters = location.hasAltitude() ? location.getAltitude() : null;
        Double altAcc = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && location.hasVerticalAccuracy())
                ? (double) location.getVerticalAccuracyMeters()
                : null;
        Double speedMps = (location.hasSpeed() && location.getSpeed() >= 0f)
                ? (double) location.getSpeed()
                : null;
        long ts = location.getTime() > 0L ? location.getTime() : System.currentTimeMillis();

        TrackedPoint pt = new TrackedPoint(lat, lng, altMeters, altAcc, acc, speedMps, ts);
        synchronized (LOCK) {
            if (bufferedPoints.size() >= MAX_BUFFERED_POINTS) {
                bufferedPoints.remove(0);
            }
            bufferedPoints.add(pt);
            updateMirrorStatsLocked(pt);
        }

        Callbacks cb = callbacks;
        if (cb != null) {
            cb.onLocationUpdate(pt);
        }
        updateNotification();
    }

    private void updateMirrorStatsLocked(TrackedPoint pt) {
        if (lastAcceptedPoint == null) {
            if (pt.accuracyMeters > 35.0) return;
            lastAcceptedPoint = pt;
            lastMoveTimestampMs = pt.timestampMs;
            applyMirrorAltitudeLocked(pt, 250.0);
            return;
        }

        if (pt.accuracyMeters > 45.0) return;
        if (pt.timestampMs <= lastAcceptedPoint.timestampMs) return;

        double dtSec = (pt.timestampMs - lastAcceptedPoint.timestampMs) / 1000.0;
        double segMiles = haversineMiles(lastAcceptedPoint.lat, lastAcceptedPoint.lng, pt.lat, pt.lng);
        double segMeters = segMiles * 1609.344;
        double prevAcc = lastAcceptedPoint.accuracyMeters;
        double minMoveMeters = Math.max(6.5, Math.min(28.0, (prevAcc + pt.accuracyMeters) * 0.55));
        boolean hasChipSpeed = pt.speedMps != null && pt.speedMps >= 0.0;
        double chipMph = hasChipSpeed ? pt.speedMps * 2.23693629 : 0.0;
        double maxPlausibleMph = "offroad".equals(rideType) ? 68.0 : 48.0;

        if (segMeters < minMoveMeters || (hasChipSpeed && chipMph < 0.8 && segMeters < Math.max(18.0, prevAcc + pt.accuracyMeters))) {
            if (hasChipSpeed && chipMph < 1.0) {
                currentSpeedMph = 0.0;
            }
            return;
        }

        if (dtSec < 0.6 && !hasChipSpeed) return;

        double impliedMph = (segMiles / dtSec) * 3600.0;
        if (impliedMph > maxPlausibleMph) {
            if (pendingRelock != null && pt.timestampMs > pendingRelock.timestampMs) {
                double relockDt = (pt.timestampMs - pendingRelock.timestampMs) / 1000.0;
                double relockMiles = haversineMiles(pendingRelock.lat, pendingRelock.lng, pt.lat, pt.lng);
                double relockMph = relockDt > 0 ? (relockMiles / relockDt) * 3600.0 : 999.0;
                if (relockDt >= 1.0 && relockMph <= maxPlausibleMph) {
                    pendingRelock = null;
                    speedWindow.clear();
                    currentSpeedMph = (hasChipSpeed && chipMph <= maxPlausibleMph) ? chipMph : 0.0;
                    lastMoveTimestampMs = pt.timestampMs;
                    applyMirrorAltitudeLocked(pt, 1500.0);
                    lastAcceptedPoint = pt;
                    return;
                }
            }
            pendingRelock = pt;
            return;
        }
        pendingRelock = null;

        double rawSpeedMph;
        if (hasChipSpeed && pt.accuracyMeters <= 30.0 && chipMph <= maxPlausibleMph) {
            rawSpeedMph = chipMph;
        } else if (dtSec >= 1.0 && segMeters >= Math.max(8.0, (prevAcc + pt.accuracyMeters) * 0.65)) {
            rawSpeedMph = Math.min(maxPlausibleMph, impliedMph);
        } else {
            rawSpeedMph = currentSpeedMph;
        }

        distanceMiles += segMiles;
        currentSpeedMph = rawSpeedMph;
        lastMoveTimestampMs = pt.timestampMs;
        speedWindow.add(rawSpeedMph);
        if (speedWindow.size() > 3) {
            speedWindow.remove(0);
        }

        double confirmedSpeed = 0.0;
        if (dtSec >= 5.0 && segMeters >= 25.0 && rawSpeedMph >= 1.5) {
            confirmedSpeed = rawSpeedMph;
        } else if (speedWindow.size() >= 2) {
            confirmedSpeed = Math.min(speedWindow.get(speedWindow.size() - 1), speedWindow.get(speedWindow.size() - 2));
        }
        if (confirmedSpeed >= 1.5 && confirmedSpeed > maxSpeedMph) {
            maxSpeedMph = confirmedSpeed;
        }

        applyMirrorAltitudeLocked(pt, 250.0);
        lastAcceptedPoint = pt;
    }

    private void applyMirrorAltitudeLocked(TrackedPoint pt, double maxStepFt) {
        if (pt.altitudeMeters == null) return;
        if (pt.altitudeMeters == 0.0 && pt.altitudeAccuracyMeters == null) return;
        if (pt.altitudeAccuracyMeters != null && pt.altitudeAccuracyMeters > 35.0) return;

        double altFt = pt.altitudeMeters * 3.28084;
        if (lastAltitudeFt == null) {
            lastAltitudeFt = altFt;
            return;
        }
        double delta = altFt - lastAltitudeFt;
        if (Math.abs(delta) > maxStepFt) return;
        if (delta >= 5.0) {
            elevationGainFt += delta;
            lastAltitudeFt = altFt;
        } else if (delta <= -5.0) {
            lastAltitudeFt = altFt;
        }
    }

    private static double haversineMiles(double lat1, double lng1, double lat2, double lng2) {
        double r = 3958.8;
        double dLat = Math.toRadians(lat2 - lat1);
        double dLng = Math.toRadians(lng2 - lng1);
        double a = Math.pow(Math.sin(dLat / 2.0), 2)
                + Math.cos(Math.toRadians(lat1)) * Math.cos(Math.toRadians(lat2)) * Math.pow(Math.sin(dLng / 2.0), 2);
        return 2.0 * r * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0.0, 1.0 - a)));
    }

    private long getElapsedMsLocked() {
        if (!paused && lastResumeMs > 0L) {
            return baseElapsedMs + Math.max(0L, System.currentTimeMillis() - lastResumeMs);
        }
        return baseElapsedMs;
    }

    private static String formatClock(long ms) {
        long totalSec = Math.max(0L, ms / 1000L);
        long hrs = totalSec / 3600L;
        long mins = (totalSec % 3600L) / 60L;
        long secs = totalSec % 60L;
        if (hrs > 0L) {
            return String.format(Locale.US, "%d:%02d:%02d", hrs, mins, secs);
        }
        return String.format(Locale.US, "%02d:%02d", mins, secs);
    }

    private static int computeAggroScore(double dist, double maxSpd, double avgSpd, double air, int jumps, double elev, int hits) {
        if (maxSpd == 0.0 && avgSpd == 0.0 && air == 0.0 && jumps == 0 && elev == 0.0 && hits == 0) {
            return 0;
        }
        double speedPts = Math.min(25.0, maxSpd * 0.95) + Math.min(10.0, avgSpd * 0.6);
        double airPts = Math.min(25.0, air * 4.5) + Math.min(10.0, jumps * 2.5);
        double elevPerMile = dist >= 0.05 ? elev / dist : elev * 2.0;
        double climbPts = Math.min(20.0, elev / 40.0 + Math.min(10.0, elevPerMile / 35.0));
        double hitPts = Math.min(10.0, hits * 2.5);
        return (int) Math.round(Math.max(1.0, Math.min(100.0, speedPts + airPts + climbPts + hitPts)));
    }

    private static String aggroLabelForScore(int score) {
        if (score <= 0) return "Ready";
        if (score < 25) return "Cruising";
        if (score < 50) return "Flowing";
        if (score < 75) return "Charging";
        if (score < 90) return "Rowdy";
        return "Full Send";
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "Live Ride Lock-Screen Stats",
                    NotificationManager.IMPORTANCE_DEFAULT
            );
            channel.setDescription("Shows miles, air time, speeds, and ride aggressiveness on your lock screen while riding.");
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            channel.setSound(null, null);
            channel.enableVibration(false);
            NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null) {
                nm.createNotificationChannel(channel);
            }
        }
    }

    private void updateNotification() {
        if (!running) return;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            nm.notify(NOTIF_ID, buildNotification());
        }
    }

    private Notification buildNotification() {
        double dist;
        long elapsedMs;
        double maxSpd;
        double elev;
        double air;
        int jumps;
        int hits;
        boolean isPaused;

        synchronized (LOCK) {
            dist = distanceMiles;
            elapsedMs = getElapsedMsLocked();
            maxSpd = maxSpeedMph;
            elev = elevationGainFt;
            air = airTimeSec;
            jumps = jumpCount;
            hits = hardHitCount;
            isPaused = paused;
        }

        double elapsedHours = elapsedMs / 3600000.0;
        double avgSpd = (elapsedHours > 0.0 && dist > 0.0) ? Math.min(80.0, dist / elapsedHours) : 0.0;
        int aggroScore = computeAggroScore(dist, maxSpd, avgSpd, air, jumps, elev, hits);
        String aggroLabel = aggroLabelForScore(aggroScore);
        String clock = formatClock(elapsedMs);
        String statePrefix = isPaused ? "Paused · " : "";

        String title = String.format(
                Locale.US,
                "%sOpen Berm · %.2f mi · %s (%d/100)",
                statePrefix,
                dist,
                aggroLabel,
                aggroScore
        );
        String compactText = String.format(
                Locale.US,
                "Air: %.1fs • Top: %.1f mph • Avg: %.1f mph • +%d ft",
                air,
                maxSpd,
                avgSpd,
                Math.round(elev)
        );
        String bigText = String.format(
                Locale.US,
                "Miles: %.2f mi  •  Time: %s\nAir Time: %.1fs (%d jumps)  •  Climb: +%d ft\nTop Speed: %.1f mph  •  Avg Speed: %.1f mph\nAggressiveness: %s (%d/100)",
                dist,
                clock,
                air,
                jumps,
                Math.round(elev),
                maxSpd,
                avgSpd,
                aggroLabel,
                aggroScore
        );

        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPending = PendingIntent.getActivity(this, 1, openIntent, piFlags);

        Intent jumpIntent = new Intent(this, RideTrackingService.class);
        jumpIntent.setAction(ACTION_LOG_JUMP);
        PendingIntent jumpPending = PendingIntent.getService(this, 2, jumpIntent, piFlags);

        Intent toggleIntent = new Intent(this, RideTrackingService.class);
        toggleIntent.setAction(ACTION_TOGGLE_PAUSE);
        PendingIntent togglePending = PendingIntent.getService(this, 3, toggleIntent, piFlags);

        String pkg = getPackageName();
        String aggroShort = String.format(Locale.US, "%s · %d", aggroLabel, aggroScore);
        String aggroFull = String.format(Locale.US, "%s · %d/100", aggroLabel, aggroScore);

        RemoteViews compactViews = new RemoteViews(pkg, R.layout.notification_ride_table_compact);
        compactViews.setTextViewText(R.id.notifCompactMiles, String.format(Locale.US, "%.2f mi", dist));
        compactViews.setTextViewText(R.id.notifCompactAir, String.format(Locale.US, "%.1fs", air));
        compactViews.setTextViewText(R.id.notifCompactAggro, aggroShort);

        RemoteViews expandedViews = new RemoteViews(pkg, R.layout.notification_ride_table_expanded);
        expandedViews.setTextViewText(
                R.id.notifHeaderStatus,
                (isPaused ? "PAUSED · " : "LIVE RIDE · ") + clock
        );
        expandedViews.setTextViewText(R.id.notifHeaderAggro, aggroFull);
        expandedViews.setTextViewText(R.id.notifMiles, String.format(Locale.US, "%.2f mi", dist));
        expandedViews.setTextViewText(R.id.notifAir, String.format(Locale.US, "%.1fs", air));
        expandedViews.setTextViewText(
                R.id.notifJumps,
                jumps == 1 ? "1 jump" : String.format(Locale.US, "%d jumps", jumps)
        );
        expandedViews.setTextViewText(R.id.notifElev, String.format(Locale.US, "+%d ft", Math.round(elev)));
        expandedViews.setTextViewText(R.id.notifTopSpeed, String.format(Locale.US, "%.1f mph", maxSpd));
        expandedViews.setTextViewText(R.id.notifAvgSpeed, String.format(Locale.US, "%.1f mph", avgSpd));
        expandedViews.setTextViewText(R.id.notifAggro, aggroShort);

        return new NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_open_berm)
                .setContentTitle(title)
                .setContentText(compactText)
                .setStyle(new NotificationCompat.DecoratedCustomViewStyle())
                .setCustomContentView(compactViews)
                .setCustomBigContentView(expandedViews)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setCategory(NotificationCompat.CATEGORY_WORKOUT)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setColor(0x0F766E)
                .setContentIntent(openPending)
                .addAction(0, "+ Log Jump", jumpPending)
                .addAction(0, isPaused ? "Resume" : "Pause", togglePending)
                .build();
    }

    @Override
    public void onDestroy() {
        running = false;
        tickerActive = false;
        tickerHandler.removeCallbacks(tickerRunnable);
        stopLocationUpdates();
        stopAccelerometerUpdates();
        releaseWakeLock();
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
