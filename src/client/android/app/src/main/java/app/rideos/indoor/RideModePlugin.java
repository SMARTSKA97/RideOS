package app.rideos.indoor;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Build;
import android.view.WindowManager;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;

/**
 * Native bridge for ride mode:
 * - FLAG_KEEP_SCREEN_ON so the display never turns off while riding.
 * - Starts/updates/stops RideForegroundService (ongoing music-style notification + Pause/Resume/Stop).
 * - Sends high-priority heads-up alert popups when paused or started in background.
 * - Forwards notification button taps ("toggle_pause", "stop") to JS listeners.
 */
@CapacitorPlugin(
    name = "RideMode",
    permissions = {
        @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
    }
)
public class RideModePlugin extends Plugin {
    private BroadcastReceiver commandReceiver;

    @Override
    public void load() {
        super.load();
        commandReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                if (intent == null) return;
                String cmd = intent.getStringExtra(RideForegroundService.EXTRA_COMMAND);
                if (cmd == null) return;
                JSObject payload = new JSObject();
                payload.put("command", cmd);
                notifyListeners("rideCommand", payload);
            }
        };
        IntentFilter filter = new IntentFilter(RideForegroundService.BROADCAST_COMMAND);
        ContextCompat.registerReceiver(getContext(), commandReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
    }

    @Override
    protected void handleOnDestroy() {
        if (commandReceiver != null) {
            try { getContext().unregisterReceiver(commandReceiver); } catch (Exception ignored) {}
            commandReceiver = null;
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void setKeepScreenOn(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", true);
        if (getActivity() == null) {
            call.resolve();
            return;
        }
        getActivity().runOnUiThread(() -> {
            if (enabled) {
                getActivity().getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            } else {
                getActivity().getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void startService(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestPermissionForAlias("notifications", call, "startServiceInternal");
            return;
        }
        startServiceInternal(call);
    }

    @PluginMethod
    public void startServiceInternal(PluginCall call) {
        String title = call.getString("title", "RideOS");
        String body = call.getString("body", "Ride active");
        boolean paused = call.getBoolean("paused", false);

        Intent intent = new Intent(getContext(), RideForegroundService.class)
            .setAction(RideForegroundService.ACTION_START)
            .putExtra(RideForegroundService.EXTRA_TITLE, title)
            .putExtra(RideForegroundService.EXTRA_BODY, body)
            .putExtra(RideForegroundService.EXTRA_PAUSED, paused);
        ContextCompat.startForegroundService(getContext(), intent);
        call.resolve();
    }

    @PluginMethod
    public void updateNotification(PluginCall call) {
        String title = call.getString("title", "RideOS");
        String body = call.getString("body", "Ride active");
        boolean paused = call.getBoolean("paused", false);

        Intent intent = new Intent(getContext(), RideForegroundService.class)
            .setAction(RideForegroundService.ACTION_UPDATE)
            .putExtra(RideForegroundService.EXTRA_TITLE, title)
            .putExtra(RideForegroundService.EXTRA_BODY, body)
            .putExtra(RideForegroundService.EXTRA_PAUSED, paused);
        getContext().startService(intent);
        call.resolve();
    }

    @PluginMethod
    public void showAlert(PluginCall call) {
        String title = call.getString("title", "RideOS");
        String body = call.getString("body", "");

        Intent intent = new Intent(getContext(), RideForegroundService.class)
            .setAction(RideForegroundService.ACTION_ALERT)
            .putExtra(RideForegroundService.EXTRA_TITLE, title)
            .putExtra(RideForegroundService.EXTRA_BODY, body);
        getContext().startService(intent);
        call.resolve();
    }

    @PluginMethod
    public void stopService(PluginCall call) {
        Intent intent = new Intent(getContext(), RideForegroundService.class)
            .setAction(RideForegroundService.ACTION_STOP);
        getContext().stopService(intent);
        call.resolve();
    }
}
