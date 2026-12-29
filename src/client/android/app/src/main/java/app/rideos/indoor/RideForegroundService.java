package app.rideos.indoor;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import androidx.core.app.NotificationCompat;

/**
 * Connected-device foreground service for indoor rides.
 * - Keeps an ongoing music-player-style notification pinned at the top with live stats, Pause/Resume and Stop.
 * - Posts high-priority heads-up alert popups when paused or started while in background.
 * - Broadcasts action taps back to RideModePlugin.
 */
public class RideForegroundService extends Service {
    public static final String CHANNEL_ONGOING = "rideos_active_ride";
    public static final String CHANNEL_ALERTS = "rideos_ride_alerts";
    public static final int NOTIFICATION_ID = 1001;
    public static final int ALERT_NOTIFICATION_ID = 1002;

    public static final String ACTION_START = "app.rideos.indoor.ACTION_START";
    public static final String ACTION_UPDATE = "app.rideos.indoor.ACTION_UPDATE";
    public static final String ACTION_TOGGLE_PAUSE = "app.rideos.indoor.ACTION_TOGGLE_PAUSE";
    public static final String ACTION_STOP = "app.rideos.indoor.ACTION_STOP";
    public static final String ACTION_ALERT = "app.rideos.indoor.ACTION_ALERT";
    public static final String BROADCAST_COMMAND = "app.rideos.indoor.RIDE_COMMAND";

    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_BODY = "body";
    public static final String EXTRA_PAUSED = "paused";
    public static final String EXTRA_COMMAND = "command";

    private String lastTitle = "RideOS";
    private String lastBody = "Ride active";
    private boolean lastPaused = false;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        ensureChannels();
        String action = intent != null ? intent.getAction() : ACTION_START;

        if (ACTION_ALERT.equals(action)) {
            String title = intent.getStringExtra(EXTRA_TITLE);
            String body = intent.getStringExtra(EXTRA_BODY);
            showHeadsUpAlert(title != null ? title : "RideOS", body != null ? body : "");
            return START_STICKY;
        }

        if (ACTION_TOGGLE_PAUSE.equals(action)) {
            broadcastCommand("toggle_pause");
            return START_STICKY;
        }

        if (ACTION_STOP.equals(action)) {
            broadcastCommand("stop");
            stopForeground(STOP_FOREGROUND_REMOVE);
            stopSelf();
            return START_NOT_STICKY;
        }

        if (intent != null) {
            if (intent.hasExtra(EXTRA_TITLE)) lastTitle = intent.getStringExtra(EXTRA_TITLE);
            if (intent.hasExtra(EXTRA_BODY)) lastBody = intent.getStringExtra(EXTRA_BODY);
            if (intent.hasExtra(EXTRA_PAUSED)) lastPaused = intent.getBooleanExtra(EXTRA_PAUSED, false);
        }

        Notification notification = buildOngoingNotification();
        if (ACTION_UPDATE.equals(action)) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) manager.notify(NOTIFICATION_ID, notification);
        } else {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        }
        return START_STICKY;
    }

    private Notification buildOngoingNotification() {
        Intent openIntent = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPending = PendingIntent.getActivity(
            this, 0, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent pauseIntent = new Intent(this, RideForegroundService.class).setAction(ACTION_TOGGLE_PAUSE);
        int pauseRequestCode = lastPaused ? 11 : 12;
        PendingIntent pausePending = PendingIntent.getService(
            this, pauseRequestCode, pauseIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Intent stopIntent = new Intent(this, RideForegroundService.class).setAction(ACTION_STOP);
        PendingIntent stopPending = PendingIntent.getService(
            this, 2, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        return new NotificationCompat.Builder(this, CHANNEL_ONGOING)
            .setContentTitle(lastTitle != null ? lastTitle : "RideOS")
            .setContentText(lastBody != null ? lastBody : "Ride active")
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(openPending)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_WORKOUT)
            .addAction(0, lastPaused ? "Resume" : "Pause", pausePending)
            .addAction(0, "Stop", stopPending)
            .build();
    }

    private void updateOngoingNotification() {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.notify(NOTIFICATION_ID, buildOngoingNotification());
    }

    private void showHeadsUpAlert(String title, String body) {
        Intent openIntent = new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPending = PendingIntent.getActivity(
            this, 3, openIntent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification alert = new NotificationCompat.Builder(this, CHANNEL_ALERTS)
            .setContentTitle(title)
            .setContentText(body)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentIntent(openPending)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setDefaults(NotificationCompat.DEFAULT_VIBRATE | NotificationCompat.DEFAULT_LIGHTS)
            .build();

        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager != null) manager.notify(ALERT_NOTIFICATION_ID, alert);
    }

    private void broadcastCommand(String command) {
        Intent cmd = new Intent(BROADCAST_COMMAND)
            .setPackage(getPackageName())
            .putExtra(EXTRA_COMMAND, command);
        sendBroadcast(cmd);
    }

    private void ensureChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager == null) return;

            NotificationChannel ongoing = new NotificationChannel(
                CHANNEL_ONGOING, "Active Ride", NotificationManager.IMPORTANCE_LOW);
            ongoing.setDescription("Ongoing ride controls and live stats");
            ongoing.setShowBadge(false);
            manager.createNotificationChannel(ongoing);

            NotificationChannel alerts = new NotificationChannel(
                CHANNEL_ALERTS, "Ride Alerts", NotificationManager.IMPORTANCE_HIGH);
            alerts.setDescription("Alerts when a ride pauses or starts in background");
            alerts.enableVibration(true);
            manager.createNotificationChannel(alerts);
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
