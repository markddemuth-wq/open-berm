package com.openberm.app;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NativeRideTrackerPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
