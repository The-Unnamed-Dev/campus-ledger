package com.campusledger

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.ViewManager

class LedgerReminderModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context) {
    companion object {
        const val CHANNEL_ID = "daily_ledger_reminder"
        private const val TEST_NOTIFICATION_ID = 601
    }

    override fun getName() = "LedgerReminder"

    private val manager get() = context.getSystemService(NotificationManager::class.java)

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            manager.getNotificationChannel(CHANNEL_ID) == null) {
            val channel = NotificationChannel(CHANNEL_ID, "每日记账", NotificationManager.IMPORTANCE_LOW)
            channel.description = "每日记账提醒"
            channel.setShowBadge(false)
            manager.createNotificationChannel(channel)
        }
    }

    private fun status(): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return "permission_required"
        }
        if (!manager.areNotificationsEnabled()) return "app_blocked"
        ensureChannel()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            manager.getNotificationChannel(CHANNEL_ID)?.importance == NotificationManager.IMPORTANCE_NONE) {
            return "channel_blocked"
        }
        return "ready"
    }

    @ReactMethod
    fun getStatus(promise: Promise) {
        try {
            promise.resolve(status())
        } catch (_: Exception) {
            promise.reject("NOTIFICATION_UNAVAILABLE", "无法读取系统通知状态")
        }
    }

    @ReactMethod
    fun openSettings(promise: Promise) {
        try {
            val intent = when {
                status() == "channel_blocked" -> Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                    .putExtra(Settings.EXTRA_CHANNEL_ID, CHANNEL_ID)
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.O -> Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                else -> Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
                    .setData(android.net.Uri.fromParts("package", context.packageName, null))
            }
            context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            promise.resolve(null)
        } catch (_: Exception) {
            promise.reject("NOTIFICATION_SETTINGS_UNAVAILABLE", "无法打开系统通知设置")
        }
    }

    @Suppress("DEPRECATION")
    @ReactMethod
    fun sendTest(promise: Promise) {
        try {
            if (status() != "ready") {
                promise.reject("NOTIFICATION_BLOCKED", "系统通知未开启")
                return
            }
            val openApp = Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Notification.Builder(context, CHANNEL_ID)
            } else {
                Notification.Builder(context).setPriority(Notification.PRIORITY_LOW)
            }
            val notification = builder
                .setSmallIcon(R.drawable.ic_ledger_reminder)
                .setContentTitle("每日记账 · 测试通知")
                .setContentText("今天的收支，记一笔吧。")
                .setContentIntent(PendingIntent.getActivity(context, TEST_NOTIFICATION_ID, openApp,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
                .setAutoCancel(true)
                .build()
            manager.notify(TEST_NOTIFICATION_ID, notification)
            promise.resolve(null)
        } catch (_: Exception) {
            promise.reject("NOTIFICATION_UNAVAILABLE", "发送测试通知失败")
        }
    }
}

class LedgerReminderPackage : ReactPackage {
    override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
        listOf(LedgerReminderModule(context))

    override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> =
        emptyList()
}
