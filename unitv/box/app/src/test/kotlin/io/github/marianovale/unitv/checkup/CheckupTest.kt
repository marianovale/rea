package io.github.marianovale.unitv.checkup

import io.github.marianovale.unitv.remote.Shell
import io.github.marianovale.unitv.remote.ShellProcess
import java.io.IOException
import java.net.InetAddress
import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull

// A healthy box. Each test changes what it needs.
class BoxShell : Shell {
    override val connected = true
    var tags = "release-keys"
    var present = setOf<String>()
    var hidden = setOf<String>()
    var traffic = ""
    var sockets = ""
    val failing = mutableSetOf<String>()

    override fun run(command: String): String {
        if (failing.any { it in command }) throw IOException("Permission denied")
        return when {
            command.startsWith("getprop") ->
                "V10\n10\n2020-08-05\n$tags\nAllwinner/v10/v10:10/QP1A.191105.004/1:user/$tags\nEnforcing\n"
            command.startsWith("ls -d ") -> command.removePrefix("ls -d ").substringBefore(" 2>").split(" ").joinToString("\n") {
                when (it) {
                    in present -> it
                    in hidden -> "ls: $it: Permission denied"
                    else -> "ls: $it: No such file or directory"
                }
            }
            command == "cat /proc/meminfo" -> "MemTotal:        1000000 kB\nMemFree:  50000 kB\nMemAvailable:     300000 kB\n"
            command.startsWith("ps ") -> """
                |  PID   UID NAME
                |    1     0 init
                |  300  1000 system_server
                |  301 10050 com.iptv.player
                |  302 10050 com.iptv.player:push
                |  303 10060 com.netflix.ninja
            """.trimMargin()
            command.contains("meminfo -c") -> """
                |version,1
                |time,1000,1000
                |proc,native,init,1,1500,200,e
                |proc,sys,system_server,300,90000,1000,e
                |proc,fore,com.iptv.player,301,120000,0,a
                |proc,cached,com.iptv.player:push,302,30000,0,e
                |proc,cached,com.netflix.ninja,303,40000,N/A,e
                |oom,native,1500,200
                |ram,1000000,300000,700000
            """.trimMargin()
            command.startsWith("dumpsys netstats") -> traffic
            command.startsWith("cat /proc/net/tcp") -> sockets
            else -> error("unexpected: $command")
        }
    }

    override fun start(command: String): ShellProcess = error("the check-up only reads")
    override fun reconnect() = error("not used")
}

fun boxApp(name: String, uid: Int, label: String = name, factory: Boolean = true, vararg powers: Power) =
    InstalledApp(name, uid, factory, enabled = true, apk = "/system/app/$name.apk", powers = powers.toSet(), label = { label })

class CheckupTest {
    private val shell = BoxShell()
    private val apps = mutableListOf(
        boxApp("android", 1000, powers = arrayOf(Power.SYSTEM)),
        boxApp("com.android.settings", 1000, "Ajustes"),
        boxApp("com.iptv.player", 10050, "TV", powers = arrayOf(Power.INTERNET, Power.STARTS)),
        boxApp("com.netflix.ninja", 10060, "Netflix", factory = false, Power.INTERNET),
    )
    private var digest: () -> String = { "00" }
    private var adbAsks: () -> Boolean = { true }
    private val now = 1_800_000_000L

    private fun run() = Checkup(
        shell, { apps }, { Space(8_000_000_000, 3_000_000_000) }, { digest() }, { adbAsks() }, "1.16",
        hostName = { if (it.hostAddress == "93.184.216.34") "example.com" else it.hostAddress }, now = { now * 1000 },
    ).run()

    @Suppress("UNCHECKED_CAST")
    private fun Map<String, Any?>.list(name: String) = this[name] as List<Map<String, Any?>>
    private fun Map<String, Any?>.titles(level: String) = list("findings").filter { it["level"] == level }.map { it["title"] }
    private fun Map<String, Any?>.owner(name: String) = list("owners").single { it["name"] == name }

    private fun uidTraffic(uid: Int, vararg spans: String) =
        "  ident=[{type=ETHERNET, subType=COMBINED, metered=false, defaultNetwork=true}] uid=$uid set=DEFAULT tag=0x0\n" +
            "    NetworkStatsHistory: bucketDuration=7200\n" + spans.joinToString("") { "      $it op=0\n" }

    @Test
    fun `a healthy box has nothing to look at`() {
        val report = run()
        assertEquals(emptyList(), report.titles("bad") + report.titles("look") + report.titles("unknown"))
        assertEquals(listOf<Any?>("Nenhum sinal dos vírus conhecidos", "Depuração ADB protegida"), report.titles("ok"))
        assertEquals(mapOf("total" to 1_024_000_000L, "free" to 307_200_000L), report["memory"])
    }

    @Test
    fun `memory and apps are counted by who owns them`() {
        val report = run()
        assertEquals(listOf<Any?>("TV", "Sistema do box", "Netflix", "Sistema (root)"), report.list("owners").map { it["name"] })
        assertEquals(150_000L * 1024, report.owner("TV")["memory"])
        assertEquals(listOf<Any?>("com.iptv.player"), report.list("unknown").map { it["package"] })
        assertEquals(listOf("usa a internet", "inicia com o box"), report.list("unknown")[0]["powers"])
    }

    @Test
    fun `files of known malware are told from files the box hides`() {
        shell.present = setOf("/system/xbin/vo1d", "/system/xbin/su")
        shell.hidden = setOf("/data/google/daemon")
        val report = run()
        assertEquals(listOf<Any?>("Arquivo do vírus Vo1d"), report.titles("bad"))
        assertEquals(listOf<Any?>("O box vem com acesso total (su)"), report.titles("look"))
        assertEquals(listOf<Any?>("Arquivos que o box não deixa ver"), report.titles("unknown"))
        assertFalse("Nenhum sinal dos vírus conhecidos" in report.titles("ok"))
        // The worst comes first.
        assertEquals("bad", report.list("findings")[0]["level"])
    }

    @Test
    fun `a name used by malware is not proof, and its exact file is`() {
        apps += boxApp("com.global.unitviptv", 10070)
        assertEquals(listOf<Any?>("App com nome usado pelo vírus Pandora"), run().titles("look"))

        digest = { "e7f67afe8ed036cb583c4a13319001e27179ce3b" }
        assertEquals(listOf<Any?>("App do vírus Pandora"), run().titles("bad"))

        digest = { throw IOException("Permission denied") }
        val report = run()
        assertEquals(listOf<Any?>("App com nome usado pelo vírus Pandora"), report.titles("look"))
        assertEquals(emptyList(), report.titles("bad"))
    }

    @Test
    fun `unsafe settings of the system are told`() {
        adbAsks = { false }
        shell.tags = "test-keys"
        val report = run()
        assertEquals(listOf<Any?>("Depuração ADB sem autorização"), report.titles("bad"))
        assertEquals(listOf<Any?>("Sistema assinado com chave pública"), report.titles("look"))
    }

    @Test
    fun `traffic of the last 48 hours is added up by app`() {
        val recent = now - 3600
        shell.traffic = "Dev stats:\n  ident=[] uid=-1 set=ALL tag=0x0\n      st=$recent rb=999 rp=1 tb=999 tp=1 op=0\nUID stats:\n" +
            uidTraffic(10050, "st=$recent rb=100000000 rp=1 tb=90000000 tp=1", "st=${now - 90_000} rb=1000000 rp=1 tb=20000000 tp=1") +
            uidTraffic(10050, "st=${now - 200_000} rb=5000000 rp=1 tb=5000000 tp=1") +
            uidTraffic(10060, "st=$recent rb=3000000000 rp=1 tb=200000000 tp=1")
        val report = run()
        assertEquals(101_000_000L, report.owner("TV")["received"])
        assertEquals(110_000_000L, report.owner("TV")["sent"])
        assertEquals(3_000_000_000L, report.owner("Netflix")["received"])
        assertEquals(
            listOf<Any?>("Apps de fábrica desconhecidos usando a internet", "Apps que enviam muito para a internet"),
            report.titles("look"),
        )
        // Watching a film is not sending.
        assertFalse("Netflix" in report.list("findings").last { it["level"] == "look" }["detail"].toString())
    }

    @Test
    fun `connections and open ports have an owner`() {
        shell.sockets = """
            |  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
            |   0: 0F02000A:C0A8 22D8B85D:01BB 01 00000000:00000000 00:00000000 00000000 10050        0 1 1 0
            |   1: 0F02000A:C0A9 0302A8C0:1F90 01 00000000:00000000 00:00000000 00000000 10060        0 1 1 0
            |   2: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 10050        0 1 1 0
            |   3: 0100007F:1F91 00000000:0000 0A 00000000:00000000 00:00000000 00000000 10050        0 1 1 0
            |   4: 00000000:15B3 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 1 1 0
            |  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
            |   0: 0000000000000000FFFF00000F02000A:B000 0000000000000000FFFF000008080808:01BB 01 00000000:00000000 00:00000000 00000000 10060        0 1 1 0
        """.trimMargin()
        val report = run()
        assertEquals(listOf("example.com (93.184.216.34)"), report.owner("TV")["hosts"])
        // The server of the home network is not the internet.
        assertEquals(listOf("8.8.8.8"), report.owner("Netflix")["hosts"])
        val open = report.list("findings").single { it["title"] == "Portas abertas na sua rede" }["detail"].toString()
        assertContains(open, "TV (8080).")
    }

    @Test
    fun `what cannot be read is said, and the rest still comes`() {
        shell.failing += listOf("netstats", "/proc/net/tcp", "ls -d")
        val report = run()
        assertEquals(
            listOf<Any?>("Não consegui ver os arquivos do sistema", "Não consegui ver o uso da internet", "Não consegui ver as conexões"),
            report.titles("unknown"),
        )
        // Without the files, a box is not said to be clean.
        assertEquals(listOf<Any?>("Depuração ADB protegida"), report.titles("ok"))
        assertEquals(150_000L * 1024, report.owner("TV")["memory"])

        adbAsks = { throw IOException("timeout") }
        assertEquals("Não consegui ver se a depuração ADB pede autorização", run().titles("unknown").last())

        shell.failing += "getprop"
        assertFailsWith<IOException> { run() }
    }

    @Test
    fun `the report lists every app`() {
        val text = run()["text"].toString()
        for (app in apps) assertContains(text, " ${app.packageName} | ")
        assertContains(text, "V10, Android 10, correções de segurança de 2020-08-05, release-keys, Enforcing")
    }

    @Test
    fun `addresses at home are not on the internet`() {
        fun public(ip: String) = InetAddress.getByName(ip).isPublic
        assertEquals(listOf(true, true), listOf("8.8.8.8", "2800:3f0::1").map(::public))
        assertEquals(
            List(6) { false },
            listOf("127.0.0.1", "192.168.15.3", "10.0.0.1", "fe80::1", "fd00::1", "0.0.0.0").map(::public),
        )
        assertNull(parseFiles("ls: /a: Permission denied", listOf("/a"))["/a"])
    }

    @Test
    fun `sizes read as in Brazil`() {
        assertEquals(listOf("0,0 MB", "9,5 MB", "150 MB", "1,2 GB"), listOf(0L, 9_500_000, 150_000_000, 1_200_000_000).map(::sizeText))
    }
}
