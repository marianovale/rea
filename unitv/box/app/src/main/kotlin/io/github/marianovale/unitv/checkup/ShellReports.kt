package io.github.marianovale.unitv.checkup

import java.net.InetAddress

// What the box's own commands print, read into facts.

// From `ps -A -o PID,UID,NAME`.
class Process(val pid: Int, val uid: Int, val name: String)

fun parseProcesses(output: String): List<Process> = output.lines().mapNotNull { line ->
    val (pid, uid, name) = line.trim().split(Regex("\\s+"), limit = 3).takeIf { it.size == 3 } ?: return@mapNotNull null
    Process(pid.toIntOrNull() ?: return@mapNotNull null, uid.toIntOrNull() ?: return@mapNotNull null, name)
}

// From `dumpsys meminfo -c`: the bytes each process takes, with its part of what
// it shares and what is in the compressed swap. The lines are
// "proc,<kind>,<name>,<pid>,<KB>,<KB in swap>,<flag>".
fun parseProcessMemory(output: String): Map<Int, Long> = output.lines()
    .filter { it.startsWith("proc,") }
    .mapNotNull { line ->
        // From the end, since a process name may have a comma.
        val fields = line.trim().split(",").asReversed()
        val pid = fields.getOrNull(3)?.toIntOrNull() ?: return@mapNotNull null
        val kilobytes = fields.getOrNull(2)?.toLongOrNull() ?: return@mapNotNull null
        pid to kilobytes * 1024
    }
    .toMap()

// From /proc/meminfo: bytes by name.
fun parseMeminfo(output: String): Map<String, Long> =
    Regex("^(\\w+):\\s+(\\d+) kB", RegexOption.MULTILINE).findAll(output)
        .associate { it.groupValues[1] to it.groupValues[2].toLong() * 1024 }

class Traffic(val received: Long, val sent: Long) {
    operator fun plus(other: Traffic) = Traffic(received + other.received, sent + other.sent)

    companion object {
        val NONE = Traffic(0, 0)
    }
}

// From `dumpsys netstats --uid`: what each uid received and sent from `since`
// (in seconds) on. It prints the last 32 spans of 2 hours of each uid, so
// anything up to 62 hours is complete.
fun parseTraffic(output: String, since: Long): Map<Int, Traffic> {
    val total = mutableMapOf<Int, Traffic>()
    var uid: Int? = null
    for (line in output.lines()) {
        Regex("\\buid=(-?\\d+) set=(\\w+) tag=0x0\\b").find(line)?.let {
            // Interfaces have totals of their own, for uid -1.
            uid = it.groupValues[1].toInt().takeIf { id -> id != -1 }
        }
        val span = Regex("\\bst=(\\d+) rb=(\\d+) rp=\\d+ tb=(\\d+)").find(line) ?: continue
        val owner = uid ?: continue
        val (start, received, sent) = span.destructured
        if (start.toLong() < since) continue
        total[owner] = (total[owner] ?: Traffic.NONE) + Traffic(received.toLong(), sent.toLong())
    }
    return total
}

class Socket(val uid: Int, val local: InetAddress, val localPort: Int, val remote: InetAddress, val listening: Boolean)

// From /proc/net/tcp and /proc/net/tcp6: open connections and the ports that
// accept them.
fun parseSockets(output: String): List<Socket> = output.lines().mapNotNull { line ->
    val fields = line.trim().split(Regex("\\s+"))
    if (fields.size < 8 || !fields[0].endsWith(":")) return@mapNotNull null
    val listening = when (fields[3]) {
        "01" -> false
        "0A" -> true
        else -> return@mapNotNull null
    }
    val (local, port) = fields[1].split(":").takeIf { it.size == 2 } ?: return@mapNotNull null
    val remote = fields[2].substringBefore(":")
    Socket(
        uid = fields[7].toIntOrNull() ?: return@mapNotNull null,
        local = parseAddress(local) ?: return@mapNotNull null,
        localPort = port.toIntOrNull(16) ?: return@mapNotNull null,
        remote = parseAddress(remote) ?: return@mapNotNull null,
        listening = listening,
    )
}

// The kernel prints each group of 4 bytes as one number, so on ARM and x86
// they come backwards. Java turns an IPv4 address inside an IPv6 one into IPv4.
private fun parseAddress(hex: String): InetAddress? {
    if (hex.length != 8 && hex.length != 32) return null
    val bytes = hex.chunked(8).flatMap { group ->
        group.chunked(2).map { (it.toIntOrNull(16) ?: return null).toByte() }.asReversed()
    }
    return InetAddress.getByAddress(bytes.toByteArray())
}

// Whether an address is out on the internet, not in this box or the home.
val InetAddress.isPublic: Boolean
    get() = !isLoopbackAddress && !isAnyLocalAddress && !isSiteLocalAddress && !isLinkLocalAddress &&
        !isMulticastAddress && !(address.size == 16 && address[0].toInt() and 0xfe == 0xfc)

// From `ls -d PATHS 2>&1`: whether each path is there. Null when the box does not
// let the shell look.
fun parseFiles(output: String, paths: List<String>): Map<String, Boolean?> {
    val lines = output.lines().map { it.trim() }
    return paths.associateWith { path ->
        when {
            path in lines -> true
            lines.any { "$path:" in it && "No such file" in it } -> false
            else -> null
        }
    }
}
