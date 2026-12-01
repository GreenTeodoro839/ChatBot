package com.chatbot.android

import android.app.Application
import android.content.Context
import coil3.ImageLoader
import coil3.SingletonImageLoader
import ru.noties.jlatexmath.JLatexMathAndroid

/** 进程级 Application，持有唯一的 [AppContainer]。 */
class ChatBotApplication : Application(), SingletonImageLoader.Factory {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        // 公式渲染从 assets 里读字体；只记下 context，字体要到第一条公式才加载。
        JLatexMathAndroid.init(this)
        container = AppContainer(this)
    }

    /** Compose 里的 AsyncImage 默认拿到的就是这一个，见 [AppContainer.imageLoader]。 */
    override fun newImageLoader(context: Context): ImageLoader = container.imageLoader
}
