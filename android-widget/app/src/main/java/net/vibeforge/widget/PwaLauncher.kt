package net.vibeforge.widget

import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ResolveInfo
import android.net.Uri
import android.os.Build
import java.net.URI

/**
 * Opens a VibeForge phone-page URL inside its installed PWA (WebAPK) when one is on the phone,
 * falling back to the default browser otherwise.
 *
 * On Android 12+, Chrome mints an installed PWA as a WebAPK (`org.chromium.webapk.*`) whose
 * `ACTION_VIEW` filter carries `autoVerify="true"` for the computer's host. A private Tailscale
 * `*.ts.net` computer isn't domain-verified by Digital Asset Links, so Android silently sends
 * implicit `ACTION_VIEW` intents to the browser (with its address bar). Querying with `MATCH_ALL`
 * (and `<queries>` in the manifest) still finds the installed WebAPK, and sending an explicit
 * `ACTION_VIEW` intent to its matched activity bypasses domain verification so it opens in the
 * fullscreen/standalone PWA window.
 */
object PwaLauncher {

    data class Candidate(
        val packageName: String,
        val activityName: String,
        val exported: Boolean = true,
    )

    /**
     * Normalizes scheme and host to lowercase, drops default ports (:443 / :80), and ensures an
     * empty path becomes "/" so Android's case-sensitive host and `pathPrefix="/"` matching aligns
     * with the installed WebAPK's intent filter. Query parameters and fragments keep their case.
     */
    fun normalizeUrl(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return ""
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return trimmed
        }
        val scheme = uri.scheme?.lowercase() ?: return trimmed
        if (scheme != "http" && scheme != "https") return trimmed
        if (uri.rawUserInfo != null) return trimmed
        val host = uri.host?.lowercase() ?: return trimmed
        val port = uri.port
        val authority = if (port < 0 || (scheme == "https" && port == 443) || (scheme == "http" && port == 80)) {
            host
        } else {
            "$host:$port"
        }
        val path = uri.rawPath.orEmpty().ifEmpty { "/" }
        val query = uri.rawQuery?.let { "?$it" }.orEmpty()
        val fragment = uri.rawFragment?.let { "#$it" }.orEmpty()
        return "$scheme://$authority$path$query$fragment"
    }

    /**
     * Picks the installed PWA (WebAPK) from all activities matching the URL, excluding generic web
     * browsers (anything that also handles an arbitrary nonexistent host), the system resolver,
     * this app itself, and non-exported activities. Only a WebAPK is ever chosen: any other app
     * that claims the computer's host gets nothing, and the page opens in the browser instead, so
     * an app installed to catch the address never receives it (audit L-21).
     */
    fun pickHandler(
        urlHandlers: List<Candidate>,
        browserPackages: Set<String>,
        selfPackage: String,
    ): Candidate? {
        val filtered = urlHandlers.filter { c ->
            c.exported &&
                c.packageName.isNotEmpty() &&
                c.activityName.isNotEmpty() &&
                c.packageName != selfPackage &&
                c.packageName != "android" &&
                c.packageName !in browserPackages &&
                rank(c.packageName) != null
        }
        if (filtered.isEmpty()) return null
        return filtered.minByOrNull { rank(it.packageName) ?: Int.MAX_VALUE }
    }

    /** How a WebAPK's package is named: Chrome's (and other Chromium browsers') first, then a browser's own. Null for anything else. */
    private fun rank(packageName: String): Int? {
        val lower = packageName.lowercase()
        return when {
            lower.startsWith("org.chromium.webapk.") -> 0
            ".webapk." in lower -> 1
            else -> null
        }
    }

    /**
     * Opens `rawUrl` in the installed PWA when one handles that host, falling back cleanly to the
     * default browser if no PWA is installed or if the explicit launch is rejected.
     */
    fun open(context: Context, rawUrl: String) {
        val url = normalizeUrl(rawUrl)
        if (url.isEmpty()) return
        val uri = Uri.parse(url)
        val pwaIntent = buildPwaIntent(context, uri)
        if (pwaIntent != null) {
            try {
                context.startActivity(pwaIntent)
                return
            } catch (_: ActivityNotFoundException) {
                // WebAPK was uninstalled or disabled: fall through to browser.
            } catch (_: SecurityException) {
                // Restricted component: fall through to browser.
            }
        }
        val fallback = Intent(Intent.ACTION_VIEW, uri).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
        }
        try {
            context.startActivity(fallback)
        } catch (_: ActivityNotFoundException) {
            // No browser available to open the URL.
        }
    }

    private fun buildPwaIntent(context: Context, uri: Uri): Intent? {
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val pm = context.packageManager

        val probeIntent = Intent(Intent.ACTION_VIEW, uri).apply {
            addCategory(Intent.CATEGORY_BROWSABLE)
        }
        val urlHandlers = queryActivities(pm, probeIntent).mapNotNull { toCandidate(it) }
        if (urlHandlers.isEmpty()) return null

        val genericProbe = Intent(Intent.ACTION_VIEW, Uri.parse("$scheme://nonexistent.invalid/")).apply {
            addCategory(Intent.CATEGORY_BROWSABLE)
        }
        val browserPackages = queryActivities(pm, genericProbe)
            .mapNotNull { it.activityInfo?.packageName }
            .toSet()

        val chosen = pickHandler(urlHandlers, browserPackages, context.packageName) ?: return null
        return Intent(Intent.ACTION_VIEW, uri).apply {
            addCategory(Intent.CATEGORY_BROWSABLE)
            component = ComponentName(chosen.packageName, chosen.activityName)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
        }
    }

    private fun toCandidate(info: ResolveInfo): Candidate? {
        val activity = info.activityInfo ?: return null
        return Candidate(
            packageName = activity.packageName.orEmpty(),
            activityName = activity.name.orEmpty(),
            exported = activity.exported,
        )
    }

    private fun queryActivities(pm: PackageManager, intent: Intent): List<ResolveInfo> {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            pm.queryIntentActivities(intent, PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_ALL.toLong()))
        } else {
            @Suppress("DEPRECATION")
            pm.queryIntentActivities(intent, PackageManager.MATCH_ALL)
        }
    }
}
