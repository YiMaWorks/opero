package cn.yimakeji.opero.push

import cn.yimakeji.opero.Tr
import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.AudioAttributes
import android.media.RingtoneManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import cn.yimakeji.opero.MainActivity
import cn.yimakeji.opero.R
import cn.yimakeji.opero.data.Api
import cn.yimakeji.opero.i18n.t
import org.json.JSONObject

/**
 * 通知栏（docs/通知.md 第 4 节）：
 *   - 按场景的系统通知渠道（`opero_s_<场景>_<指纹>`）：后台「通知」里每个场景设了声音 / 震动 / 横幅 / 锁屏，
 *     长轮询的 sceneV 变了就拉 /api/app/notify-scenes 重建（安卓不让改已有渠道的声音震动，所以设置变了就建新的、删旧的）。
 *   - level = critical：一律走「严重」渠道（闹钟铃声、长震；带 alarm 编号的一直响到点开 / 点「我知道了」）。
 *   - quiet（后台的免打扰时段）、手机自己的免打扰时段：走「静音」渠道，照显示、不响不弹。
 *   - 等你决定（decide）带卡片按钮：通知上直接点（危险的先打开 App 验指纹），见 [ActionReceiver]。
 *   - 老后台没有 scene / level：按 kind 走原来的三个渠道（要你决定 / 严重告警 / 知道就行）。
 */
object Notifier {
    const val CH_DECIDE = "opero_decide"
    const val CH_ALARM = "opero_alarm"
    const val CH_INFO = "opero_info"
    const val CH_QUIET = "opero_quiet"
    const val CH_SERVICE = "opero_service"
    private const val SCENE_PREFIX = "opero_s_"
    const val SERVICE_ID = 1
    const val EXTRA_ROUTE = "route"

    private const val BRAND = "#5B4FE9"
    private const val RED = "#E5484D"

    private val noteAttrs = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()
    private val alarmAttrs = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()

    fun ensureChannels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannels(listOf(
            NotificationChannel(CH_DECIDE, Tr.s(R.string.ch_decide), NotificationManager.IMPORTANCE_HIGH).apply {
                description = Tr.s(R.string.ch_decide_desc)
                enableVibration(true); vibrationPattern = longArrayOf(0, 250, 150, 250)
                setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), noteAttrs)
            },
            NotificationChannel(CH_ALARM, Tr.s(R.string.ch_alarm), NotificationManager.IMPORTANCE_HIGH).apply {
                description = Tr.s(R.string.ch_alarm_desc)
                enableVibration(true); vibrationPattern = longArrayOf(0, 600, 300, 600, 300, 600)
                setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM), alarmAttrs)
                enableLights(true); lightColor = Color.parseColor(RED)
            },
            NotificationChannel(CH_INFO, Tr.s(R.string.ch_info), NotificationManager.IMPORTANCE_DEFAULT).apply {
                description = Tr.s(R.string.ch_info_desc)
                setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), noteAttrs)
            },
            NotificationChannel(CH_QUIET, t("免打扰时段"), NotificationManager.IMPORTANCE_LOW).apply {
                description = t("免打扰时段里的通知：照显示，不响、不震、不弹")
                setSound(null, null); enableVibration(false)
            },
            NotificationChannel(CH_SERVICE, Tr.s(R.string.ch_service), NotificationManager.IMPORTANCE_MIN).apply {
                description = Tr.s(R.string.ch_service_desc); setShowBadge(false)
            },
        ))
    }

    // ───── 按场景的渠道 ─────

    /** 场景的设置变成渠道编号：设置一变，编号就变（旧的删掉） */
    private fun sceneChannelId(o: JSONObject): String {
        val fp = listOf("sound", "vibrate", "banner", "lock").joinToString("|") { o.opt(it)?.toString().orEmpty() }
        val h = Integer.toHexString(fp.hashCode()).takeLast(6)
        return "$SCENE_PREFIX${o.optString("code")}_$h"
    }

    /** 按 GET /api/app/notify-scenes 建渠道：{ v, scenes: [{ code, name, sound, vibrate, banner, lock, types }] } */
    fun syncScenes(ctx: Context, r: JSONObject) {
        val arr = r.optJSONArray("scenes") ?: return
        val nm = ctx.getSystemService(NotificationManager::class.java)
        val keep = HashSet<String>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val code = o.optString("code")
            if (code.isEmpty()) continue
            val id = sceneChannelId(o)
            keep.add(id)
            val banner = o.opt("banner").let { it == true || it == "show" || it == "on" }
            val sound = o.optString("sound", "default")
            val ch = NotificationChannel(id, t(o.optString("name").ifEmpty { code }), if (banner) NotificationManager.IMPORTANCE_HIGH else NotificationManager.IMPORTANCE_DEFAULT).apply {
                val types = o.optJSONArray("types")
                description = if (types != null && types.length() > 0) (0 until types.length()).joinToString("、") { t(types.optString(it)) } else ""
                when (sound) {
                    "silent" -> setSound(null, null)
                    "loud" -> setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM), alarmAttrs)
                    else -> setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), noteAttrs)
                }
                when (o.optString("vibrate", "short")) {
                    "none" -> enableVibration(false)
                    "long" -> { enableVibration(true); vibrationPattern = longArrayOf(0, 600, 300, 600, 300, 600) }
                    else -> { enableVibration(true); vibrationPattern = longArrayOf(0, 250) }
                }
                lockscreenVisibility = when (o.optString("lock", "private")) {
                    "show" -> Notification.VISIBILITY_PUBLIC
                    "hide" -> Notification.VISIBILITY_SECRET
                    else -> Notification.VISIBILITY_PRIVATE
                }
            }
            nm.createNotificationChannel(ch)
        }
        // 设置改了的旧渠道、后台去掉的场景：删掉（系统设置里就不会有一堆用不上的）
        for (c in nm.notificationChannels) if (c.id.startsWith(SCENE_PREFIX) && c.id !in keep) nm.deleteNotificationChannel(c.id)
        Api.store.scenes = r.toString()
    }

    /** 这个场景现在用哪个渠道（没拉过场景 / 后台没这个场景 → null） */
    private fun sceneChannel(ctx: Context, scene: String?): String? {
        if (scene == null) return null
        val raw = Api.store.scenes ?: return null
        val arr = try { JSONObject(raw).optJSONArray("scenes") } catch (_: Exception) { null } ?: return null
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            if (o.optString("code") != scene) continue
            val id = sceneChannelId(o)
            return id.takeIf { ctx.getSystemService(NotificationManager::class.java).getNotificationChannel(it) != null }
        }
        return null
    }

    // ───── 发通知 ─────

    fun canPost(ctx: Context): Boolean =
        NotificationManagerCompat.from(ctx).areNotificationsEnabled() &&
            (android.os.Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)

    fun openIntent(ctx: Context, route: String?, requestCode: Int): PendingIntent {
        val i = Intent(ctx, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            if (route != null) putExtra(EXTRA_ROUTE, route)
        }
        return PendingIntent.getActivity(ctx, requestCode, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    /** 同一条不弹两次；追着响的用它的编号（再推覆盖上一条） */
    fun notifyId(p: PushItem): Int = if (p.alarm != null) alarmNotifyId(p.alarm) else ("op" + p.id).hashCode()
    fun alarmNotifyId(alarm: Long): Int = ("opa$alarm").hashCode()

    /** 走哪个渠道：严重 → 严重；静音（后台免打扰 / 手机免打扰）→ 静音；有场景 → 场景；老后台 → 按 kind */
    private fun channelOf(ctx: Context, p: PushItem): String {
        val s = Api.store
        val critical = p.critical || p.kind == "alarm"
        // 手机自己的免打扰：严重 / 等你决定可以设成照响
        val phoneQuiet = s.inDnd() && !(critical && s.dndCritical) && !(p.kind == "decide" && s.dndDecide)
        return when {
            critical && !phoneQuiet -> CH_ALARM
            p.quiet || phoneQuiet -> CH_QUIET
            else -> sceneChannel(ctx, p.scene) ?: when (p.kind) { "decide" -> CH_DECIDE; else -> CH_INFO }
        }
    }

    fun build(ctx: Context, p: PushItem): Notification {
        val ch = channelOf(ctx, p)
        val loud = ch == CH_ALARM
        val nid = notifyId(p)
        val b = NotificationCompat.Builder(ctx, ch)
            .setSmallIcon(R.drawable.ic_stat_opero)
            .setColor(Color.parseColor(if (loud) RED else BRAND))
            .setContentTitle(p.title)
            .setContentText(p.body?.lineSequence()?.firstOrNull { it.isNotBlank() } ?: "")
            .setStyle(NotificationCompat.BigTextStyle().bigText(p.body ?: ""))
            .setAutoCancel(true)
            .setPriority(when (ch) { CH_ALARM, CH_DECIDE -> NotificationCompat.PRIORITY_HIGH; CH_QUIET -> NotificationCompat.PRIORITY_LOW; else -> NotificationCompat.PRIORITY_DEFAULT })
            .setCategory(when { loud -> NotificationCompat.CATEGORY_ALARM; p.kind == "decide" -> NotificationCompat.CATEGORY_REMINDER; else -> NotificationCompat.CATEGORY_MESSAGE })
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setGroup("opero_${p.scene ?: p.kind}")
            .setContentIntent(openIntent(ctx, p.route, nid))
        if (ch == CH_QUIET) b.setSilent(true)
        // 通知上最多放 3 个按钮：「我知道了」优先，再放卡片按钮，还有空位放「看一下」
        var room = 3
        if (p.alarm != null) { b.addAction(0, Tr.s(R.string.got_it), ActionReceiver.ackIntent(ctx, p.alarm, nid)); room-- }
        if (p.msg != null) for ((i, a) in p.actions.take(room).withIndex()) {
            b.addAction(0, t(a.label), ActionReceiver.cardIntent(ctx, p.msg, a, p.title, nid, i))
            room--
        }
        if (room > 0 && p.kind == "decide" && p.route != null) b.addAction(0, Tr.s(R.string.take_look), openIntent(ctx, p.route, nid + 7))
        val n = b.build()
        if (loud && p.alarm != null && Api.store.insistent) n.flags = n.flags or Notification.FLAG_INSISTENT
        return n
    }

    /** 弹到通知栏；clear = 已经处理 / 已恢复：把还在响的那条收掉 */
    fun show(ctx: Context, p: PushItem) {
        if (p.kind == "clear") { p.alarm?.let { cancel(ctx, alarmNotifyId(it)) }; return }
        if (p.route != null && p.route == VisibleRoute.route) return // 正开着这个会话，不用再弹
        if (!canPost(ctx)) return
        ensureChannels(ctx)
        try { NotificationManagerCompat.from(ctx).notify(notifyId(p), build(ctx, p)) } catch (_: SecurityException) { }
    }

    fun cancel(ctx: Context, id: Int) { try { NotificationManagerCompat.from(ctx).cancel(id) } catch (_: Exception) { } }

    fun service(ctx: Context, connected: Boolean): Notification {
        ensureChannels(ctx)
        return NotificationCompat.Builder(ctx, CH_SERVICE)
            .setSmallIcon(R.drawable.ic_stat_opero)
            .setColor(Color.parseColor(BRAND))
            .setContentTitle(if (connected) Tr.s(R.string.connected) else Tr.s(R.string.reconnecting))
            .setContentText(Tr.s(R.string.service_text))
            .setOngoing(true).setSilent(true).setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(openIntent(ctx, null, 0))
            .build()
    }
}

/** 网页正在看的会话（`OperoNative.setRoute`）：推的就是这个会话时不弹 */
object VisibleRoute { @Volatile var route: String? = null }
