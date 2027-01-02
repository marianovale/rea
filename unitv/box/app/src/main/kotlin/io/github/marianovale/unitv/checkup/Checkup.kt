package io.github.marianovale.unitv.checkup

import io.github.marianovale.unitv.remote.Shell
import java.io.IOException
import java.net.InetAddress
import java.util.Locale
import java.util.concurrent.Callable
import java.util.concurrent.CancellationException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

// What an app may do that matters here.
enum class Power(val text: String) {
    INTERNET("usa a internet"),
    STARTS("inicia com o box"),
    INSTALLS("instala outros apps"),
    SYSTEM("tem os poderes do sistema"),
}

class InstalledApp(
    val packageName: String,
    val uid: Int,
    // Came with the box's system.
    val factory: Boolean,
    val enabled: Boolean,
    val apk: String,
    val powers: Set<Power>,
    // Slow: Android opens the app's file to read it.
    val label: () -> String,
)

class Space(val total: Long, val free: Long)

// Looks for signs of malware on the box, and for what uses its memory and its
// internet. It only reads: nothing on the box changes.
//
// It cannot prove that a box is clean. Malware can be new, or sit inside the
// system where the shell cannot look, so what could not be seen is said as such.
class Checkup(
    private val shell: Shell,
    private val apps: () -> List<InstalledApp>,
    private val space: () -> Space,
    private val sha1: (apk: String) -> String,
    private val version: String,
    private val hostName: (InetAddress) -> String = InetAddress::getCanonicalHostName,
    private val now: () -> Long = System::currentTimeMillis,
) {
    enum class Level { BAD, LOOK, UNKNOWN, OK }

    class Finding(val level: Level, val title: String, val detail: String)

    // Android counts memory and traffic by uid, which some apps share.
    private class Owner(
        val uid: Int,
        val name: String,
        val apps: List<InstalledApp>,
        val memory: Long,
        val traffic: Traffic,
        val hosts: List<String>,
        val ports: List<Int>,
    )

    @Synchronized
    fun run(): Map<String, Any?> {
        // Fails here when the box does not answer.
        val system = shell.run(
            "getprop ro.product.model; getprop ro.build.version.release; getprop ro.build.version.security_patch; " +
                "getprop ro.adb.secure; getprop ro.build.tags; getprop ro.build.fingerprint; getenforce",
        ).lines().map { it.trim() } + List(SYSTEM_FACTS) { "" }
        val findings = mutableListOf<Finding>()

        // What fails is left out and said, so that the rest still shows.
        fun <T> read(what: String, missing: T, block: () -> T): T = try {
            block()
        } catch (error: IOException) {
            findings += Finding(Level.UNKNOWN, "Não consegui ver $what", error.message ?: error.javaClass.simpleName)
            missing
        }

        val installed = apps()
        val paths = THREATS.flatMap { it.files } + SU_PATHS
        val files = read("os arquivos do sistema", null) {
            parseFiles(shell.run("ls -d ${paths.joinToString(" ")} 2>&1; true"), paths)
        }
        val memory = read("a memória", emptyMap()) { parseMeminfo(shell.run("cat /proc/meminfo")) }
        val processes = read("os processos", emptyList()) { parseProcesses(shell.run("ps -A -o PID,UID,NAME")) }
        val processMemory = read("a memória de cada app", emptyMap()) {
            parseProcessMemory(shell.run("dumpsys -t 60 meminfo -c"))
        }
        val traffic = read("o uso da internet", emptyMap()) {
            // Android only adds up the latest traffic now and then, or when asked.
            parseTraffic(shell.run("dumpsys netstats --poll >/dev/null; dumpsys netstats --uid"), since = now() / 1000 - TRAFFIC_HOURS * 3600)
        }
        val sockets = read("as conexões", emptyList()) {
            parseSockets(shell.run("cat /proc/net/tcp /proc/net/tcp6"))
        }
        val owners = owners(installed, processes, processMemory, traffic, sockets)

        findings += threats(installed, files)
        findings += settings(adbSecure = system[3], tags = system[4], selinux = system[6], files)
        findings += network(owners)
        findings.sortBy { it.level }

        val unknown = installed.filter { it.factory && !it.recognized }
            .sortedWith(compareBy({ Power.INTERNET !in it.powers }, { it.packageName }))
        val storage = space()
        return mapOf(
            "findings" to findings.map {
                mapOf("level" to it.level.name.lowercase(), "title" to it.title, "detail" to it.detail)
            },
            "memory" to mapOf("total" to (memory["MemTotal"] ?: 0), "free" to (memory["MemAvailable"] ?: 0)),
            "storage" to mapOf("total" to storage.total, "free" to storage.free),
            "trafficHours" to TRAFFIC_HOURS,
            "owners" to owners.map {
                mapOf(
                    "name" to it.name,
                    "memory" to it.memory,
                    "received" to it.traffic.received,
                    "sent" to it.traffic.sent,
                    "hosts" to it.hosts,
                )
            },
            "unknown" to unknown.map {
                mapOf(
                    "name" to it.label(),
                    "package" to it.packageName,
                    "enabled" to it.enabled,
                    "powers" to it.powers.sorted().map(Power::text),
                )
            },
            "text" to text(system, findings, memory, storage, owners, installed),
        )
    }

    private fun owners(
        installed: List<InstalledApp>,
        processes: List<Process>,
        processMemory: Map<Int, Long>,
        traffic: Map<Int, Traffic>,
        sockets: List<Socket>,
    ): List<Owner> {
        val appsByUid = installed.groupBy { it.uid }
        val processesByUid = processes.groupBy { it.uid }
        val socketsByUid = sockets.groupBy { it.uid }
        val names = hostNames(sockets.filter { !it.listening && it.remote.isPublic }.map { it.remote }.distinct())
        val active = processes.filter { it.pid in processMemory }.map { it.uid } + traffic.keys + socketsByUid.keys
        return active.distinct().map { uid ->
            val open = socketsByUid[uid].orEmpty()
            val own = appsByUid[uid].orEmpty().sortedBy { it.packageName }
            Owner(
                uid = uid,
                name = ownerName(uid, own, processesByUid[uid].orEmpty()),
                apps = own,
                memory = processesByUid[uid].orEmpty().sumOf { processMemory[it.pid] ?: 0 },
                traffic = traffic[uid] ?: Traffic.NONE,
                hosts = open.filter { !it.listening }.mapNotNull { names[it.remote] }.distinct().sorted(),
                ports = open.filter { it.listening && !it.local.isLoopbackAddress }.map { it.localPort }.distinct().sorted(),
            )
        }.sortedByDescending { it.memory }
    }

    private fun ownerName(uid: Int, apps: List<InstalledApp>, processes: List<Process>): String = when (uid) {
        ROOT -> "Sistema (root)"
        SYSTEM -> "Sistema do box"
        SHELL -> "Acesso por ADB"
        REMOVED -> "Apps já removidos"
        else -> when (apps.size) {
            0 -> processes.firstOrNull()?.name ?: "uid $uid"
            1 -> apps[0].label()
            else -> "${apps[0].label()} e mais ${apps.size - 1}"
        }
    }

    // The names of the servers, when the network gives them in a few seconds.
    private fun hostNames(addresses: List<InetAddress>): Map<InetAddress, String> {
        if (addresses.isEmpty()) return emptyMap()
        val pool = Executors.newFixedThreadPool(8) { Thread(it, "host-names").apply { isDaemon = true } }
        try {
            val lookups = pool.invokeAll(
                addresses.map { Callable { hostName(it) } },
                LOOKUP_SECONDS,
                TimeUnit.SECONDS,
            )
            return addresses.zip(lookups) { address, lookup ->
                val ip = address.hostAddress.orEmpty()
                val name = try {
                    lookup.get()
                } catch (_: CancellationException) {
                    ip
                }
                address to if (name == ip) ip else "$name ($ip)"
            }.toMap()
        } finally {
            pool.shutdownNow()
        }
    }

    private fun threats(installed: List<InstalledApp>, files: Map<String, Boolean?>?): List<Finding> {
        val found = mutableListOf<Finding>()
        for (threat in THREATS) {
            val present = threat.files.filter { files?.get(it) == true }
            if (present.isNotEmpty()) {
                found += Finding(
                    Level.BAD,
                    "Arquivo do vírus ${threat.name}",
                    "O box tem ${present.joinToString(" e ")}, que a análise de ${threat.source} diz ser desse vírus.",
                )
            }
            for (app in installed.filter { it.packageName in threat.packages }) {
                val digest = try {
                    sha1(app.apk)
                } catch (_: IOException) {
                    null
                }
                found += if (digest in threat.sha1) {
                    Finding(
                        Level.BAD,
                        "App do vírus ${threat.name}",
                        "${app.packageName} é o mesmo arquivo que ${threat.source} identificou como vírus.",
                    )
                } else {
                    Finding(
                        Level.LOOK,
                        "App com nome usado pelo vírus ${threat.name}",
                        "${app.packageName} tem o nome de um app malicioso descrito por ${threat.source}. " +
                            "Só o nome não prova que seja ele." + if (digest == null) "" else " SHA-1: $digest.",
                    )
                }
            }
        }
        if (files == null) return found
        val unseen = THREATS.flatMap { it.files }.filter { files[it] == null }
        if (unseen.isNotEmpty()) {
            found += Finding(
                Level.UNKNOWN,
                "Arquivos que o box não deixa ver",
                "Não dá para saber se existem: ${unseen.joinToString(", ")}.",
            )
        }
        if (found.none { it.level < Level.UNKNOWN }) {
            found += Finding(
                Level.OK,
                "Nenhum sinal dos vírus conhecidos",
                "Procurei ${THREATS.joinToString(", ") { it.name }}. Um vírus novo ou bem escondido pode não aparecer.",
            )
        }
        return found
    }

    private fun settings(adbSecure: String, tags: String, selinux: String, files: Map<String, Boolean?>?) =
        buildList {
            add(
                when (adbSecure) {
                    "1" -> Finding(
                        Level.OK,
                        "Depuração ADB protegida",
                        "Só comandam o box os aparelhos que você autorizou na TV.",
                    )
                    else -> Finding(
                        Level.BAD,
                        "Depuração ADB sem senha",
                        "Qualquer aparelho da sua rede pode comandar o box. Redes de vírus como a Kimwolf se espalham assim.",
                    )
                },
            )
            if ("test-keys" in tags) {
                add(
                    Finding(
                        Level.LOOK,
                        "Sistema assinado com chave pública",
                        "O fabricante usou a chave de testes do Android, que qualquer pessoa tem. " +
                            "Um app assinado com ela ganha os poderes do sistema.",
                    ),
                )
            }
            if (selinux.equals("permissive", ignoreCase = true)) {
                add(
                    Finding(
                        Level.LOOK,
                        "Proteção interna do Android desligada",
                        "O SELinux, que limita o que cada app alcança, está só avisando, sem bloquear.",
                    ),
                )
            }
            val su = SU_PATHS.filter { files?.get(it) == true }
            if (su.isNotEmpty()) {
                add(
                    Finding(
                        Level.LOOK,
                        "O box vem com acesso total (su)",
                        "${su.joinToString(" e ")} pode dar controle total do box a um app.",
                    ),
                )
            }
        }

    private fun network(owners: List<Owner>) = buildList {
        val unknown = owners.filter { owner ->
            owner.apps.isNotEmpty() && owner.apps.all { it.factory && !it.recognized } &&
                (owner.traffic.sent > 0 || owner.hosts.isNotEmpty())
        }
        if (unknown.isNotEmpty()) {
            add(
                Finding(
                    Level.LOOK,
                    "Apps de fábrica desconhecidos usando a internet",
                    unknown.joinToString("; ") { "${it.name} (enviou ${sizeText(it.traffic.sent)})" } + ".",
                ),
            )
        }
        // Watching TV is nearly all receiving.
        val senders = owners.filter { it.traffic.sent >= MUCH_SENT && it.traffic.sent * 2 > it.traffic.received }
        if (senders.isNotEmpty()) {
            add(
                Finding(
                    Level.LOOK,
                    "Apps que enviam muito para a internet",
                    senders.joinToString("; ") {
                        "${it.name} enviou ${sizeText(it.traffic.sent)} e recebeu ${sizeText(it.traffic.received)}"
                    } + ". Acontece em apps que repassam vídeo entre usuários, e também quando alguém usa a internet da sua casa.",
                ),
            )
        }
        val open = owners.mapNotNull { owner ->
            val ports = owner.ports - OWN_PORTS
            if (ports.isEmpty()) null else "${owner.name} (${ports.joinToString(", ")})"
        }
        if (open.isNotEmpty()) {
            add(
                Finding(
                    Level.LOOK,
                    "Portas abertas na sua rede",
                    "Aceitam conexão de outros aparelhos da casa: ${open.joinToString("; ")}.",
                ),
            )
        }
    }

    // Everything, for someone who can look into it.
    private fun text(
        system: List<String>,
        findings: List<Finding>,
        memory: Map<String, Long>,
        storage: Space,
        owners: List<Owner>,
        installed: List<InstalledApp>,
    ): String = buildString {
        appendLine("Check-up do box, Controle UniTV $version")
        appendLine("${system[0]}, Android ${system[1]}, correções de segurança de ${system[2]}, ${system[4]}, ${system[6]}")
        appendLine(system[5])
        appendLine()
        findings.forEach { appendLine("[${it.level}] ${it.title}: ${it.detail}") }
        appendLine()
        appendLine(
            "Memória livre: ${sizeText(memory["MemAvailable"] ?: 0)} de ${sizeText(memory["MemTotal"] ?: 0)}; " +
                "armazenamento livre: ${sizeText(storage.free)} de ${sizeText(storage.total)}",
        )
        appendLine()
        appendLine("uid | nome | memória | recebeu e enviou em $TRAFFIC_HOURS h | portas | conexões")
        for (owner in owners) {
            val (received, sent) = owner.traffic.run { sizeText(received) to sizeText(sent) }
            appendLine(
                "${owner.uid} | ${owner.name} | ${sizeText(owner.memory)} | $received, $sent | " +
                    "${owner.ports.joinToString(" ")} | ${owner.hosts.joinToString(", ")}",
            )
        }
        appendLine()
        appendLine("uid | app | de fábrica | pode | arquivo")
        for (app in installed.sortedBy { it.packageName }) {
            val origin = (if (app.factory) "sim" else "não") + if (app.enabled) "" else ", desativado"
            appendLine(
                "${app.uid} | ${app.packageName} | $origin | ${app.powers.sorted().joinToString(" ")} | ${app.apk}",
            )
        }
    }.trimEnd()

    // By its name only: whether it looks like a part of Android, of Google or of
    // the chip maker's system.
    private val InstalledApp.recognized: Boolean
        get() = packageName == "android" || RECOGNIZED.any { packageName.startsWith(it) }

    private companion object {
        const val SYSTEM_FACTS = 7
        const val TRAFFIC_HOURS = 48L
        const val MUCH_SENT = 100_000_000L
        const val LOOKUP_SECONDS = 4L

        const val REMOVED = -4
        const val ROOT = 0
        const val SYSTEM = 1000
        const val SHELL = 2000

        // ADB and this app's own page.
        val OWN_PORTS = setOf(5555, 8787)
        val SU_PATHS = listOf("/system/bin/su", "/system/xbin/su", "/vendor/bin/su")
        val RECOGNIZED = listOf("com.android.", "com.google.", "com.softwinner.", "com.allwinner")
    }
}

fun sizeText(bytes: Long): String {
    val (value, unit) = if (bytes >= 1_000_000_000) bytes / 1e9 to "GB" else bytes / 1e6 to "MB"
    return String.format(Locale.ROOT, if (value < 10) "%.1f" else "%.0f", value).replace('.', ',') + " $unit"
}
