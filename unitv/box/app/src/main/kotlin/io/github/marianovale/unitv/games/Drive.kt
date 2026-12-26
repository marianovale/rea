package io.github.marianovale.unitv.games

import org.jsoup.Jsoup
import org.jsoup.nodes.Document
import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.net.CookieManager
import java.net.CookiePolicy
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLEncoder

// Why a game cannot be had, in words for the phone. Trying again right away
// would not help, unlike any other IOException, which is a dropped connection.
class GameException(message: String) : IOException(message)

// Reads a Google Drive folder that is shared by link, without an account on the
// box. Google has no API for that without a key, so this follows the pages a
// browser gets, in the same steps as gdown (github.com/wkentaro/gdown).
class Drive(private val site: String = "https://drive.google.com", private val readTimeoutMs: Int = 30_000) {
    class Entry(val id: String, val name: String)

    class Folder(val files: List<Entry>, val folders: List<Entry>)

    // The content of a file from [offset] on. [size] is that of the whole file.
    class Download(private val connection: HttpURLConnection, val offset: Long, val size: Long?) : Closeable {
        val content: InputStream = connection.inputStream

        // Also ends a read that another thread is waiting on.
        override fun close() = connection.disconnect()
    }

    fun folder(id: String): Folder {
        val connection = request("$site/embeddedfolderview?id=$id", CookieManager())
        val page = try {
            when (connection.responseCode) {
                200 -> page(connection)
                401, 403 -> throw GameException(NOT_SHARED)
                404 -> throw GameException("O Google Drive não achou essa pasta. Confira o link.")
                else -> throw IOException("HTTP ${connection.responseCode}")
            }
        } finally {
            connection.disconnect()
        }
        val files = mutableListOf<Entry>()
        val folders = mutableListOf<Entry>()
        for (link in page.select("a[href]")) {
            val target = link.attr("href")
            val name = link.wholeText().trim()
            FILE_LINK.find(target)?.let { files += Entry(it.groupValues[1], name) }
            FOLDER_LINK.find(target)?.let { folders += Entry(it.groupValues[1], name) }
        }
        return Folder(files, folders)
    }

    // Small files come right away. For a large one Google first answers with a
    // page saying it could not scan it for viruses, whose form leads to the file.
    fun download(id: String, from: Long): Download {
        val cookies = CookieManager(null, CookiePolicy.ACCEPT_ALL)
        var url = "$site/uc?id=$id"
        repeat(2) {
            val connection = request(url, cookies, from)
            try {
                if (connection.getHeaderField("Content-Disposition") != null) return content(connection, from)
                if (connection.responseCode >= 500) throw IOException("HTTP ${connection.responseCode}")
                val page = page(connection)
                val form = page.selectFirst("form#download-form")
                    ?: throw GameException(page.selectFirst(".uc-error-subcaption")?.text() ?: NOT_SHARED)
                url = form.absUrl("action") + "?" + form.select("input[name]").joinToString("&") {
                    it.attr("name") + "=" + URLEncoder.encode(it.attr("value"), "UTF-8")
                }
            } catch (error: IOException) {
                connection.disconnect()
                throw error
            }
        }
        throw GameException(NOT_SHARED)
    }

    private fun content(connection: HttpURLConnection, from: Long): Download {
        val range = CONTENT_RANGE.matchEntire(connection.getHeaderField("Content-Range").orEmpty())
        if (connection.responseCode == 206 && range != null) {
            val (first, size) = range.destructured
            if (first.toLong() == from) return Download(connection, from, size.toLongOrNull())
        }
        if (connection.responseCode == 200) {
            return Download(connection, 0, connection.contentLengthLong.takeIf { it >= 0 })
        }
        throw IOException("HTTP ${connection.responseCode} for bytes from $from")
    }

    private fun page(connection: HttpURLConnection): Document {
        val stream = if (connection.responseCode < 400) connection.inputStream else connection.errorStream
        return stream?.use { Jsoup.parse(it, null, connection.url.toString()) } ?: Document(connection.url.toString())
    }

    // Follows redirects itself to keep the cookies set along the way, which
    // HttpURLConnection would drop.
    private fun request(address: String, cookies: CookieManager, from: Long = 0): HttpURLConnection {
        var url = URL(address)
        repeat(MAX_REDIRECTS) {
            val connection = url.openConnection() as HttpURLConnection
            connection.instanceFollowRedirects = false
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = readTimeoutMs
            connection.setRequestProperty("User-Agent", USER_AGENT)
            // Otherwise Android asks for gzip and hides the size of the file.
            connection.setRequestProperty("Accept-Encoding", "identity")
            if (from > 0) connection.setRequestProperty("Range", "bytes=$from-")
            for ((name, values) in cookies.get(url.toURI(), emptyMap())) {
                if (values.isNotEmpty()) connection.setRequestProperty(name, values.joinToString("; "))
            }
            val next = if (connection.responseCode in 300..399) connection.getHeaderField("Location") else null
            cookies.put(url.toURI(), connection.headerFields)
            if (next == null) return connection
            connection.disconnect()
            url = URL(url, next)
            if (url.host == "accounts.google.com") throw GameException(NOT_SHARED)
        }
        throw IOException("too many redirects")
    }

    companion object {
        private val FILE_LINK = Regex("^https://drive\\.google\\.com/file/d/([\\w-]+)")
        private val FOLDER_LINK = Regex("^https://drive\\.google\\.com/drive/folders/([\\w-]+)")
        private val CONTENT_RANGE = Regex("bytes (\\d+)-\\d+/(\\d+|\\*)")
        private const val NOT_SHARED =
            "O Google Drive não deixou abrir. Confira se a pasta está como \"Qualquer pessoa com o link\"."

        private const val MAX_REDIRECTS = 10
        private const val CONNECT_TIMEOUT_MS = 15_000

        // Google picks the page by the browser; this is the one gdown reads.
        private const val USER_AGENT =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"

        // The folder's id in a link as the Drive app or site copies it, or null
        // if it is not a folder's link.
        fun folderId(link: String): String? = try {
            val address = URI(link.trim())
            val id = Regex("/folders/([\\w-]+)").find(address.path.orEmpty())
                ?: Regex("(?:^|&)id=([\\w-]+)").find(address.query.orEmpty())
            id?.groupValues?.get(1)?.takeIf { address.host == "drive.google.com" }
        } catch (_: java.net.URISyntaxException) {
            null
        }

        fun folderLink(id: String) = "https://drive.google.com/drive/folders/$id"
    }
}
