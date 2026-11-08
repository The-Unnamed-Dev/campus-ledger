package com.campusledger

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.*
import com.facebook.react.uimanager.ViewManager
import com.facebook.drawee.backends.pipeline.Fresco
import com.facebook.cache.common.SimpleCacheKey
import com.facebook.binaryresource.FileBinaryResource
import com.facebook.react.modules.fresco.FrescoModule
import java.io.File

class PrivateImagesModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "PrivateImages"

  private fun clearPickerFiles() {
    val root = context.cacheDir.canonicalFile
    val files = root.listFiles() ?: throw IllegalStateException("Cannot inspect image cache")
    for (file in files) {
      // 只处理锁定版本 image-picker 在应用 cache 根目录生成的文件，绝不处理 content URI 或相册路径。
      if (file.name.startsWith("rn_image_picker_lib_temp_") && file.canonicalFile.parentFile == root) {
        if (!file.isFile || !file.delete()) throw IllegalStateException("Cannot clear picker file")
      }
    }
  }

  private fun imageCacheRoots(): List<File> {
    // MainApplication 未覆盖 Fresco 配置；使用 RN 自己的同一默认构造器确定两个缓存的归属路径。
    val config = FrescoModule.getDefaultConfigBuilder(context).build()
    return listOfNotNull(config.mainDiskCacheConfig, config.smallImageDiskCacheConfig)
      .map { File(it.baseDirectoryPathSupplier.get(), it.baseDirectoryName).canonicalFile }
      .distinct()
  }

  private fun clearImages(clearDisk: (() -> Unit)? = null) {
    val factory = Fresco.getImagePipelineFactory()
    Fresco.getImagePipeline().clearMemoryCaches()
    if (clearDisk != null) clearDisk() else {
      factory.mainFileCache.clearAll()
      factory.smallImageFileCache.clearAll()
    }
    // clearAll 会吞掉删除失败。只有两个实际目录中都没有文件，才向 JS 确认完成。
    imageCacheRoots().forEach { CacheDirectoryVerifier.requireEmpty(it, context.cacheDir) }
  }

  @ReactMethod fun clearPicker(promise: Promise) {
    try { clearPickerFiles(); promise.resolve(null) }
    catch (_: Exception) { promise.reject("IMAGE_CLEANUP", "无法清理图片临时文件，请重试") }
  }

  @ReactMethod fun clearPrivate(promise: Promise) {
    context.runOnUiQueueThread {
      try { clearPickerFiles(); clearImages(); promise.resolve(null) }
      catch (_: Exception) { promise.reject("IMAGE_CLEANUP", "无法清理私有图片缓存，请重试退出") }
    }
  }

  @ReactMethod fun verifyCleanup(promise: Promise) {
    if (!BuildConfig.DEBUG) { promise.reject("DEBUG_ONLY", "Unavailable"); return }
    context.runOnUiQueueThread {
      val owned = File(context.cacheDir, "rn_image_picker_lib_temp_cleanup_probe.jpg")
      val other = File(context.cacheDir, "unowned_cleanup_probe.jpg")
      try {
        owned.writeText("fixture")
        other.writeText("preserve")
        val cache = Fresco.getImagePipelineFactory().mainFileCache
        val key = SimpleCacheKey("private-avatar-cleanup-probe")
        val resource = cache.insert(key) { it.write(byteArrayOf(1, 2, 3)) } as FileBinaryResource
        val physicalFile = resource.file
        check(cache.hasKeySync(key))
        check(imageCacheRoots().any { physicalFile.canonicalPath.startsWith(it.path + File.separator) })
        // 模拟底层 File.delete() 返回 false 且 clearAll 正常返回；验证真实遗留文件被拒绝。
        var attempted = false
        val undeletable = object : File(physicalFile.path) {
          override fun delete(): Boolean { attempted = true; return false }
        }
        var rejected = false
        try { clearImages { undeletable.delete(); Unit } }
        catch (_: java.io.IOException) { rejected = true }
        check(attempted && rejected && physicalFile.exists())
        android.util.Log.i("PrivateImagesTest", "NATIVE_IMAGE_DELETE_FAILURE_PASS")
        clearPickerFiles()
        clearImages()
        check(!owned.exists() && other.readText() == "preserve" && !cache.hasKeySync(key) && !physicalFile.exists())
        promise.resolve(true)
      } catch (_: Exception) { promise.reject("PROBE_FAILED", "图片缓存清理验证失败") }
      finally { owned.delete(); other.delete() }
    }
  }
}

class PrivateImagesPackage : ReactPackage {
  override fun createNativeModules(context: ReactApplicationContext): List<NativeModule> = listOf(PrivateImagesModule(context))
  override fun createViewManagers(context: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
