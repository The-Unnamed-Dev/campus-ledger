package com.campusledger

import android.os.Build
import android.view.View
import android.view.WindowInsets
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.PixelUtil
import com.facebook.react.uimanager.SimpleViewManager
import com.facebook.react.uimanager.ThemedReactContext
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.ViewManager
import com.facebook.react.uimanager.events.Event

private const val IME_INSETS_CHANGE = "topImeInsetsChange"

// Observe the activity window without changing how its insets reach other React views.
private class ImeInsetsView(private val reactContext: ThemedReactContext) : View(reactContext) {
  private var lastVisible: Boolean? = null
  private var lastBottom = 0

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    lastVisible = null
    requestApplyInsets()
    post { reportInsets(rootWindowInsets) }
  }

  override fun onWindowFocusChanged(hasWindowFocus: Boolean) {
    super.onWindowFocusChanged(hasWindowFocus)
    if (hasWindowFocus) requestApplyInsets()
  }

  override fun onApplyWindowInsets(insets: WindowInsets): WindowInsets {
    reportInsets(insets)
    return super.onApplyWindowInsets(insets)
  }

  private fun reportInsets(insets: WindowInsets?) {
    if (!isAttachedToWindow || insets == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
    val ime = WindowInsets.Type.ime()
    val visible = insets.isVisible(ime)
    val bottom = if (visible) insets.getInsets(ime).bottom else 0
    if (visible == lastVisible && bottom == lastBottom) return
    val dispatcher = UIManagerHelper.getEventDispatcherForReactTag(reactContext, id) ?: return
    lastVisible = visible
    lastBottom = bottom
    dispatcher.dispatchEvent(ImeInsetsEvent(UIManagerHelper.getSurfaceId(this), id, visible, bottom))
  }
}

private class ImeInsetsEvent(surfaceId: Int, viewId: Int, private val visible: Boolean, private val bottom: Int) :
  Event<ImeInsetsEvent>(surfaceId, viewId) {
  override fun getEventName() = IME_INSETS_CHANGE

  override fun getEventData() = Arguments.createMap().apply {
    putBoolean("visible", visible)
    putDouble("bottom", PixelUtil.toDIPFromPixel(bottom.toFloat()).toDouble())
  }
}

private class ImeInsetsManager : SimpleViewManager<ImeInsetsView>() {
  override fun getName() = "CampusImeInsets"
  override fun createViewInstance(reactContext: ThemedReactContext) = ImeInsetsView(reactContext)
  override fun getExportedCustomDirectEventTypeConstants() =
    mutableMapOf(IME_INSETS_CHANGE to mutableMapOf("registrationName" to "onImeInsetsChange"))
}

class ImeInsetsPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = emptyList()
  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = listOf(ImeInsetsManager())
}
