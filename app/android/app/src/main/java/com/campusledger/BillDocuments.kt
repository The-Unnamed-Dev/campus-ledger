package com.campusledger

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.blob.BlobModule
import com.facebook.react.uimanager.ViewManager
import java.io.ByteArrayOutputStream
import java.io.IOException

class BillDocumentsModule(private val context: ReactApplicationContext) :
  ReactContextBaseJavaModule(context) {
  private companion object {
    const val PICK_BILL = 6901
    const val MAX_BYTES = 10 * 1024 * 1024
    const val XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  }

  // The picker promise is owned by the UI thread, including while the file is read.
  private var pending: Promise? = null
  private val listener = object : BaseActivityEventListener() {
    override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
      if (requestCode != PICK_BILL) return
      val promise = pending ?: return
      val uri = data?.data
      if (resultCode == Activity.RESULT_CANCELED) {
        pending = null
        promise.resolve(null)
      } else if (resultCode != Activity.RESULT_OK || uri == null || uri.scheme != "content") {
        pending = null
        promise.reject("BILL_UNREADABLE", "无法读取所选文件")
      } else {
        context.runOnNativeModulesQueueThread {
          try {
            read(uri, promise)
          } finally {
            context.runOnUiQueueThread { pending = null }
          }
        }
      }
    }
  }

  init {
    context.addActivityEventListener(listener)
  }

  override fun getName() = "BillDocuments"

  @ReactMethod
  fun pick(promise: Promise) {
    context.runOnUiQueueThread {
      val activity = context.currentActivity
      if (activity == null || pending != null) {
        promise.reject("BILL_PICKER_UNAVAILABLE", "暂时无法打开系统文件选择器")
        return@runOnUiQueueThread
      }
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
        addCategory(Intent.CATEGORY_OPENABLE)
        type = "*/*"
        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf(XLSX, "application/octet-stream"))
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      pending = promise
      try {
        activity.startActivityForResult(intent, PICK_BILL)
      } catch (_: RuntimeException) {
        pending = null
        promise.reject("BILL_PICKER_UNAVAILABLE", "暂时无法打开系统文件选择器")
      }
    }
  }

  private fun read(uri: Uri, promise: Promise) {
    try {
      val resolver = context.contentResolver
      val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
        ?.use { if (it.moveToFirst()) it.getString(0) else null }
      if (name.isNullOrBlank()) throw IOException("Missing display name")
      if (!name.endsWith(".xlsx", ignoreCase = true)) {
        promise.reject("BILL_FILE_TYPE", "请选择微信导出的 .xlsx 文件")
        return
      }
      val output = ByteArrayOutputStream()
      val input = resolver.openInputStream(uri) ?: throw IOException("Missing input stream")
      input.use {
        val buffer = ByteArray(8192)
        while (true) {
          val count = it.read(buffer)
          if (count < 0) break
          if (count > MAX_BYTES - output.size()) {
            promise.reject("BILL_FILE_SIZE", "文件不能超过 10 MiB")
            return
          }
          output.write(buffer, 0, count)
        }
      }
      if (output.size() == 0) throw IOException("Empty file")
      val blobs = context.getNativeModule(BlobModule::class.java) ?: throw IOException("Blob storage unavailable")
      val data = Arguments.createMap().apply {
        putInt("offset", 0)
        putInt("size", output.size())
        putString("type", XLSX)
      }
      data.putString("blobId", blobs.store(output.toByteArray()))
      promise.resolve(Arguments.createMap().apply {
        putString("name", name)
        putMap("data", data)
      })
    } catch (_: Exception) {
      promise.reject("BILL_UNREADABLE", "无法读取所选文件")
    }
  }
}

class BillDocumentsPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
    listOf(BillDocumentsModule(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
