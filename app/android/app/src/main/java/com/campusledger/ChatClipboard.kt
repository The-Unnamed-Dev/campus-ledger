package com.campusledger

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.os.PersistableBundle
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.ViewManager

class ChatClipboardModule(private val context: ReactApplicationContext) :
  ReactContextBaseJavaModule(context) {
  override fun getName() = "ChatClipboard"

  @ReactMethod
  fun copyText(text: String, promise: Promise) {
    context.runOnUiQueueThread {
      try {
        val clipboard = context.getSystemService(ClipboardManager::class.java)
        if (clipboard == null || text.isBlank()) {
          promise.reject("CHAT_COPY", "无法复制文字")
        } else {
          val clip = ClipData.newPlainText("小禾对话", text)
          clip.description.extras = PersistableBundle().apply {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
          }
          clipboard.setPrimaryClip(clip)
          promise.resolve(null)
        }
      } catch (_: Exception) {
        promise.reject("CHAT_COPY", "无法复制文字")
      }
    }
  }
}

class ChatClipboardPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> =
    listOf(ChatClipboardModule(context))

  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> =
    emptyList()
}
