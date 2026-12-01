package com.chatbot.android.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.net.toUri

/**
 * 用系统浏览器打开网页，优先走 Chrome Custom Tabs（带页面标题，和 DeepSeek App 的手感一致）；
 * 这台机器上没有支持 Custom Tabs 的浏览器时退回普通的 `ACTION_VIEW`，连它也没有时什么也不做。
 *
 * 地址不是 http / https 时不交给浏览器。
 */
fun openInBrowser(context: Context, url: String) {
    val uri = url.trim().toUri()
    if (uri.scheme != "http" && uri.scheme != "https") return
    try {
        CustomTabsIntent.Builder()
            .setShowTitle(true)
            .build()
            .launchUrl(context, uri)
    } catch (e: ActivityNotFoundException) {
        runCatching {
            context.startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }
}
