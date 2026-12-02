package net.vibeforge.widget

import android.app.Activity
import android.os.Build
import android.os.Bundle

/**
 * Invisible no-history bridge for taps on the collapsed home-screen widget bar. Resolves the
 * currently installed VibeForge PWA at tap time via [PwaLauncher] (so installing, updating, or
 * uninstalling the PWA never leaves a stale PendingIntent on the widget) and finishes immediately.
 */
class OpenPageActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        disableTransition(open = true)
        val url = intent?.getStringExtra(EXTRA_URL).orEmpty()
        if (url.isNotEmpty()) {
            PwaLauncher.open(this, url)
        }
        finish()
        disableTransition(open = false)
    }

    private fun disableTransition(open: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val type = if (open) OVERRIDE_TRANSITION_OPEN else OVERRIDE_TRANSITION_CLOSE
            overrideActivityTransition(type, 0, 0)
        } else {
            @Suppress("DEPRECATION")
            overridePendingTransition(0, 0)
        }
    }

    companion object {
        const val EXTRA_URL = "open_url"
    }
}
