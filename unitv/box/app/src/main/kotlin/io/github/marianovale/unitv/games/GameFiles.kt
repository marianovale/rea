package io.github.marianovale.unitv.games

import java.text.Normalizer

// A file of a game: its id on Google Drive, or null when it is only on the box,
// and where it goes in the box's games folder, like "psx/Crash.cue".
data class GameFile(val id: String?, val path: String) {
    private val fileName get() = path.substringAfterLast('/')
    val stem get() = fileName.substringBeforeLast('.')

    // Some files only list others: a .cue its disc's tracks, an .m3u its discs.
    val listLevel
        get() = when (fileName.substringAfterLast('.').lowercase()) {
            "m3u" -> 2
            "cue" -> 1
            else -> 0
        }
}

// What the phone shows as one game: a single ROM, or files that only work
// together.
class Game(val name: String, val files: List<GameFile>) {
    val id = files.first().run { id ?: path }
}

private class Console(val folder: String, val title: String, vararg val otherNames: String)

// The folders are the names Lemuroid looks for in a game's path, which is how it
// tells the console of a disc or of a game it does not know. People may name
// theirs after the console instead.
private val CONSOLES = listOf(
    Console("atari2600", "Atari 2600", "atari"),
    Console("fbneo", "Fliperama", "arcade", "neogeo"),
    Console("gb", "Game Boy"),
    Console("gba", "Game Boy Advance"),
    Console("gbc", "Game Boy Color"),
    Console("gg", "Game Gear"),
    Console("sms", "Master System"),
    Console("md", "Mega Drive", "genesis", "segagenesis"),
    Console("nes", "Nintendo (NES)", "nintendo", "nintendinho"),
    Console("n64", "Nintendo 64"),
    Console("nds", "Nintendo DS", "ds"),
    Console("pce", "PC Engine", "turbografx16"),
    Console("psx", "PlayStation 1", "playstation", "ps1", "psone"),
    Console("psp", "PSP"),
    Console("scd", "Sega CD", "megacd"),
    Console("snes", "Super Nintendo"),
)

private val CONSOLE_OF_NAME = CONSOLES.flatMap { console ->
    (listOf(console.folder, console.title) + console.otherNames).map { plain(it) to console }
}.toMap()

private fun plain(name: String) = Normalizer.normalize(name.lowercase(), Normalizer.Form.NFD).replace(Regex("[^a-z0-9]"), "")

fun consoleFolder(name: String): String = CONSOLE_OF_NAME[plain(name)]?.folder ?: safeName(name)

fun consoleTitle(folder: String): String =
    if (folder.isEmpty()) "Sem console" else CONSOLE_OF_NAME[plain(folder)]?.title ?: folder

// Drive allows slashes in names, which would put the file somewhere else.
fun safeName(name: String): String = name.replace(Regex("[/\\p{Cntrl}]"), "_")

// Groups the files of the games folder into games, by console folder. Files
// outside any console folder come under "".
fun arrange(files: List<GameFile>): Map<String, List<Game>> =
    files.groupBy { it.path.substringBefore('/', "") }.mapValues { (_, ofConsole) ->
        val (inFolder, loose) = ofConsole.partition { it.path.count { c -> c == '/' } > 1 }
        val folders = inFolder.groupBy { it.path.split('/')[1] }.map { (name, files) -> Game(name, files) }
        val lists = loose.filter { it.listLevel > 0 }
        val others = loose.groupBy { file ->
            generateSequence(file) { below ->
                lists.filter { it.listLevel > below.listLevel && lists(it, below) }
                    .minWithOrNull(compareBy({ it.listLevel }, { -it.stem.length }))
            }.last()
        }.map { (top, files) -> Game(top.stem, files) }
        (folders + others).sortedBy { it.name.lowercase() }
    }

// Tracks and discs are named after their list: "Crash (USA).cue" goes with
// "Crash (USA).bin" or "Crash (USA) (Track 1).bin", but not with "Crash 2.bin".
private fun lists(list: GameFile, file: GameFile): Boolean =
    file.stem.startsWith(list.stem, ignoreCase = true) && PART_SUFFIX.matches(file.stem.drop(list.stem.length))

private val PART_SUFFIX = Regex("|[ _.-]*([(\\[]|dis[ck]|cd|track).*", RegexOption.IGNORE_CASE)
