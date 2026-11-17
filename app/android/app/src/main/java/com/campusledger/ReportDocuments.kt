package com.campusledger

import android.app.Activity
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.blob.BlobModule
import com.facebook.react.uimanager.ViewManager
import java.io.IOException

class ReportDocumentsModule(private val context: ReactApplicationContext) :
  ReactContextBaseJavaModule(context), LifecycleEventListener {
  private companion object {
    const val SAVE_REPORT = 6902
  }

  private data class PendingSave(val id: String, val promise: Promise)
  // 活动结果和系统选择器所有权均在 UI 线程更新。
  private var pending: PendingSave? = null
  private val listener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
      if (requestCode != SAVE_REPORT) return
      val save = pending ?: return
      val uri = data?.data
      context.runOnNativeModulesQueueThread {
        try {
          when {
            resultCode == Activity.RESULT_CANCELED -> save.promise.resolve(false)
            resultCode != Activity.RESULT_OK || uri?.scheme != "content" ->
              save.promise.reject("REPORT_SAVE", "所选保存位置不可用")
            else -> {
              copyToDestination(save.id, uri)
              save.promise.resolve(true)
            }
          }
        } catch (_: Exception) {
          save.promise.reject("REPORT_SAVE", "无法保存报表，请重试")
        } finally {
          ReportFiles.drop(context, save.id)
          context.runOnUiQueueThread { pending = null }
        }
      }
    }
  }

  override fun getName() = "ReportDocuments"

  override fun initialize() {
    super.initialize()
    context.addActivityEventListener(listener)
    context.addLifecycleEventListener(this)
    onHostResume()
  }

  override fun invalidate() {
    context.removeActivityEventListener(listener)
    context.removeLifecycleEventListener(this)
    runCatching { ReportFiles.abandonSources(context) }
    super.invalidate()
  }

  override fun onHostResume() {
    context.runOnNativeModulesQueueThread { runCatching { ReportFiles.reap(context) } }
  }
  override fun onHostPause() = Unit
  override fun onHostDestroy() = Unit

  @ReactMethod
  fun begin(binding: String, expires: Double, promise: Promise) {
    try {
      ReportFiles.reap(context)
      promise.resolve(ReportFiles.begin(context, binding, expires.toLong()))
    } catch (_: Exception) {
      promise.reject("REPORT_CLEANUP", "无法准备报表临时目录，请重试退出后登录")
    }
  }

  @ReactMethod
  fun stage(owner: String, name: String, blob: ReadableMap, promise: Promise) {
    try {
      check(blob.getInt("size") in 1..ReportFiles.MAX_BYTES)
      val bytes = context.getNativeModule(BlobModule::class.java)?.resolve(blob)
        ?: throw IOException("Missing report bytes")
      promise.resolve(ReportFiles.stage(context, owner, name, bytes).id)
    } catch (_: Exception) {
      promise.reject("INVALID_FILE", "报表文件无效或下载不完整")
    }
  }

  @ReactMethod
  fun drop(id: String, promise: Promise) {
    ReportFiles.drop(context, id)
    promise.resolve(null)
  }

  @ReactMethod
  fun clear(promise: Promise) {
    try {
      ReportFiles.clear(context)
      promise.resolve(null)
    } catch (_: Exception) {
      promise.reject("REPORT_CLEANUP", "无法清理报表临时文件，请重试退出")
    }
  }

  @ReactMethod
  fun sweep(promise: Promise) {
    // 进入页面前会再次准备并验证缓存；普通账号功能不依赖报表磁盘状态。
    runCatching { ReportFiles.reap(context) }
    promise.resolve(null)
  }

  @ReactMethod
  fun save(id: String, promise: Promise) {
    context.runOnUiQueueThread {
      try {
        check(pending == null)
        val activity = checkNotNull(context.currentActivity)
        val report = ReportFiles.source(context, id)
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
          addCategory(Intent.CATEGORY_OPENABLE)
          type = report.mime
          putExtra(Intent.EXTRA_TITLE, report.name)
        }
        pending = PendingSave(id, promise)
        try {
          activity.startActivityForResult(intent, SAVE_REPORT)
        } catch (error: Exception) {
          pending = null
          throw error
        }
      } catch (_: Exception) {
        ReportFiles.drop(context, id)
        promise.reject("REPORT_SAVE", "暂时无法打开系统保存窗口")
      }
    }
  }

  private fun copyToDestination(id: String, uri: Uri) {
    val resolver = context.contentResolver
    try {
      val report = ReportFiles.source(context, id)
      ReportFiles.openSource(context, id).use { input ->
        val stream = resolver.openOutputStream(uri, "wt") ?: throw IOException("Missing output stream")
        stream.use { output ->
          val buffer = ByteArray(8192)
          var bytes = 0L
          while (true) {
            val size = input.read(buffer)
            if (size < 0) break
            ReportFiles.source(context, id)
            output.write(buffer, 0, size)
            bytes += size
          }
          check(bytes == report.size)
        }
      }
      ReportFiles.source(context, id)
    } catch (error: Exception) {
      runCatching { DocumentsContract.deleteDocument(resolver, uri) }
      throw error
    }
  }

  @ReactMethod
  fun share(id: String, promise: Promise) {
    val copy = try {
      ReportFiles.share(context, id)
    } catch (_: Exception) {
      ReportFiles.drop(context, id)
      promise.reject("REPORT_SHARE", "无法准备分享文件，请重试")
      return
    }
    context.runOnUiQueueThread {
      val uri = ReportFiles.uri(context, copy.id)
      try {
        checkNotNull(ReportFiles.shared(context, uri))
        val activity = checkNotNull(context.currentActivity)
        val send = Intent(Intent.ACTION_SEND).apply {
          type = copy.mime
          putExtra(Intent.EXTRA_STREAM, uri)
          clipData = ClipData.newRawUri(copy.name, uri)
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        activity.startActivity(Intent.createChooser(send, null))
        promise.resolve(null)
      } catch (_: Exception) {
        ReportFiles.dropShare(context, copy.id)
        promise.reject("REPORT_SHARE", "暂时无法打开系统分享面板")
      }
    }
  }
}

class ReportDocumentsPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
    listOf(ReportDocumentsModule(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
