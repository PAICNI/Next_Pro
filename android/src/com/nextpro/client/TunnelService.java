package com.nextpro.client;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Intent;
import android.net.VpnService;
import android.os.ParcelFileDescriptor;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

public final class TunnelService extends VpnService {
    private static volatile CountDownLatch ready;
    private static volatile ParcelFileDescriptor descriptor;
    private static volatile String failure;

    static void prepare() {
        ready = new CountDownLatch(1);
        failure = null;
    }

    static int awaitDescriptor() throws Exception {
        if (!ready.await(12, TimeUnit.SECONDS) || descriptor == null) {
            throw new IllegalStateException(failure == null ? "无法建立 Android 虚拟网卡" : failure);
        }
        return descriptor.getFd();
    }

    static boolean isActive() { return descriptor != null; }

    @Override public void onRevoke() {
        close();
        super.onRevoke();
    }

    static void close() {
        ParcelFileDescriptor current = descriptor;
        descriptor = null;
        if (current != null) try { current.close(); } catch (Exception ignored) {}
    }

    @Override public int onStartCommand(Intent intent, int flags, int id) {
        if (ready == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            NotificationManager notifications = getSystemService(NotificationManager.class);
            notifications.createNotificationChannel(new NotificationChannel("next-pro-tun", "Next Pro 虚拟网卡", NotificationManager.IMPORTANCE_LOW));
            Notification notification = new Notification.Builder(this, "next-pro-tun")
                .setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle("Next Pro")
                .setContentText("虚拟网卡已启用").build();
            startForeground(12, notification);
            close();
            descriptor = new Builder().setSession("Next Pro").setMtu(1500)
                .addAddress("198.18.0.1", 30).addRoute("0.0.0.0", 0)
                .addDnsServer("198.18.0.2").addDisallowedApplication(getPackageName()).establish();
        } catch (Exception error) {
            failure = error.getMessage();
        } finally {
            if (ready != null) ready.countDown();
        }
        if (descriptor == null) stopSelf();
        return START_NOT_STICKY;
    }

    @Override public void onTaskRemoved(Intent rootIntent) {
        android.os.Process.sendSignal(android.os.Process.myPid(), 15);
        super.onTaskRemoved(rootIntent);
    }

    @Override public void onDestroy() {
        close();
        super.onDestroy();
    }
}
