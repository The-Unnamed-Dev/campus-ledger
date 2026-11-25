package com.campusledger

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.provider.Settings
import android.util.Log
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.uimanager.ViewManager
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class LedgerReminderModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context) {
    companion object {
        const val CHANNEL_ID = "daily_ledger_reminder"
        private const val TAG = "LedgerReminder"
        private const val TEST_NOTIFICATION_ID = 601
        private const val DAILY_CARD_ID = 602
        private const val PREFS = "ledger_reminder"
        private const val KEY_DAY = "daily_card_day"
        /** 由原生定时器发出，JS 侧据此执行一次 5 分钟判断。 */
        const val EVENT_TICK = "dailyLedgerReminderTick"
        private const val TICK_OFFSET_MS = 1000L
    }

    override fun getName() = "LedgerReminder"

    private val manager get() = context.getSystemService(NotificationManager::class.java)
    private val prefs get() = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val mainHandler = Handler(Looper.getMainLooper())
    private var tickerThread: HandlerThread? = null
    private var tickerHandler: Handler? = null
    private val http = OkHttpClient.Builder()
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .build()
    private val io = Executors.newSingleThreadExecutor()
    private var apiBaseUrl = ""
    private var sessionToken = ""

    /**
     * #102 入账状态查询。App 在后台时 RN 的网络回调不会投递给 JS，
     * 因此由原生侧用会话令牌请求，再把结果交回 JS 判断。
     */
    @ReactMethod
    fun readDailyLedgerStatus(promise: Promise) {
        val base = apiBaseUrl
        val token = sessionToken
        if (base.isEmpty() || token.isEmpty()) {
            promise.reject("UNAUTHENTICATED", "缺少会话令牌")
            return
        }
        io.execute {
            try {
                val request = Request.Builder()
                    .url("$base/reminders/daily-ledger-status")
                    .header("Authorization", "Bearer $token")
                    .header("Accept", "application/json")
                    .get()
                    .build()
                http.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) {
                        promise.reject("HTTP_ERROR", "入账状态暂不可用")
                        return@use
                    }
                    val body = response.body?.string().orEmpty()
                    val value = JSONObject(body).optJSONObject("data")?.opt("lastRecordedAt")
                    val result = Arguments.createMap()
                    when {
                        value == null || value == JSONObject.NULL -> result.putNull("lastRecordedAt")
                        else -> result.putString("lastRecordedAt", value.toString())
                    }
                    promise.resolve(result)
                }
            } catch (error: Exception) {
                Log.w(TAG, "daily status request failed: ${'$'}{error.javaClass.simpleName}: ${'$'}{error.message} ${'$'}base")
                promise.reject("NETWORK_ERROR", "入账状态请求失败")
            }
        }
    }

    /** 对齐本地时钟的区间边界；晚 1 秒触发，避免毫秒误差落回上一个区间。 */
    private fun nextTickDelay(now: Long, interval: Long): Long =
        (now / interval + 1) * interval - now + TICK_OFFSET_MS

    private fun stopTickerInternal() {
        tickerHandler?.removeCallbacksAndMessages(null)
        tickerHandler = null
        tickerThread?.quitSafely()
        tickerThread = null
    }

    /**
     * #102 的进程内定时器。RN 的 JS 定时器在 App 进入后台时会被暂停，
     * 因此由原生 HandlerThread 负责按区间唤醒，再通知 JS 判断是否发卡。
     * 进程被冻结或杀掉时定时器同样停止，符合「跳过暂停期间的批次」。
     */
    @ReactMethod
    fun startTicker(intervalMs: Double, baseUrl: String, token: String, promise: Promise) {
        try {
            apiBaseUrl = baseUrl.trim().trimEnd('/')
            sessionToken = token
            val interval = intervalMs.toLong()
            if (interval < 1_000L) {
                promise.reject("INVALID_INTERVAL", "提醒间隔不得小于 1 秒")
                return
            }
            stopTickerInternal()
            val thread = HandlerThread("ledger-reminder-ticker").also { it.start() }
            val handler = Handler(thread.looper)
            tickerThread = thread
            tickerHandler = handler
            val runnable = object : Runnable {
                override fun run() {
                    mainHandler.post { context.emitDeviceEvent(EVENT_TICK) }
                    handler.postDelayed(this, nextTickDelay(System.currentTimeMillis(), interval))
                }
            }
            handler.postDelayed(runnable, nextTickDelay(System.currentTimeMillis(), interval))
            promise.resolve(null)
        } catch (_: Exception) {
            promise.reject("NOTIFICATION_UNAVAILABLE", "无法启动每日记账定时器")
        }
    }

    @ReactMethod
    fun stopTicker(promise: Promise) {
        try {
            stopTickerInternal()
            promise.resolve(null)
        } catch (_: Exception) {
            promise.reject("NOTIFICATION_UNAVAILABLE", "无法停止每日记账定时器")
        }
    }

    override fun invalidate() {
        stopTickerInternal()
        io.shutdown()
        super.invalidate()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            manager.getNotificationChannel(CHANNEL_ID) == null) {
            val channel = NotificationChannel(CHANNEL_ID, "每日记账", NotificationManager.IMPORTANCE_LOW)
            channel.description = "每日记账提醒"
            channel.setShowBadge(false)
            manager.createNotificationChannel(channel)
        }
    }

    private fun openAppIntent(): PendingIntent = PendingIntent.getActivity(
        context, DAILY_CARD_ID,
        Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    private fun outcome(published: Boolean, reason: String): WritableMap =
        Arguments.createMap().apply {
            putBoolean("published", published)
            putString("reason", reason)
        }

    private fun buildDailyCard(title: String, text: String): Notification {
        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(context, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(context).setPriority(Notification.PRIORITY_LOW)
        }
        return builder
            .setSmallIcon(R.drawable.ic_ledger_reminder)
            .setContentTitle(title)
            .setContentText(text)
            .setCategory(Notification.CATEGORY_REMINDER)
            .setContentIntent(openAppIntent())
            .setAutoCancel(true)
            .build()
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

    /**
     * #102 每日记账卡片。先用 SharedPreferences 原子占用「同一设备当天一张」，
     * 跨进程重启保留；发布异常时释放名额，允许下个区间重试。
     */
    @ReactMethod
    fun publishDailyCard(day: String, title: String, text: String, promise: Promise) {
        try {
            if (!Regex("\\d{4}-\\d{2}-\\d{2}").matches(day)) {
                promise.reject("INVALID_DAY", "每日记账日期格式不正确")
                return
            }
            val state = status()
            if (state != "ready") {
                promise.resolve(outcome(false, state))
                return
            }
            val store = prefs
            if (store.getString(KEY_DAY, null) == day) {
                Log.i(TAG, "daily card already published for $day")
                promise.resolve(outcome(false, "duplicate"))
                return
            }
            if (!store.edit().putString(KEY_DAY, day).commit()) {
                promise.reject("NOTIFICATION_UNAVAILABLE", "无法保存每日记账防重状态")
                return
            }
            try {
                manager.notify(DAILY_CARD_ID, buildDailyCard(title, text))
                Log.i(TAG, "daily card published for $day")
                promise.resolve(outcome(true, "published"))
            } catch (_: Exception) {
                store.edit().remove(KEY_DAY).commit()
                promise.reject("NOTIFICATION_UNAVAILABLE", "发送每日记账通知失败")
            }
        } catch (_: Exception) {
            promise.reject("NOTIFICATION_UNAVAILABLE", "无法发布每日记账通知")
        }
    }

    @ReactMethod
    fun getDailyCardDay(promise: Promise) {
        try {
            promise.resolve(prefs.getString(KEY_DAY, null))
        } catch (_: Exception) {
            promise.reject("NOTIFICATION_UNAVAILABLE", "无法读取每日记账防重状态")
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
