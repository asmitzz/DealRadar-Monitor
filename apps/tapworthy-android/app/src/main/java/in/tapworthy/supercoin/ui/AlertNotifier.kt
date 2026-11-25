package `in`.tapworthy.supercoin.ui

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import `in`.tapworthy.supercoin.MainActivity
import `in`.tapworthy.supercoin.R

object AlertNotifier {
  private const val CHANNEL_ID = "tapworthy_alerts"

  fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT < 26) return
    val mgr = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val channel = NotificationChannel(
      CHANNEL_ID,
      "Tapworthy SuperCoins",
      NotificationManager.IMPORTANCE_HIGH,
    ).apply {
      description = "Deal alerts and checkout stages"
    }
    mgr.createNotificationChannel(channel)
  }

  fun show(context: Context, title: String, body: String) {
    ensureChannel(context)
    val intent = Intent(context, MainActivity::class.java).apply {
      flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    }
    val pending = PendingIntent.getActivity(
      context,
      0,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val notification = NotificationCompat.Builder(context, CHANNEL_ID)
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setAutoCancel(true)
      .setContentIntent(pending)
      .build()
    try {
      NotificationManagerCompat.from(context).notify(1001, notification)
    } catch (_: SecurityException) {
      // permission not granted
    }
  }
}
