package net.vibeforge.widget

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AddressRulesTest {

    @Test
    fun httpsIsAlwaysSecure() {
        assertTrue(AddressRules.isSecure("https://desktop.tail1234.ts.net"))
        assertTrue(AddressRules.isSecure("HTTPS://Desktop.Tail1234.TS.NET:8443/"))
        assertTrue(AddressRules.isSecure("https://100.64.0.7"))
    }

    @Test
    fun plainHttpOnlyToThisPhone() {
        assertTrue(AddressRules.isSecure("http://127.0.0.1:4737"))
        assertTrue(AddressRules.isSecure("http://localhost:4737/"))
        assertTrue(AddressRules.isSecure("http://[::1]:4737"))
        assertFalse(AddressRules.isSecure("http://desktop.tail1234.ts.net"))
        assertFalse(AddressRules.isSecure("http://100.64.0.7:4737"))
        assertFalse(AddressRules.isSecure("http://192.168.1.10"))
        assertFalse(AddressRules.isSecure("http://127.0.0.1.evil.example"))
    }

    @Test
    fun anythingElseIsRefused() {
        assertFalse(AddressRules.isSecure(""))
        assertFalse(AddressRules.isSecure("desktop.tail1234.ts.net"))
        assertFalse(AddressRules.isSecure("ftp://desktop.tail1234.ts.net"))
        assertFalse(AddressRules.isSecure("javascript:alert(1)"))
        assertFalse(AddressRules.isSecure("https://"))
        assertFalse(AddressRules.isSecure("not a url"))
    }

    @Test
    fun setupScreenNamesPlainHttpToAnotherComputer() {
        assertTrue(AddressRules.isPlainHttpElsewhere("http://desktop.tail1234.ts.net"))
        assertTrue(AddressRules.isPlainHttpElsewhere("  HTTP://192.168.1.10:4737"))
        assertFalse(AddressRules.isPlainHttpElsewhere("http://127.0.0.1:4737"))
        assertFalse(AddressRules.isPlainHttpElsewhere("https://desktop.tail1234.ts.net"))
        assertFalse(AddressRules.isPlainHttpElsewhere("apexforgelaptop"))
    }
}
