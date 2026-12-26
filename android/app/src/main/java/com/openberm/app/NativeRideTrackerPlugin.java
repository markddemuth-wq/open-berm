package com.openberm.app;

import android.Manifest;
import android.content.Intent;
import android.os.Build;

import androidx.core.content.ContextCompat;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.util.List;

@CapacitorPlugin(
        name = "NativeRideTracker",
        permissions = {
                @Permission(
                        alias = "location",
                        strings = {
                                Manifest.permission.ACCESS_FINE_LOCATION,
                                Manifest.permission.ACCESS_COARSE_LOCATION
                        }
                ),
                @Permission(
                        alias = "notifications",
                        strings = {
                                "android.permission.POST_NOTIFICATIONS"
                        }
                )
        }
)
public class NativeRideTrackerPlugin extends Plugin {

    @Override
    public void load() {
        RideTrackingService.setCallbacks(new RideTrackingService.Callbacks() {
            @Override
            public void onLocationUpdate(RideTrackingService.TrackedPoint point) {
                notifyListeners("locationUpdate", pointToJS(point));
            }

            @Override
            public void onJumpLogged(double seconds) {
                JSObject payload = new JSObject();
                payload.put("seconds", seconds);
                notifyListeners("jumpLogged", payload);
            }

            @Override
            public void onPauseToggled(boolean isPaused) {
                JSObject payload = new JSObject();
                payload.put("paused", isPaused);
                notifyListeners("pauseToggled", payload);
            }
        });
    }

    @Override
    protected void handleOnDestroy() {
        RideTrackingService.setCallbacks(null);
        super.handleOnDestroy();
    }

    @PluginMethod
    public void startTracking(PluginCall call) {
        boolean hasLoc = getPermissionState("location") == PermissionState.GRANTED;
        boolean needNotif = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && getPermissionState("notifications") != PermissionState.GRANTED;

        if (!hasLoc) {
            if (needNotif) {
                requestPermissionForAliases(new String[]{"location", "notifications"}, call, "startPermsCallback");
            } else {
                requestPermissionForAlias("location", call, "startPermsCallback");
            }
            return;
        }
        if (needNotif) {
            requestPermissionForAlias("notifications", call, "startPermsCallback");
            return;
        }
        launchForegroundService(call);
    }

    @PermissionCallback
    private void startPermsCallback(PluginCall call) {
        if (getPermissionState("location") != PermissionState.GRANTED) {
            call.reject("Location permission is required to track your ride.");
            return;
        }
        launchForegroundService(call);
    }

    private void launchForegroundService(PluginCall call) {
        Intent intent = new Intent(getContext(), RideTrackingService.class);
        intent.setAction(RideTrackingService.ACTION_START);
        intent.putExtra("rideType", call.getString("rideType", "mtb"));
        intent.putExtra("distanceMiles", call.getDouble("distanceMiles", 0.0));
        intent.putExtra("elapsedMs", (long) Math.round(call.getDouble("elapsedMs", 0.0)));
        intent.putExtra("maxSpeedMph", call.getDouble("maxSpeedMph", 0.0));
        intent.putExtra("elevationGainFt", call.getDouble("elevationGainFt", 0.0));
        intent.putExtra("airTimeSec", call.getDouble("airTimeSec", 0.0));
        intent.putExtra("jumpCount", call.getInt("jumpCount", 0));
        intent.putExtra("hardHitCount", call.getInt("hardHitCount", 0));

        ContextCompat.startForegroundService(getContext(), intent);
        JSObject res = new JSObject();
        res.put("started", true);
        call.resolve(res);
    }

    @PluginMethod
    public void pauseTracking(PluginCall call) {
        Intent intent = new Intent(getContext(), RideTrackingService.class);
        intent.setAction(RideTrackingService.ACTION_PAUSE);
        getContext().startService(intent);
        call.resolve();
    }

    @PluginMethod
    public void resumeTracking(PluginCall call) {
        Intent intent = new Intent(getContext(), RideTrackingService.class);
        intent.setAction(RideTrackingService.ACTION_RESUME);
        ContextCompat.startForegroundService(getContext(), intent);
        call.resolve();
    }

    @PluginMethod
    public void stopTracking(PluginCall call) {
        JSObject res = buildDrainResult();
        Intent intent = new Intent(getContext(), RideTrackingService.class);
        intent.setAction(RideTrackingService.ACTION_STOP);
        getContext().startService(intent);
        call.resolve(res);
    }

    @PluginMethod
    public void drainBufferedPoints(PluginCall call) {
        call.resolve(buildDrainResult());
    }

    @PluginMethod
    public void syncStats(PluginCall call) {
        if (!RideTrackingService.isServiceRunning()) {
            call.resolve();
            return;
        }
        Intent intent = new Intent(getContext(), RideTrackingService.class);
        intent.setAction(RideTrackingService.ACTION_SYNC_STATS);
        String rideType = call.getString("rideType");
        if (rideType != null) intent.putExtra("rideType", rideType);
        Double distanceMiles = call.getDouble("distanceMiles");
        if (distanceMiles != null) intent.putExtra("distanceMiles", distanceMiles.doubleValue());
        Double elapsedMs = call.getDouble("elapsedMs");
        if (elapsedMs != null) intent.putExtra("elapsedMs", (long) Math.round(elapsedMs));
        Double currentSpeedMph = call.getDouble("currentSpeedMph");
        if (currentSpeedMph != null) intent.putExtra("currentSpeedMph", currentSpeedMph.doubleValue());
        Double maxSpeedMph = call.getDouble("maxSpeedMph");
        if (maxSpeedMph != null) intent.putExtra("maxSpeedMph", maxSpeedMph.doubleValue());
        Double elevationGainFt = call.getDouble("elevationGainFt");
        if (elevationGainFt != null) intent.putExtra("elevationGainFt", elevationGainFt.doubleValue());
        Double airTimeSec = call.getDouble("airTimeSec");
        if (airTimeSec != null) intent.putExtra("airTimeSec", airTimeSec.doubleValue());
        Integer jumpCount = call.getInt("jumpCount");
        if (jumpCount != null) intent.putExtra("jumpCount", jumpCount.intValue());
        Integer hardHitCount = call.getInt("hardHitCount");
        if (hardHitCount != null) intent.putExtra("hardHitCount", hardHitCount.intValue());
        getContext().startService(intent);
        call.resolve();
    }

    private JSObject buildDrainResult() {
        List<RideTrackingService.TrackedPoint> pts = RideTrackingService.drainBufferedPoints();
        List<Double> jumpSecs = RideTrackingService.drainPendingJumpSeconds();

        JSArray arr = new JSArray();
        for (RideTrackingService.TrackedPoint pt : pts) {
            arr.put(pointToJS(pt));
        }

        JSArray jumpSecsArr = new JSArray();
        for (Double sec : jumpSecs) {
            jumpSecsArr.put(sec);
        }

        JSObject res = new JSObject();
        res.put("points", arr);
        res.put("pendingJumps", jumpSecs.size());
        res.put("pendingJumpSeconds", jumpSecsArr);
        res.put("running", RideTrackingService.isServiceRunning());
        res.put("paused", RideTrackingService.isServicePaused());
        return res;
    }

    private static JSObject pointToJS(RideTrackingService.TrackedPoint pt) {
        JSObject obj = new JSObject();
        obj.put("lat", pt.lat);
        obj.put("lng", pt.lng);
        obj.put("altitude", pt.altitudeMeters);
        obj.put("altitudeAccuracy", pt.altitudeAccuracyMeters);
        obj.put("accuracy", pt.accuracyMeters);
        obj.put("speed", pt.speedMps);
        obj.put("timestamp", pt.timestampMs);
        return obj;
    }
}
