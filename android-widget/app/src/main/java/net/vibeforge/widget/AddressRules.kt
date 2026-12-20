package net.vibeforge.widget

import java.net.URI

/**
 * Which addresses the widget talks to. The phone page is only ever reached over Tailscale's https
 * (`tailscale serve --https`), so the widget's key travels over https alone: plain http is allowed
 * only to this phone itself (127.0.0.1, ::1, localhost), which is what `adb reverse` gives a test
 * build. The same rule is in res/xml/network_security_config.xml, so Android refuses a plain-http
 * connection to anywhere else even if one were made (audit L-21).
 */
object AddressRules {

    private val loopbackHosts = setOf("127.0.0.1", "::1", "[::1]", "localhost")

    /** True for an https address, or a plain-http one to this phone itself. False for anything else, or what can't be read. */
    fun isSecure(url: String): Boolean {
        val uri = try {
            URI(url.trim())
        } catch (_: Exception) {
            return false
        }
        val host = uri.host?.lowercase() ?: return false
        return when (uri.scheme?.lowercase()) {
            "https" -> true
            "http" -> host in loopbackHosts
            else -> false
        }
    }

    /** An address typed or pasted with plain http to another computer: the setup screen says why it isn't kept. */
    fun isPlainHttpElsewhere(raw: String): Boolean {
        val text = raw.trim()
        if (!text.startsWith("http://", ignoreCase = true)) return false
        return !isSecure(text)
    }
}
