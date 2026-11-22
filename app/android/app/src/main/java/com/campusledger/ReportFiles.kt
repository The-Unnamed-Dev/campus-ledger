package com.campusledger

import android.content.Context
import android.content.Intent
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.util.AtomicFile
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.zip.CRC32
import java.util.zip.ZipFile

internal object ReportFiles {
  const val MAX_BYTES = 2 * 1024 * 1024
  private const val SOURCE_TTL = 30 * 60 * 1000L
  private const val SHARE_TTL = 24 * 60 * 60 * 1000L
  // 三种命名都要接受：
  //   旧  campus-ledger-report-2026.xlsx            （年度）
  //   旧  campus-ledger-report-2026-11.xlsx         （月度）
  //   新  campus-ledger-report-2026-11-01_2026-11-22.xlsx  （任意区间，服务端现在的唯一格式）
  // 漏掉新区间会让 stage() 抛 INVALID_FILE，前端只能显示「报表文件无效」。
  private val fileName = Regex(
    """campus-ledger-report-(?:[1-9]\d{3}(?:-(?:0[1-9]|1[0-2]))?""" +
      """|[1-9]\d{3}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])_[1-9]\d{3}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))\.(xlsx|pdf)""",
  )
  private val idPattern = Regex("[a-f0-9-]{36}")
  private val sources = mutableMapOf<String, Record>()
  private val revokedShares = mutableSetOf<String>()
  private val timer = Handler(Looper.getMainLooper())
  private var sweep: Runnable? = null
  private var blocked = false

  data class Record(
    val id: String,
    val owner: String,
    val name: String,
    val created: Long,
    val size: Long,
  ) {
    val mime: String get() = if (name.endsWith(".pdf")) "application/pdf"
      else "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  }

  private fun prefs(ctx: Context) = ctx.getSharedPreferences("report-session", Context.MODE_PRIVATE)
  private fun root(ctx: Context) = File(ctx.cacheDir, "reports")
  private fun data(ctx: Context, id: String, share: Boolean) =
    File(root(ctx), (if (share) "share-" else "source-") + id + ".bin")
  private fun metadata(ctx: Context, id: String) = AtomicFile(File(root(ctx), "share-$id.json"))
  fun uri(ctx: Context, id: String): Uri =
    Uri.Builder().scheme("content").authority("${ctx.packageName}.reports").appendPath(id).build()

  @Synchronized
  fun begin(ctx: Context, binding: String, expires: Long): String {
    check(!blocked && expires > System.currentTimeMillis())
    val prefs = prefs(ctx)
    if (prefs.getString("binding", null) == binding && prefs.getLong("expires", 0) == expires) {
      prefs.getString("owner", null)?.let { return it }
    }
    clear(ctx)
    val owner = UUID.randomUUID().toString()
    check(prefs.edit().putString("owner", owner).putString("binding", binding).putLong("expires", expires).commit())
    return owner
  }

  private fun deadline(ctx: Context, record: Record, ttl: Long) =
    minOf(record.created + ttl, prefs(ctx).getLong("expires", 0))

  private fun valid(ctx: Context, record: Record, share: Boolean): Boolean {
    val now = System.currentTimeMillis()
    return !blocked && record.owner == prefs(ctx).getString("owner", null) &&
      fileName.matches(record.name) && record.size in 1..MAX_BYTES.toLong() &&
      now >= record.created && now < deadline(ctx, record, if (share) SHARE_TTL else SOURCE_TTL) &&
      data(ctx, record.id, share).let { it.isFile && it.length() == record.size }
  }

  @Synchronized
  fun stage(ctx: Context, owner: String, name: String, bytes: ByteArray): Record {
    check(!blocked && owner == prefs(ctx).getString("owner", null))
    check(fileName.matches(name) && bytes.size in 1..MAX_BYTES)
    check(root(ctx).isDirectory || root(ctx).mkdirs())
    val record = Record(UUID.randomUUID().toString(), owner, name, System.currentTimeMillis(), bytes.size.toLong())
    val file = data(ctx, record.id, false)
    try {
      file.writeBytes(bytes)
      validate(file, record)
      check(valid(ctx, record, false))
      sources[record.id] = record
      schedule(ctx)
      return record
    } catch (error: Exception) {
      file.delete()
      throw error
    }
  }

  private fun validate(file: File, record: Record) {
    if (record.name.endsWith(".pdf")) {
      java.io.DataInputStream(file.inputStream()).use {
        val prefix = ByteArray(5)
        it.readFully(prefix)
        check(prefix.contentEquals("%PDF-".toByteArray()))
      }
      java.io.RandomAccessFile(file, "r").use {
        val end = ByteArray(minOf(32L, file.length()).toInt())
        it.seek(file.length() - end.size)
        it.readFully(end)
        check(end.decodeToString().trimEnd().endsWith("%%EOF"))
      }
      val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
      val renderer = try { PdfRenderer(descriptor) } catch (error: Exception) {
        descriptor.close()
        throw error
      }
      renderer.use { pdf ->
        check(pdf.pageCount in 1..200)
        pdf.openPage(pdf.pageCount - 1).use { check(it.width > 0 && it.height > 0) }
      }
      return
    }
    ZipFile(file).use { zip ->
      val required = (1..3).map { "xl/worksheets/sheet$it.xml" } +
        listOf("[Content_Types].xml", "xl/workbook.xml")
      check(required.all { zip.getEntry(it) != null } && zip.size() in required.size..40)
      val buffer = ByteArray(8192)
      var total = 0L
      for (entry in zip.entries()) {
        if (entry.isDirectory) continue
        val crc = CRC32()
        var size = 0L
        zip.getInputStream(entry).use { input ->
          while (true) {
            val count = input.read(buffer)
            if (count < 0) break
            total += count
            check(total <= 32L * 1024 * 1024)
            size += count
            crc.update(buffer, 0, count)
          }
        }
        check(size == entry.size && crc.value == entry.crc)
      }
    }
  }

  @Synchronized
  fun source(ctx: Context, id: String): Record =
    sources[id]?.takeIf { valid(ctx, it, false) } ?: throw IOException("Report expired")

  @Synchronized
  fun openSource(ctx: Context, id: String): java.io.InputStream {
    source(ctx, id)
    return data(ctx, id, false).inputStream()
  }

  @Synchronized
  fun drop(ctx: Context, id: String) {
    if (sources.remove(id) != null) data(ctx, id, false).delete()
  }

  @Synchronized
  fun abandonSources(ctx: Context) {
    sources.clear()
    reap(ctx)
  }

  @Synchronized
  fun share(ctx: Context, id: String): Record {
    val source = source(ctx, id)
    val record = source.copy(id = UUID.randomUUID().toString(), created = System.currentTimeMillis())
    val file = data(ctx, record.id, true)
    try {
      data(ctx, id, false).copyTo(file)
      check(valid(ctx, record, true))
      val meta = metadata(ctx, record.id)
      val output = meta.startWrite()
      try {
        val json = JSONObject().put("owner", record.owner).put("name", record.name)
          .put("created", record.created).put("size", record.size)
        output.write(json.toString().toByteArray(Charsets.UTF_8))
        meta.finishWrite(output)
      } catch (error: Exception) {
        meta.failWrite(output)
        throw error
      }
      schedule(ctx)
      return record
    } catch (error: Exception) {
      dropShare(ctx, record.id)
      throw error
    } finally {
      drop(ctx, id)
    }
  }

  private fun readShare(ctx: Context, id: String): Record? {
    if (!idPattern.matches(id) || id in revokedShares ||
        id in prefs(ctx).getStringSet("revoked", emptySet()).orEmpty()) return null
    return runCatching {
      val json = JSONObject(metadata(ctx, id).readFully().decodeToString())
      Record(id, json.getString("owner"), json.getString("name"), json.getLong("created"), json.getLong("size"))
        .takeIf { valid(ctx, it, true) }
    }.getOrNull()
  }

  @Synchronized
  fun shared(ctx: Context, uri: Uri): Record? =
    uri.pathSegments.singleOrNull()?.let { readShare(ctx, it) }

  @Synchronized
  fun openShare(ctx: Context, uri: Uri): ParcelFileDescriptor {
    val record = shared(ctx, uri) ?: throw java.io.FileNotFoundException()
    return ParcelFileDescriptor.open(data(ctx, record.id, true), ParcelFileDescriptor.MODE_READ_ONLY)
  }

  @Synchronized
  fun dropShare(ctx: Context, id: String) {
    revokedShares.add(id)
    val meta = metadata(ctx, id)
    val payload = data(ctx, id, true)
    try {
      ctx.revokeUriPermission(uri(ctx, id), Intent.FLAG_GRANT_READ_URI_PERMISSION)
    } finally {
      meta.delete()
      payload.delete()
      val preferences = prefs(ctx)
      val pending = preferences.getStringSet("revoked", emptySet()).orEmpty()
      if (meta.baseFile.exists() || payload.exists()) {
        preferences.edit().putStringSet("revoked", pending + id).commit()
      } else {
        if (id in pending) preferences.edit().putStringSet("revoked", pending - id).commit()
        revokedShares.remove(id)
      }
    }
  }

  @Synchronized
  fun clear(ctx: Context) {
    blocked = true
    sources.clear()
    val persisted = prefs(ctx).edit().clear().commit()
    reap(ctx)
    check(persisted && files(ctx).isEmpty())
    blocked = false
  }

  private fun files(ctx: Context): Array<File> {
    val directory = root(ctx)
    return if (directory.exists()) directory.listFiles() ?: throw IOException("Report cache unavailable")
      else emptyArray()
  }

  @Synchronized
  fun reap(ctx: Context) {
    sources.values.filterNot { valid(ctx, it, false) }.forEach { drop(ctx, it.id) }
    for (file in files(ctx)) {
      if (file.name.startsWith("share-")) {
        val id = file.name.removePrefix("share-").substringBefore('.')
        if (idPattern.matches(id) && readShare(ctx, id) != null &&
            (file.name == "share-$id.json" || file.name == "share-$id.bin")) continue
        if (idPattern.matches(id) && readShare(ctx, id) == null) dropShare(ctx, id)
      } else if (sources.values.any { file == data(ctx, it.id, false) }) {
        continue
      }
      file.delete()
    }
    schedule(ctx)
  }

  private fun schedule(ctx: Context) {
    sweep?.let { timer.removeCallbacks(it) }
    val shares = files(ctx).filter { it.name.startsWith("share-") && it.name.endsWith(".json") }
      .mapNotNull { readShare(ctx, it.name.removePrefix("share-").removeSuffix(".json")) }
    val next = (sources.values.map { deadline(ctx, it, SOURCE_TTL) } +
      shares.map { deadline(ctx, it, SHARE_TTL) }).minOrNull()
    if (next != null) {
      val application = ctx.applicationContext
      val task = Runnable { runCatching { reap(application) } }
      sweep = task
      timer.postDelayed(task, (next - System.currentTimeMillis()).coerceAtLeast(1))
    } else {
      sweep = null
    }
  }
}
