package com.amanmaheshwari.wheelio.captain

import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import android.content.pm.PackageManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import android.os.Bundle

class MainActivity : FlutterActivity() {
    // 6 Dec 2026 (Aman): job offers ring loud on their own channel with the WashKrew job tone.
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)
            if (manager.getNotificationChannel("job_alerts") == null) {
                val channel = NotificationChannel("job_alerts", "Job alerts", NotificationManager.IMPORTANCE_HIGH)
                channel.description = "New wash offers"
                channel.enableVibration(true)
                channel.setSound(
                    Uri.parse("android.resource://$packageName/raw/job_alert"),
                    AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build()
                )
                manager.createNotificationChannel(channel)
            }
        }
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "washkrew/maps").setMethodCallHandler { call, result ->
            if (call.method != "configure") {
                result.notImplemented()
            } else {
                val key = packageManager.getApplicationInfo(packageName, PackageManager.GET_META_DATA).metaData?.getString("com.google.android.geo.API_KEY")
                if (key.isNullOrBlank()) result.error("maps_configuration", "Maps are not configured.", null)
                else result.success(null)
            }
        }
    }
}
