package com.campusledger

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.FileNotFoundException

// Android 检查调用方的临时 URI 授权；每次访问还检查本地报表会话及期限。
class ReportShareProvider : ContentProvider() {
  override fun onCreate() = true

  override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
    if (mode != "r") throw FileNotFoundException()
    return ReportFiles.openShare(requireNotNull(context), uri)
  }

  override fun getType(uri: Uri): String? =
    ReportFiles.shared(requireNotNull(context), uri)?.mime

  override fun query(
    uri: Uri, projection: Array<out String>?, selection: String?, args: Array<out String>?, sort: String?,
  ): Cursor {
    val report = ReportFiles.shared(requireNotNull(context), uri) ?: throw FileNotFoundException()
    val columns = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
    return MatrixCursor(columns).apply {
      addRow(columns.map {
        when (it) {
          OpenableColumns.DISPLAY_NAME -> report.name
          OpenableColumns.SIZE -> report.size
          else -> null
        }
      })
    }
  }

  override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
  override fun update(uri: Uri, values: ContentValues?, selection: String?, args: Array<out String>?): Int =
    throw UnsupportedOperationException()
  override fun delete(uri: Uri, selection: String?, args: Array<out String>?): Int =
    throw UnsupportedOperationException()
}
