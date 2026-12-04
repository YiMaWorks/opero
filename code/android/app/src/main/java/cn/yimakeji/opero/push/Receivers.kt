package cn.yimakeji.opero.push

import cn.yimakeji.opero.Tr
import cn.yimakeji.opero.R
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import cn.yimakeji.opero.OperoApp
import cn.yimakeji.opero.data.Api
import cn.yimakeji.opero.data.ApiError
import cn.yimakeji.opero.i18n.t
import org.json.JSONObject
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.util.concurrent.TimeUnit

/** 开机、App 升级后：配对着就把常驻连接拉起来 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        val ok = intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED || intent.action == "android.intent.action.QUICKBOOT_POWERON"
        if (!ok) return
        OperoApp.ensureStore(ctx)
        if (intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) cn.yimakeji.opero.update.Updater.cleanup(ctx)
        PushService.start(ctx)
        Watchdog.schedule(ctx)
    }
}

/**
 * 通知上的按钮，不打开 App：
 *   - 「我知道了」：确认追着响的告警（POST /api/app/alarms/<编号>/ack），所有手机都停（后台推 clear）
 *   - 卡片按钮（等你决定）：POST /api/messages/<消息>/action { action }（App 会话）；危险的不走这里，见 [cardIntent]
 */
class ActionReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        if (intent.action == ACTION_CARD) { card(ctx, intent); return }
        if (intent.action != ACTION_ACK) return
        val alarm = intent.getLongExtra(EXTRA_ALARM, 0)
        Notifier.cancel(ctx, intent.getIntExtra(EXTRA_NID, 0))
        if (alarm <= 0) return
        OperoApp.ensureStore(ctx)
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            val msg = try { Api.post("/api/app/alarms/$alarm/ack"); Tr.s(R.string.acked) } catch (e: Exception) { Tr.s(R.string.ack_failed, e.message ?: Tr.s(R.string.no_network)) }
            Handler(Looper.getMainLooper()).post { Toast.makeText(ctx.applicationContext, msg, Toast.LENGTH_SHORT).show() }
            pending.finish()
        }
    }

    private fun card(ctx: Context, intent: Intent) {
        val msg = intent.getStringExtra(EXTRA_MSG) ?: return
        val action = intent.getStringExtra(EXTRA_ACTION) ?: return
        val nid = intent.getIntExtra(EXTRA_NID, 0)
        OperoApp.ensureStore(ctx)
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            val r = CardActions.run(msg, action)
            if (r.done) Notifier.cancel(ctx, nid)
            Handler(Looper.getMainLooper()).post { Toast.makeText(ctx.applicationContext, r.text, Toast.LENGTH_SHORT).show() }
            pending.finish()
        }
    }

    companion object {
        const val ACTION_ACK = "cn.yimakeji.opero.ACK_ALARM"
        const val ACTION_CARD = "cn.yimakeji.opero.CARD_ACTION"
        const val EXTRA_MSG = "card_msg"
        const val EXTRA_ACTION = "card_action"
        const val EXTRA_TITLE = "card_title"

        /**
         * 卡片按钮：普通的发广播，在后台直接点；危险的（style = danger）打开 App，先弹指纹验证本人再点（MainActivity.handle）
         */
        fun cardIntent(ctx: Context, msg: String, a: PushAction, title: String, nid: Int, index: Int): PendingIntent {
            val code = nid * 8 + index + 1
            return if (a.danger) {
                val i = Intent(ctx, cn.yimakeji.opero.MainActivity::class.java)
                    .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    .putExtra(EXTRA_MSG, msg).putExtra(EXTRA_ACTION, a.id).putExtra(EXTRA_TITLE, title).putExtra(EXTRA_NID, nid)
                PendingIntent.getActivity(ctx, code, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            } else {
                val i = Intent(ctx, ActionReceiver::class.java).setAction(ACTION_CARD)
                    .putExtra(EXTRA_MSG, msg).putExtra(EXTRA_ACTION, a.id).putExtra(EXTRA_NID, nid)
                PendingIntent.getBroadcast(ctx, code, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            }
        }

        const val EXTRA_ALARM = "alarm"
        const val EXTRA_NID = "nid"
        fun ackIntent(ctx: Context, alarm: Long, nid: Int): PendingIntent {
            val i = Intent(ctx, ActionReceiver::class.java).setAction(ACTION_ACK).putExtra(EXTRA_ALARM, alarm).putExtra(EXTRA_NID, nid)
            return PendingIntent.getBroadcast(ctx, nid, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }
    }
}

/** 看门狗：每 15 分钟（省电时会推迟）——常驻连接被系统杀了就拉起来，顺便补取漏掉的提醒（后台存 24 小时） */
class Watchdog(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        OperoApp.ensureStore(applicationContext)
        if (!PushService.canRun()) return Result.success()
        if (!PushState.running.value) {
            PushService.start(applicationContext)
            try { PushClient.pollOnce(0).forEach { Notifier.show(applicationContext, it) } } catch (_: Exception) { }
        }
        return Result.success()
    }

    companion object {
        private const val NAME = "opero-push-watchdog"
        fun schedule(ctx: Context) {
            val req = PeriodicWorkRequestBuilder<Watchdog>(15, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            try { WorkManager.getInstance(ctx).enqueueUniquePeriodicWork(NAME, ExistingPeriodicWorkPolicy.KEEP, req) } catch (_: Exception) { }
        }
        fun cancel(ctx: Context) { try { WorkManager.getInstance(ctx).cancelUniqueWork(NAME) } catch (_: Exception) { } }
    }
}

/** 点卡片按钮（通知上点的）：结果给人看的一句；done = 这张卡片不用再等了（点成了 / 已经处理过了），通知收掉 */
object CardActions {
    data class Result(val done: Boolean, val text: String)

    suspend fun run(msg: String, action: String): Result = try {
        val r = Api.owner("POST", "/api/messages/$msg/action", JSONObject().put("action", action))
        Result(true, r.optString("result").ifBlank { t("已处理") })
    } catch (e: ApiError) {
        val m = e.message ?: t("出错了")
        // 卡片已经在别处点过 / 员工那一轮已经结束：不用再等了，收掉通知
        Result(e.status == 400 || e.status == 404, m)
    } catch (e: Exception) {
        Result(false, e.message ?: t("没有网络"))
    }
}
