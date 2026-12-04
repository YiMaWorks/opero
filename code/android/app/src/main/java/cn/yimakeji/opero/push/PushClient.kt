package cn.yimakeji.opero.push

import cn.yimakeji.opero.Tr

import android.os.Build
import cn.yimakeji.opero.BuildConfig
import cn.yimakeji.opero.data.Api
import cn.yimakeji.opero.data.ApiError
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject

/** 等你决定的卡片上的一个按钮（推送里带着，通知上直接放） */
data class PushAction(val id: String, val label: String, val danger: Boolean)

/** 后台推过来的一条提醒（docs/通知.md 第 4 节） */
data class PushItem(
    val id: Long,
    /** decide 等你决定 / alarm 严重（追着响）/ info 其它 / clear 收掉某条告警 */
    val kind: String,
    val title: String,
    val body: String?,
    /** 点开去哪：chat/<会话编号>… 交给网页 */
    val route: String?,
    /** 追着响的编号（通知 id 用它，带「我知道了」；kind = clear 时收掉这条） */
    val alarm: Long?,
    /** critical / high / normal / low（老后台没有） */
    val level: String? = null,
    /** 场景：decide / emp / release / log / account / inbox / system，按它选系统通知渠道 */
    val scene: String? = null,
    /** 后台的免打扰时段：照显示，静音、不弹 */
    val quiet: Boolean = false,
    /** 等你决定的卡片：消息 id 和按钮 */
    val msg: String? = null,
    val actions: List<PushAction> = emptyList(),
) {
    val critical: Boolean get() = level == "critical"

    companion object {
        fun of(o: JSONObject) = PushItem(
            id = o.optLong("id"),
            kind = o.optString("kind", "info"),
            title = o.optString("title"),
            body = o.optString("body").ifEmpty { null },
            route = o.optString("route").ifEmpty { null },
            alarm = if (o.has("alarm") && !o.isNull("alarm")) o.optLong("alarm") else null,
            level = o.optString("level").ifEmpty { null },
            scene = o.optString("scene").ifEmpty { null },
            quiet = o.optBoolean("quiet"),
            msg = o.optString("msg").ifEmpty { null },
            actions = o.optJSONArray("actions")?.let { a ->
                (0 until a.length()).mapNotNull { i -> a.optJSONObject(i) }
                    .map { PushAction(it.optString("id"), it.optString("label"), it.optString("style") == "danger") }
                    .filter { it.id.isNotEmpty() && it.label.isNotEmpty() }
            } ?: emptyList(),
        )
    }
}

object PushState {
    val connected = MutableStateFlow(false)
    val running = MutableStateFlow(false)
    val lastError = MutableStateFlow<String?>(null)
}

/**
 * 推送接口：登记 POST /api/app/devices；长轮询 GET /api/app/push?after=&wait=；断开 DELETE /api/app/devices/<id>
 * 一人一套没法用厂商推送（厂商推送要 App 发行方的密钥，不能发给每一套自建的 Opero），所以只有常驻连接 + 看门狗补取。
 */
object PushClient {
    suspend fun register() {
        val s = Api.store
        Api.post("/api/app/devices", JSONObject().apply {
            put("deviceId", s.deviceId)
            put("platform", "android")
            put("brand", Build.MANUFACTURER ?: "")
            put("model", Build.MODEL ?: "")
            put("osVersion", Build.VERSION.RELEASE ?: "")
            put("appVersion", BuildConfig.VERSION_NAME)
            put("enabled", s.pushEnabled)
        })
    }

    /** 取一次：没新的就在后台等最多 waitSec 秒 */
    suspend fun pollOnce(waitSec: Int): List<PushItem> {
        val s = Api.store
        val r = try {
            Api.call("GET", "/api/app/push", query = mapOf("device" to s.deviceId, "after" to s.pushLast, "wait" to waitSec), long = waitSec > 0)
        } catch (e: ApiError) {
            if (e.code != "DEVICE_NOT_FOUND") throw e
            register() // 后台没这台手机：登记后从现在开始，不补以前的
            Api.call("GET", "/api/app/push", query = mapOf("device" to s.deviceId, "after" to -1, "wait" to 0))
        }
        val last = r.optLong("last", -1)
        if (last >= 0) s.pushLast = last
        // 场景设置变了（网页「通知」里改了声音 / 震动 / 横幅 / 锁屏）：重新拉，按场景重建系统通知渠道
        val sceneV = r.opt("sceneV")?.toString()?.takeIf { it.isNotBlank() && it != "null" }
        if (sceneV != null && sceneV != s.sceneV) {
            try {
                val sc = Api.call("GET", "/api/app/notify-scenes")
                Notifier.syncScenes(Tr.ctx, sc)
                s.sceneV = sceneV
            } catch (_: Exception) { /* 下次再试 */ }
        }
        PushState.connected.value = true
        PushState.lastError.value = null
        val arr = r.optJSONArray("items") ?: return emptyList()
        return (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let { PushItem.of(it) } }
    }

    suspend fun unregister() {
        try { Api.call("DELETE", "/api/app/devices/${Api.store.deviceId}") } catch (_: Exception) { }
        Api.store.pushLast = -1
    }
}
