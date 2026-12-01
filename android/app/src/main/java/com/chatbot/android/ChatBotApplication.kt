package com.chatbot.android

import android.app.Application

/** 进程级 Application，持有唯一的 [AppContainer]。 */
class ChatBotApplication : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        container = AppContainer(this)
    }
}
