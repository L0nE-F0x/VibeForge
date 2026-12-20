package net.vibeforge.widget

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PwaLauncherTest {

    private val browsers = setOf(
        "com.android.chrome",
        "org.mozilla.firefox",
        "com.brave.browser",
        "com.sec.android.app.sbrowser",
    )

    @Test
    fun normalizesSchemeHostDefaultPortAndEmptyPath() {
        assertEquals(
            "https://desktop.tail1234.ts.net/?ptyId=AbC&runId=XyZ%201",
            PwaLauncher.normalizeUrl("HTTPS://Desktop.Tail1234.TS.NET:443/?ptyId=AbC&runId=XyZ%201"),
        )
        assertEquals(
            "https://desktop.tail1234.ts.net/?view=desk",
            PwaLauncher.normalizeUrl("  https://DESKTOP.tail1234.ts.net?view=desk "),
        )
        assertEquals(
            "https://desktop.tail1234.ts.net:8443/?view=maestro&turn=T9",
            PwaLauncher.normalizeUrl("https://Desktop.Tail1234.ts.net:8443/?view=maestro&turn=T9"),
        )
        assertEquals(
            "http://192.168.1.10/",
            PwaLauncher.normalizeUrl("HTTP://192.168.1.10:80"),
        )
        assertEquals("", PwaLauncher.normalizeUrl("   "))
    }

    @Test
    fun picksInstalledChromeWebApkOverBrowsers() {
        val webApk = PwaLauncher.Candidate(
            packageName = "org.chromium.webapk.a91f3c2d8e_v2",
            activityName = "org.chromium.webapk.shell_apk.h2o.H2OTransparentLauncherActivity",
        )
        val handlers = listOf(
            PwaLauncher.Candidate("com.android.chrome", "com.google.android.apps.chrome.IntentDispatcher"),
            PwaLauncher.Candidate("org.mozilla.firefox", "org.mozilla.fenix.IntentReceiverActivity"),
            webApk,
        )
        assertEquals(webApk, PwaLauncher.pickHandler(handlers, browsers, "net.vibeforge.widget"))
    }

    @Test
    fun prefersChromeWebApkOverOtherHostSpecificHandlers() {
        val chromeWebApk = PwaLauncher.Candidate(
            packageName = "org.chromium.webapk.b1234_v2",
            activityName = "org.chromium.webapk.shell_apk.h2o.H2OTransparentLauncherActivity",
        )
        val samsungWebApk = PwaLauncher.Candidate(
            packageName = "com.sec.android.app.sbrowser.webapk.c5678",
            activityName = "com.sec.android.app.sbrowser.webapk.LauncherActivity",
        )
        val otherApp = PwaLauncher.Candidate(
            packageName = "com.example.wrapper",
            activityName = "com.example.wrapper.ViewActivity",
        )
        assertEquals(
            chromeWebApk,
            PwaLauncher.pickHandler(listOf(otherApp, samsungWebApk, chromeWebApk), browsers, "net.vibeforge.widget"),
        )
        assertEquals(
            samsungWebApk,
            PwaLauncher.pickHandler(listOf(otherApp, samsungWebApk), browsers, "net.vibeforge.widget"),
        )
    }

    @Test
    fun returnsNullWhenOnlyGenericBrowsersOrInvalidHandlersMatch() {
        val onlyBrowsers = listOf(
            PwaLauncher.Candidate("com.android.chrome", "com.google.android.apps.chrome.IntentDispatcher"),
            PwaLauncher.Candidate("com.brave.browser", "com.google.android.apps.chrome.IntentDispatcher"),
            PwaLauncher.Candidate("net.vibeforge.widget", "net.vibeforge.widget.OpenPageActivity"),
            PwaLauncher.Candidate("android", "com.android.internal.app.ResolverActivity"),
            PwaLauncher.Candidate("org.chromium.webapk.hidden_v2", "HiddenActivity", exported = false),
        )
        assertNull(PwaLauncher.pickHandler(onlyBrowsers, browsers, "net.vibeforge.widget"))
    }

    @Test
    fun neverHandsThePageToAnAppThatIsNotAWebApk() {
        // An app installed to claim the computer's address gets nothing: the browser opens it (audit L-21).
        val catcher = PwaLauncher.Candidate("com.example.wrapper", "com.example.wrapper.ViewActivity")
        val lookalike = PwaLauncher.Candidate("com.example.webapkstealer", "com.example.webapkstealer.Main")
        val suffixed = PwaLauncher.Candidate("com.example.webapk", "com.example.webapk.Main")
        assertNull(PwaLauncher.pickHandler(listOf(catcher), browsers, "net.vibeforge.widget"))
        assertNull(PwaLauncher.pickHandler(listOf(catcher, lookalike, suffixed), browsers, "net.vibeforge.widget"))
        val webApk = PwaLauncher.Candidate(
            packageName = "org.chromium.webapk.a91f3c2d8e_v2",
            activityName = "org.chromium.webapk.shell_apk.h2o.H2OTransparentLauncherActivity",
        )
        assertEquals(webApk, PwaLauncher.pickHandler(listOf(catcher, lookalike, webApk), browsers, "net.vibeforge.widget"))
    }
}
