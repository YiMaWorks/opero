package cn.yimakeji.opero.update

import cn.yimakeji.opero.Tr
import cn.yimakeji.opero.R
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import cn.yimakeji.opero.BuildConfig
import cn.yimakeji.opero.data.Api
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * App 内更新（内置，用户不用配）：问自己那套 Opero 有没有新的 App——
 *   GET /api/app/update?platform=android&appId=<包名>&build=<versionCode>&version=<versionName>（设备令牌）
 *   → { versionCode, versionName, url, sha256, must, notes }；没有新的回 versionCode 0。
 * 新包来自这套 Opero 的「安装包」（发布目标存进安装包的那一格，后台按包名对上、跟这台手机装的是测试还是正式），
 * 下载（带设备令牌）到 files/update/、核对 sha256，交给系统安装器（第一次要在系统设置里允许「安装未知应用」）。
 * 界面在网页里随 Opero 一起更新，这里更新的是外壳（登录、推送、下载这些原生能力）。
 */
object Updater {
    data class Latest(val code: Int, val name: String, val url: String, val sha256: String?, val must: Boolean, val notes: String)

    suspend fun check(): Latest? {
        val o = Api.call("GET", "/api/app/update", query = mapOf(
            "platform" to "android",
            "appId" to BuildConfig.APPLICATION_ID,
            "build" to BuildConfig.VERSION_CODE,
            "version" to BuildConfig.VERSION_NAME,
        ))
        val code = o.optInt("versionCode", 0)
        val url = o.optString("url")
        if (code <= BuildConfig.VERSION_CODE || url.isBlank()) return null
        return Latest(code, o.optString("versionName"), url, o.optString("sha256").ifEmpty { null }, o.optBoolean("must"), o.optString("notes"))
    }

    private val client = OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).build()

    /** 下载并核对；返回安装包文件 */
    suspend fun download(ctx: Context, l: Latest, onProgress: (Int) -> Unit = {}): File = withContext(Dispatchers.IO) {
        val dir = File(ctx.filesDir, "update").apply { mkdirs() }
        val f = File(dir, "opero-${l.code}.apk")
        // 后台给的是相对地址（api/app/update/file?id=…，前面没有 /）：用 Api.abs 拼，别直接接在地址后面（会变成 …cnapi/…）
        val url = Api.abs(l.url)
        // 自己那套 Opero 的下载地址要带设备令牌（安装包不公开）
        val req = Request.Builder().url(url).header("User-Agent", Api.userAgent)
            .apply { if (Api.isOwn(url)) Api.store.deviceToken?.let { header("Authorization", "Bearer $it") } }
            .build()
        client.newCall(req).execute().use { r ->
            if (!r.isSuccessful) throw IllegalStateException(Tr.s(R.string.download_failed_code, r.code.toString()))
            val body = r.body ?: throw IllegalStateException(Tr.s(R.string.download_failed))
            val total = body.contentLength()
            val md = MessageDigest.getInstance("SHA-256")
            f.outputStream().use { out ->
                body.byteStream().use { inp ->
                    val buf = ByteArray(64 * 1024)
                    var got = 0L
                    while (true) {
                        val n = inp.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n); md.update(buf, 0, n); got += n
                        if (total > 0) onProgress((got * 100 / total).toInt())
                    }
                }
            }
            val sum = md.digest().joinToString("") { "%02x".format(it) }
            if (l.sha256 != null && !sum.equals(l.sha256, ignoreCase = true)) { f.delete(); throw IllegalStateException(Tr.s(R.string.bad_checksum)) }
        }
        f
    }

    /** 交给系统安装；还没允许「安装未知应用」就先带去设置页，返回 false */
    fun install(ctx: Context, f: File): Boolean {
        if (!ctx.packageManager.canRequestPackageInstalls()) {
            ctx.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${ctx.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return false
        }
        val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", f)
        ctx.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK))
        return true
    }

    /** 装好新版后清掉下载的安装包 */
    fun cleanup(ctx: Context) { try { File(ctx.filesDir, "update").listFiles()?.forEach { it.delete() } } catch (_: Exception) { } }
}
