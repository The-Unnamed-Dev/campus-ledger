package com.campusledger

import java.io.File
import java.io.IOException

/** 检查物理文件而非 Fresco 的内存索引；不遍历应用 cache 根目录以外的位置。 */
object CacheDirectoryVerifier {
  fun requireEmpty(root: File, cacheParent: File) {
    val parent = cacheParent.canonicalFile
    val canonicalRoot = root.canonicalFile
    if (canonicalRoot.parentFile != parent) throw IOException("Unowned image cache")
    val roots = parent.listFiles() ?: throw IOException("Cannot inspect cache parent")
    if (roots.none { it.name == root.name }) return
    val visited = mutableSetOf<String>()
    fun inspect(directory: File) {
      if (!directory.isDirectory || !visited.add(directory.canonicalPath)) {
        throw IOException("Invalid cache directory")
      }
      val entries = directory.listFiles() ?: throw IOException("Cannot inspect image cache")
      for (entry in entries) {
        if (!entry.isDirectory || !entry.canonicalPath.startsWith(canonicalRoot.path + File.separator)) {
          throw IOException("Image cache files remain")
        }
        inspect(entry)
      }
    }
    inspect(canonicalRoot)
  }
}
