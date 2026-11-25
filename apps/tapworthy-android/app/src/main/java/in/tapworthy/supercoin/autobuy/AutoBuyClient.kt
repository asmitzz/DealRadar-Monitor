package `in`.tapworthy.supercoin.autobuy

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import okhttp3.Request
import java.util.concurrent.TimeUnit

@Serializable
data class AutoBuyEvent(
  val id: Long? = null,
  val type: String? = null,
  val action: String? = null,
  @SerialName("productId") val productId: String? = null,
  @SerialName("product_id") val productIdSnake: String? = null,
  val label: String? = null,
  val title: String? = null,
  @SerialName("buyUrl") val buyUrl: String? = null,
  @SerialName("buy_url") val buyUrlSnake: String? = null,
  @SerialName("listingId") val listingId: String? = null,
  @SerialName("createdAt") val createdAt: String? = null,
  @SerialName("created_at") val createdAtSnake: String? = null,
) {
  fun pid(): String = (productId ?: productIdSnake).orEmpty().trim().uppercase()
  fun url(): String = (buyUrl ?: buyUrlSnake).orEmpty().trim()
  fun displayTitle(): String = (label ?: title).orEmpty().trim().ifBlank { pid() }
  fun isCancel(): Boolean =
    type.equals("cancel", true) || action.equals("cancel", true)

  fun createdAtMs(): Long? {
    val raw = (createdAt ?: createdAtSnake).orEmpty().trim()
    if (raw.isEmpty()) return null
    return runCatching {
      java.time.Instant.parse(raw).toEpochMilli()
    }.getOrNull()
  }

  fun ageMs(now: Long = System.currentTimeMillis()): Long {
    val at = createdAtMs() ?: return 0L
    return (now - at).coerceAtLeast(0L)
  }

  fun isStale(freshMs: Long = FRESH_MS, now: Long = System.currentTimeMillis()): Boolean =
    ageMs(now) > freshMs

  companion object {
    /** Match extension: ignore backlog older than 2 minutes. */
    const val FRESH_MS = 2L * 60L * 1000L
  }
}

@Serializable
data class AutoBuyResponse(
  val events: List<AutoBuyEvent> = emptyList(),
)

@Serializable
data class CatalogueWatch(
  @SerialName("productId") val productId: String? = null,
  val label: String? = null,
  val title: String? = null,
  @SerialName("scanNotify") val scanNotify: Boolean? = null,
  @SerialName("inStock") val inStock: Boolean? = null,
) {
  fun pid(): String = productId.orEmpty().trim().uppercase()
  fun displayTitle(): String = (title ?: label).orEmpty().trim().ifBlank { pid() }
}

@Serializable
data class CatalogueResponse(
  /** Live catalogue API returns `matches`; keep `watches` for older shapes. */
  val matches: List<CatalogueWatch> = emptyList(),
  val watches: List<CatalogueWatch> = emptyList(),
) {
  fun items(): List<CatalogueWatch> = matches.ifEmpty { watches }
}

class AutoBuyClient(
  private val baseUrl: String = "https://api.tapworthy.in",
) {
  private val http = OkHttpClient.Builder()
    .dns(TapworthyDns)
    .retryOnConnectionFailure(true)
    .connectTimeout(12, TimeUnit.SECONDS)
    .readTimeout(12, TimeUnit.SECONDS)
    .build()

  private val json = Json {
    ignoreUnknownKeys = true
    isLenient = true
  }

  suspend fun poll(afterId: Long): List<AutoBuyEvent> = withContext(Dispatchers.IO) {
    val url = "$baseUrl/auto-buy?after=$afterId"
    val req = Request.Builder()
      .url(url)
      .header("Accept", "application/json")
      .get()
      .build()
    http.newCall(req).execute().use { resp ->
      if (!resp.isSuccessful) error("auto-buy HTTP ${resp.code}")
      val body = resp.body?.string().orEmpty()
      json.decodeFromString(AutoBuyResponse.serializer(), body).events
    }
  }

  suspend fun catalogue(): List<CatalogueWatch> = withContext(Dispatchers.IO) {
    val url = "$baseUrl/catalogue"
    val req = Request.Builder()
      .url(url)
      .header("Accept", "application/json")
      .get()
      .build()
    http.newCall(req).execute().use { resp ->
      if (!resp.isSuccessful) error("catalogue HTTP ${resp.code}")
      val body = resp.body?.string().orEmpty()
      json.decodeFromString(CatalogueResponse.serializer(), body).items()
        .filter { it.pid().matches(Regex("^[A-Z0-9]{16}$")) }
        // Show full SuperCoin catalogue; Auto checkout still only fires for picked deals.
        .sortedBy { it.displayTitle().lowercase() }
    }
  }
}
