package cn.yimakeji.opero

import android.app.Application
import android.content.Context
import cn.yimakeji.opero.data.Api
import cn.yimakeji.opero.data.Store
import cn.yimakeji.opero.i18n.I18n
import cn.yimakeji.opero.push.Notifier
import cn.yimakeji.opero.push.PushService
import cn.yimakeji.opero.push.Watchdog

class OperoApp : Application() {
    override fun onCreate() {
        super.onCreate()
        ensureStore(this)
        Notifier.ensureChannels(this)
        PushService.start(this)
        Watchdog.schedule(this)
    }

    companion object {
        /** 开机广播、通知按钮、看门狗可能比 Application 先跑到：用之前先确保有 */
        fun ensureStore(ctx: Context) {
            Tr.ctx = ctx.applicationContext
            val ready = try { Api.store; true } catch (_: UninitializedPropertyAccessException) { false }
            if (!ready) {
                Api.store = Store(ctx.applicationContext)
                I18n.init(ctx, Api.store.lang)
                // 打包时写进 App 的 Opero 地址（gradle.properties 的 opero.server / OPERO_SERVER）：一律连它；
                // 换了地址重新打包装上，原来那套的登录作废
                val baked = BuildConfig.DEFAULT_SERVER
                if (baked.isNotEmpty() && Api.store.server != baked) {
                    Api.store.clearPairing()
                    Api.store.server = baked
                }
            }
        }
    }
}
