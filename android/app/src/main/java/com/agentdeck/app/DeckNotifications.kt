package com.agentdeck.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import java.util.concurrent.atomic.AtomicInteger

internal const val EXTRA_HOST_ID = "agentdeck.host_id"
internal const val EXTRA_AGENT_ID = "agentdeck.agent_id"
internal const val EXTRA_SESSION_ID = "agentdeck.session_id"
internal const val EXTRA_APPROVAL_ID = "agentdeck.approval_id"
private const val EXTRA_NOTIF_TOKEN = "agentdeck.notif_token"
private val PROCESS_NOTIF_TOKEN = java.util.UUID.randomUUID().toString()

internal data class NotificationTarget(
    val hostId: String?,
    val agentId: String?,
    val sessionId: String?,
    val approvalId: String?,
)

internal fun Intent.toNotificationTarget(): NotificationTarget? {
    if (getStringExtra(EXTRA_NOTIF_TOKEN) != PROCESS_NOTIF_TOKEN) return null
    val hostId = getStringExtra(EXTRA_HOST_ID)?.takeIf(String::isNotBlank)
    val agentId = getStringExtra(EXTRA_AGENT_ID)?.takeIf(String::isNotBlank)
    val sessionId = getStringExtra(EXTRA_SESSION_ID)?.takeIf(String::isNotBlank)
    val approvalId = getStringExtra(EXTRA_APPROVAL_ID)?.takeIf(String::isNotBlank)
    if (hostId == null && agentId == null && sessionId == null && approvalId == null) return null
    return NotificationTarget(hostId, agentId, sessionId, approvalId)
}

internal class DeckNotifications(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val counter = AtomicInteger(1000)

    private fun canPost(): Boolean =
        Build.VERSION.SDK_INT < 33 ||
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun buildIntent(
        requestCode: Int,
        hostId: String?,
        agentId: String?,
        sessionId: String?,
        approvalId: String?,
    ): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(EXTRA_NOTIF_TOKEN, PROCESS_NOTIF_TOKEN)
            hostId?.let { putExtra(EXTRA_HOST_ID, it) }
            agentId?.let { putExtra(EXTRA_AGENT_ID, it) }
            sessionId?.let { putExtra(EXTRA_SESSION_ID, it) }
            approvalId?.let { putExtra(EXTRA_APPROVAL_ID, it) }
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    fun post(
        title: String,
        text: String,
        hostId: String? = null,
        agentId: String? = null,
        sessionId: String? = null,
    ) {
        if (!canPost()) return
        runCatching {
            val channel = "agent_activity"
            manager.createNotificationChannel(
                NotificationChannel(channel, "События агентов", NotificationManager.IMPORTANCE_DEFAULT),
            )
            val id = counter.incrementAndGet()
            val intent = buildIntent(id, hostId, agentId, sessionId, null)
            manager.notify(
                id,
                Notification.Builder(context, channel)
                    .setContentTitle(title)
                    .setContentText(text)
                    .setSmallIcon(android.R.drawable.ic_dialog_info)
                    .setContentIntent(intent)
                    .setAutoCancel(true)
                    .build(),
            )
        }
    }

    fun postPermission(
        approvalId: String,
        title: String,
        hostId: String? = null,
        agentId: String? = null,
        sessionId: String? = null,
    ) {
        if (!canPost()) return
        runCatching {
            val channel = "agent_permissions"
            manager.createNotificationChannel(
                NotificationChannel(channel, "Запросы разрешений", NotificationManager.IMPORTANCE_HIGH),
            )
            val notifId = approvalId.hashCode()
            val intent = buildIntent(notifId, hostId, agentId, sessionId, approvalId)
            manager.notify(
                "perm:$approvalId",
                notifId,
                Notification.Builder(context, channel)
                    .setContentTitle("Требуется разрешение")
                    .setContentText(title)
                    .setStyle(Notification.BigTextStyle().bigText(title))
                    .setSmallIcon(android.R.drawable.ic_dialog_alert)
                    .setCategory(Notification.CATEGORY_MESSAGE)
                    .setContentIntent(intent)
                    .setAutoCancel(true)
                    .build(),
            )
        }
    }

    fun cancelPermission(approvalId: String) {
        runCatching {
            manager.cancel("perm:$approvalId", approvalId.hashCode())
        }
    }
}
