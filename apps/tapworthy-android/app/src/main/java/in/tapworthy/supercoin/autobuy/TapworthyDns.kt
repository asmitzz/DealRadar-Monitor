package `in`.tapworthy.supercoin.autobuy

import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit

/**
 * Some OEM / Private-DNS setups resolve hostnames in Chrome but fail in-app
 * ([UnknownHostException] / "Unable to resolve host") even though the network works.
 *
 * Order: system DNS (retry) → DNS-over-HTTPS via 1.1.1.1 → static A fallback.
 */
object TapworthyDns : Dns {
  private val staticFallback = mapOf(
    "api.tapworthy.in" to listOf("130.210.34.20"),
  )

  /** Bootstrap client talks to Cloudflare by IP so lookup cannot recurse into this Dns. */
  private val bootstrapDns = object : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
      return if (hostname == "1.1.1.1" || hostname == "one.one.one.one") {
        listOf(InetAddress.getByName("1.1.1.1"))
      } else {
        Dns.SYSTEM.lookup(hostname)
      }
    }
  }

  private val dohClient: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .dns(bootstrapDns)
      .connectTimeout(4, TimeUnit.SECONDS)
      .readTimeout(4, TimeUnit.SECONDS)
      .hostnameVerifier { hostname, _ ->
        hostname == "1.1.1.1" || hostname == "cloudflare-dns.com" || hostname == "one.one.one.one"
      }
      .build()
  }

  override fun lookup(hostname: String): List<InetAddress> {
    var last: UnknownHostException? = null
    repeat(2) { attempt ->
      try {
        val resolved = Dns.SYSTEM.lookup(hostname)
        if (resolved.isNotEmpty()) return resolved
      } catch (e: UnknownHostException) {
        last = e
        if (attempt == 0) {
          try {
            Thread.sleep(120)
          } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
          }
        }
      }
    }

    try {
      val viaDoh = lookupViaCloudflareDoh(hostname)
      if (viaDoh.isNotEmpty()) return viaDoh
    } catch (_: Exception) {
      /* fall through */
    }

    val ips = staticFallback[hostname.lowercase()]
    if (!ips.isNullOrEmpty()) {
      return ips.map { InetAddress.getByName(it) }
    }

    throw last ?: UnknownHostException(hostname)
  }

  private fun lookupViaCloudflareDoh(hostname: String): List<InetAddress> {
    val url = "https://1.1.1.1/dns-query".toHttpUrl()
      .newBuilder()
      .addQueryParameter("name", hostname)
      .addQueryParameter("type", "A")
      .build()
    val req = Request.Builder()
      .url(url)
      .header("Accept", "application/dns-json")
      .header("Host", "cloudflare-dns.com")
      .get()
      .build()
    dohClient.newCall(req).execute().use { resp ->
      if (!resp.isSuccessful) return emptyList()
      val body = resp.body?.string().orEmpty()
      if (body.isEmpty()) return emptyList()
      val answers = JSONObject(body).optJSONArray("Answer") ?: return emptyList()
      val out = ArrayList<InetAddress>(answers.length())
      for (i in 0 until answers.length()) {
        val row = answers.optJSONObject(i) ?: continue
        if (row.optInt("type") != 1) continue
        val data = row.optString("data").trim()
        if (data.isEmpty()) continue
        runCatching { out.add(InetAddress.getByName(data)) }
      }
      return out
    }
  }
}
