package `in`.tapworthy.supercoin.data

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

class Prefs(context: Context) {
  private val sp = context.getSharedPreferences("tapworthy", Context.MODE_PRIVATE)

  var onboarded: Boolean
    get() = sp.getBoolean(KEY_ONBOARD, false)
    set(value) = sp.edit().putBoolean(KEY_ONBOARD, value).apply()

  var autoBuyEnabled: Boolean
    get() = sp.getBoolean(KEY_AUTO, false)
    set(value) = sp.edit().putBoolean(KEY_AUTO, value).apply()

  var lastEventId: Long
    get() = sp.getLong(KEY_CURSOR, 0L)
    set(value) = sp.edit().putLong(KEY_CURSOR, value).apply()

  var cardNumber: String
    get() = sp.getString(KEY_CARD_NUMBER, "")?.trim().orEmpty()
    set(value) {
      // commit() so card survives immediate process death after typing.
      sp.edit().putString(KEY_CARD_NUMBER, value.trim()).commit()
    }

  var cardExpiry: String
    get() = sp.getString(KEY_CARD_EXPIRY, "")?.trim().orEmpty()
    set(value) {
      sp.edit().putString(KEY_CARD_EXPIRY, value.trim()).commit()
    }

  var cardCvv: String
    get() = sp.getString(KEY_CARD_CVV, "")?.trim().orEmpty()
    set(value) {
      sp.edit().putString(KEY_CARD_CVV, value.trim()).commit()
    }

  /** Force disk write for card fields (e.g. Activity.onPause). */
  fun flushCardToDisk() {
    sp.edit()
      .putString(KEY_CARD_NUMBER, cardNumber)
      .putString(KEY_CARD_EXPIRY, cardExpiry)
      .putString(KEY_CARD_CVV, cardCvv)
      .commit()
  }

  var notifyEnabled: Boolean
    get() = sp.getBoolean(KEY_NOTIFY, true)
    set(value) = sp.edit().putBoolean(KEY_NOTIFY, value).apply()

  /** When true, bridge applies SuperCoin (CNC) NEP offer before cart/checkout. Default off. */
  var applyOffersEnabled: Boolean
    get() = sp.getBoolean(KEY_APPLY_OFFERS, false)
    set(value) = sp.edit().putBoolean(KEY_APPLY_OFFERS, value).apply()

  /**
   * Test-only: skip live SuperCoin banner gate (>50% on this Flipkart login).
   * Default off = require banner before cart/order. On = buy even without offer.
   */
  var skipScBannerCheck: Boolean
    get() = sp.getBoolean(KEY_SKIP_SC_BANNER, false)
    set(value) = sp.edit().putBoolean(KEY_SKIP_SC_BANNER, value).apply()

  /**
   * Preferred Flipkart payment rail at checkout: `card` | `cod`.
   * Card keeps API Pay → OTP when a card is saved; COD opens `/payments` and auto-selects.
   * Legacy stored values (e.g. `upi`) normalize to `card` and are rewritten once.
   */
  var paymentMethod: String
    get() {
      val raw = sp.getString(KEY_PAY_METHOD, "card")
      val normalized = normalizePaymentMethod(raw)
      if (raw != null && raw != normalized) {
        sp.edit().putString(KEY_PAY_METHOD, normalized).apply()
      }
      return normalized
    }
    set(value) = sp.edit().putString(KEY_PAY_METHOD, normalizePaymentMethod(value)).apply()

  var pauseUntil: Long
    get() = sp.getLong(KEY_PAUSE, 0L)
    set(value) = sp.edit().putLong(KEY_PAUSE, value).apply()

  var uiTab: String
    get() = sp.getString(KEY_TAB, "listen") ?: "listen"
    set(value) = sp.edit().putString(KEY_TAB, value).apply()

  /** Home Auto checkout controls; default collapsed. */
  var panelExpanded: Boolean
    get() = sp.getBoolean(KEY_PANEL, false)
    set(value) = sp.edit().putBoolean(KEY_PANEL, value).apply()

  /** Empty = watch none (safe default). */
  fun watchedPids(): Set<String> {
    val raw = sp.getString(KEY_WATCHES, "")?.trim().orEmpty()
    if (raw.isEmpty()) return emptySet()
    return raw.split(',')
      .map { it.trim().uppercase() }
      .filter { it.matches(Regex("^[A-Z0-9]{16}$")) }
      .toSet()
  }

  fun setWatchedPids(pids: Set<String>) {
    val clean = pids.map { it.trim().uppercase() }.filter { it.matches(Regex("^[A-Z0-9]{16}$")) }.toSortedSet()
    sp.edit().putString(KEY_WATCHES, clean.joinToString(",")).apply()
  }

  fun toggleWatch(pid: String): Set<String> {
    val id = pid.trim().uppercase()
    val next = watchedPids().toMutableSet()
    if (!next.add(id)) next.remove(id)
    setWatchedPids(next)
    return next
  }

  fun savedCardJsonOrNull(): String? {
    val number = cardNumber.filter { it.isDigit() }
    val expiryDigits = cardExpiry.filter { it.isDigit() }
    val cvv = cardCvv.filter { it.isDigit() }
    if (number.isBlank() || expiryDigits.length < 4 || cvv.isBlank()) return null
    val expiry = expiryDigits.substring(0, 2) + "/" + expiryDigits.substring(2, 4)
    return JSONObject()
      .put("number", number)
      .put("expiry", expiry)
      .put("cvv", cvv)
      .toString()
  }

  fun hasCard(): Boolean {
    val number = cardNumber.filter { it.isDigit() }
    val expiryDigits = cardExpiry.filter { it.isDigit() }
    val cvv = cardCvv.filter { it.isDigit() }
    return number.isNotBlank() && expiryDigits.length >= 4 && cvv.isNotBlank()
  }

  fun isPaused(): Boolean = pauseUntil > System.currentTimeMillis()

  fun whyNotLog(): List<WhyNotRow> {
    val raw = sp.getString(KEY_WHY, "[]") ?: "[]"
    return try {
      val arr = JSONArray(raw)
      buildList {
        for (i in 0 until minOf(arr.length(), 5)) {
          val o = arr.optJSONObject(i) ?: continue
          add(
            WhyNotRow(
              at = o.optLong("at"),
              reason = o.optString("reason"),
              title = o.optString("title"),
              productId = o.optString("productId"),
            ),
          )
        }
      }
    } catch (_: Exception) {
      emptyList()
    }
  }

  fun pushWhyNot(reason: String, title: String = "", productId: String = "") {
    val row = JSONObject()
      .put("at", System.currentTimeMillis())
      .put("reason", reason)
      .put("title", title)
      .put("productId", productId)
    val prev = whyNotLog()
    val arr = JSONArray()
    arr.put(row)
    prev.take(4).forEach {
      arr.put(
        JSONObject()
          .put("at", it.at)
          .put("reason", it.reason)
          .put("title", it.title)
          .put("productId", it.productId),
      )
    }
    sp.edit().putString(KEY_WHY, arr.toString()).apply()
  }

  fun lastEvent(): LastEvent? {
    val raw = sp.getString(KEY_LAST_EVENT, null) ?: return null
    return try {
      val o = JSONObject(raw)
      LastEvent(
        at = o.optLong("at"),
        title = o.optString("title"),
        productId = o.optString("productId"),
        outcome = o.optString("outcome"),
      )
    } catch (_: Exception) {
      null
    }
  }

  fun setLastEvent(event: LastEvent) {
    val o = JSONObject()
      .put("at", event.at)
      .put("title", event.title)
      .put("productId", event.productId)
      .put("outcome", event.outcome)
    sp.edit().putString(KEY_LAST_EVENT, o.toString()).apply()
  }

  data class WhyNotRow(
    val at: Long,
    val reason: String,
    val title: String,
    val productId: String,
  )

  data class LastEvent(
    val at: Long,
    val title: String,
    val productId: String,
    val outcome: String,
  )

  companion object {
    private const val KEY_ONBOARD = "onboarded_v1"
    private const val KEY_AUTO = "auto_buy"
    private const val KEY_CURSOR = "auto_buy_cursor"
    private const val KEY_CARD_NUMBER = "card_number"
    private const val KEY_CARD_EXPIRY = "card_expiry"
    private const val KEY_CARD_CVV = "card_cvv"
    private const val KEY_PAY_METHOD = "payment_method"
    private const val KEY_WATCHES = "my_watches"
    private const val KEY_NOTIFY = "notify_enabled"
    private const val KEY_APPLY_OFFERS = "apply_offers_enabled"
    private const val KEY_SKIP_SC_BANNER = "skip_sc_banner_check"
    private const val KEY_PAUSE = "pause_until"
    private const val KEY_TAB = "ui_tab"
    private const val KEY_PANEL = "home_panel_expanded"
    private const val KEY_WHY = "why_not_log"
    private const val KEY_LAST_EVENT = "last_event"

    fun normalizePaymentMethod(raw: String?): String {
      return when (raw?.trim()?.lowercase()) {
        "cod", "cash", "cash_on_delivery" -> "cod"
        else -> "card" // includes legacy "upi"
      }
    }
  }
}
