package com.chatbot.android

import android.app.Application
import ru.noties.jlatexmath.JLatexMathAndroid

/** 进程级 Application，持有唯一的 [AppContainer]。 */
class ChatBotApplication : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        // 公式渲染从 assets 里读字体；只记下 context，字体要到第一条公式才加载。
        JLatexMathAndroid.init(this)
        container = AppContainer(this)
    }
}
