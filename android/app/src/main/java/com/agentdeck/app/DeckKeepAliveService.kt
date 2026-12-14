package com.agentdeck.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.content.ContextCompat

internal class DeckKeepAliveService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        val title = intent?.getStringExtra(EXTRA_TITLE)?.takeIf { it.isNotBlank() } ?: "Агент работает…"
        runCatching {
            val channelId = "agent_running"
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(
                NotificationChannel(channelId, "Фоновая работа агента", NotificationManager.IMPORTANCE_LOW)
            )
            val tapIntent = PendingIntent.getActivity(
                this, 0,
                Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val notification = Notification.Builder(this, channelId)
                .setContentTitle("AgentDeck")
                .setContentText(title)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentIntent(tapIntent)
                .setOngoing(true)
                .build()
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        }
        return START_NOT_STICKY
    }

    companion object {
        private const val NOTIFICATION_ID = 1042
        private const val ACTION_STOP = "com.agentdeck.app.STOP_KEEP_ALIVE"
        private const val EXTRA_TITLE = "title"

        fun setRunning(context: Context, running: Boolean, title: String? = null) {
            runCatching {
                if (running) {
                    val intent = Intent(context, DeckKeepAliveService::class.java).apply {
                        putExtra(EXTRA_TITLE, title ?: "Готовим ответ…")
                    }
                    ContextCompat.startForegroundService(context, intent)
                } else {
                    context.stopService(Intent(context, DeckKeepAliveService::class.java))
                }
            }
        }
    }
}
