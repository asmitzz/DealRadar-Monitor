package `in`.tapworthy.supercoin.ui

import android.app.Application
import android.util.Log
import android.webkit.CookieManager
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import `in`.tapworthy.supercoin.autobuy.AutoBuyClient
import `in`.tapworthy.supercoin.autobuy.AutoBuyEvent
import `in`.tapworthy.supercoin.autobuy.CatalogueWatch
import `in`.tapworthy.supercoin.data.Prefs
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

private const val BUY_TAG = "TapworthyBuy"

enum class AppTab { Home, Flipkart, Deals, Card, Help }
enum class CheckoutStage {
  Idle, Alert, Offer, Checkout, Payment, Otp, Failed, Cancelled
}

data class WatchRow(
  val productId: String,
  val title: String,
  val selected: Boolean,
)

data class ShellUiState(
  val onboarded: Boolean = false,
  /** Replay tips from header Tutorial — does not reset first-run flag until dismissed. */
  val showTutorial: Boolean = false,
  val onboardStep: Int = 0,
  val autoBuyEnabled: Boolean = false,
  val cardNumber: String = "",
  val cardExpiry: String = "",
  val cardCvv: String = "",
  val hasCard: Boolean = false,
  /** Preferred Flipkart rail: card | cod */
  val paymentMethod: String = "card",
  val notifyEnabled: Boolean = true,
  /** Home preference: apply SuperCoin CNC offer before cart. Default off. */
  val applyOffersEnabled: Boolean = false,
  /** COD test: skip SuperCoin banner / offer page-fetch before cart. Default off. */
  val skipScBannerCheck: Boolean = false,
  val paused: Boolean = false,
  val pauseLabel: String = "",
  val tab: AppTab = AppTab.Home,
  val stage: CheckoutStage = CheckoutStage.Idle,
  val stageDetail: String = "",
  val status: String = "Open Flipkart below to get started.",
  val pageTitle: String = "Flipkart",
  val pageUrl: String = START_URL,
  val flipkartSignedIn: Boolean = false,
  val bridgeReady: Boolean = false,
  val watchingSummary: String = "No deals picked yet",
  /** Total picked deals (not filtered by search). */
  val selectedDealCount: Int = 0,
  val watches: List<WatchRow> = emptyList(),
  val watchSearch: String = "",
  val catalogueLoading: Boolean = false,
  val catalogueError: String? = null,
  val lastEventTitle: String? = null,
  val lastEventOutcome: String? = null,
  val whyNot: List<Prefs.WhyNotRow> = emptyList(),
  val panelExpanded: Boolean = false,
) {
  companion object {
    const val START_URL = "https://www.flipkart.com/"
  }
}

sealed interface WebCommand {
  data class LoadUrl(val url: String) : WebCommand
  data class EvalJs(val js: String) : WebCommand
  data object InjectBridge : WebCommand
  data object Reload : WebCommand
}

class AppViewModel(app: Application) : AndroidViewModel(app) {
  private val prefs = Prefs(app)
  private val client = AutoBuyClient()
  private var catalogueCache: List<CatalogueWatch> = emptyList()

  private val _ui = MutableStateFlow(initialState())
  val ui: StateFlow<ShellUiState> = _ui.asStateFlow()

  private val _commands = MutableSharedFlow<WebCommand>(extraBufferCapacity = 8)
  val commands: SharedFlow<WebCommand> = _commands.asSharedFlow()

  fun savedCardJson(): String? = prefs.savedCardJsonOrNull()

  fun paymentMethod(): String = prefs.paymentMethod

  /** Called from Activity.onPause so card fields hit disk before process death. */
  fun persistSensitivePrefs() {
    prefs.flushCardToDisk()
  }

  private var pollJob: Job? = null

  /** Survives affiliate short-link redirects (sessionStorage cannot — different origin). */
  private data class PendingBuy(
    val productId: String,
    val listingId: String,
    val buyUrl: String,
    val title: String,
    val at: Long = System.currentTimeMillis(),
  )

  @Volatile
  private var pendingBuy: PendingBuy? = null

  @Volatile
  private var pendingResumeInFlight: Boolean = false

  /** True after start_buy_ack / Applying — block re-arm on extra onPageFinished. */
  @Volatile
  private var buyAcked: Boolean = false

  init {
    AlertNotifier.ensureChannel(getApplication())
    if (prefs.autoBuyEnabled && !prefs.isPaused()) startPolling()
    refreshCatalogue()
  }

  private fun initialState(): ShellUiState {
    val last = prefs.lastEvent()
    return ShellUiState(
      onboarded = prefs.onboarded,
      autoBuyEnabled = prefs.autoBuyEnabled,
      // Digits-only in state; UI VisualTransformation adds spaces / slash (cursor-safe).
      cardNumber = prefs.cardNumber.filter { it.isDigit() }.take(19),
      cardExpiry = prefs.cardExpiry.filter { it.isDigit() }.take(4),
      cardCvv = prefs.cardCvv.filter { it.isDigit() }.take(4),
      hasCard = prefs.hasCard(),
      paymentMethod = prefs.paymentMethod,
      notifyEnabled = prefs.notifyEnabled,
      applyOffersEnabled = prefs.applyOffersEnabled,
      skipScBannerCheck = prefs.skipScBannerCheck,
      paused = prefs.isPaused(),
      pauseLabel = pauseLabel(),
      tab = when (prefs.uiTab) {
        "flipkart", "fk", "browse" -> AppTab.Flipkart
        "deals" -> AppTab.Deals
        "help" -> AppTab.Help
        // Legacy "card" tab merged into Home.
        else -> AppTab.Home
      },
      watchingSummary = watchingSummaryText(),
      selectedDealCount = prefs.watchedPids().size,
      whyNot = prefs.whyNotLog(),
      lastEventTitle = last?.title,
      lastEventOutcome = last?.outcome,
      panelExpanded = prefs.panelExpanded,
      flipkartSignedIn = detectFlipkartSignedIn(),
      status = idleGuidanceText(detectFlipkartSignedIn()),
    )
  }

  private fun watchingSummaryText(): String {
    val n = prefs.watchedPids().size
    return when {
      prefs.isPaused() -> pauseLabel()
      !prefs.autoBuyEnabled -> "Auto checkout is off"
      n == 0 -> "No deals picked — open My deals"
      else -> "Watching $n deal${if (n == 1) "" else "s"}"
    }
  }

  /** Next-step line when not mid-checkout. */
  private fun idleGuidanceText(signedIn: Boolean): String {
    val n = prefs.watchedPids().size
    return when {
      prefs.isPaused() -> pauseLabel()
      prefs.autoBuyEnabled -> watchingSummaryText()
      !signedIn -> "Open Flipkart tab, sign in, then turn Auto checkout on."
      n == 0 -> "Signed in · pick deals in My deals, then turn Auto checkout on."
      else -> "Signed in · $n deal${if (n == 1) "" else "s"} ready — turn Auto checkout on."
    }
  }

  private fun detectFlipkartSignedIn(pageUrl: String? = null): Boolean {
    val cookies = runCatching {
      CookieManager.getInstance().getCookie("https://www.flipkart.com").orEmpty()
    }.getOrDefault("")
    if (cookies.isBlank()) return false
    // Flipkart sets session cookies when logged in (value must be non-trivial).
    val cookieHit = cookies.split(';').any { part ->
      val p = part.trim()
      val eq = p.indexOf('=')
      if (eq <= 0) return@any false
      val name = p.substring(0, eq)
      val value = p.substring(eq + 1).trim()
      value.length >= 8 && name in FLIPKART_SESSION_COOKIES
    }
    if (cookieHit) return true
    // Fallback: account URLs usually mean a session exists.
    val url = pageUrl.orEmpty().lowercase()
    return url.contains("/account") || url.contains("www.flipkart.com/rv/")
  }

  private fun pauseLabel(): String {
    if (!prefs.isPaused()) return ""
    val mins = ((prefs.pauseUntil - System.currentTimeMillis()) / 60000L).coerceAtLeast(1)
    return "Paused for ${mins} min"
  }

  private fun setStage(stage: CheckoutStage, detail: String = "") {
    _ui.update {
      it.copy(
        stage = stage,
        stageDetail = detail,
        watchingSummary = watchingSummaryText(),
        paused = prefs.isPaused(),
        pauseLabel = pauseLabel(),
      )
    }
  }

  fun setPanelExpanded(expanded: Boolean) {
    prefs.panelExpanded = expanded
    _ui.update { it.copy(panelExpanded = expanded) }
  }

  fun toggleHomeControls() {
    setPanelExpanded(!_ui.value.panelExpanded)
  }

  fun setTab(tab: AppTab) {
    val resolved = if (tab == AppTab.Card) AppTab.Home else tab
    prefs.uiTab = when (resolved) {
      AppTab.Flipkart -> "flipkart"
      AppTab.Deals -> "deals"
      AppTab.Help -> "help"
      else -> "home"
    }
    _ui.update { it.copy(tab = resolved) }
  }

  /** Show Flipkart WebView — only when we actually need the user on that surface. */
  private fun showFlipkartForCheckout() {
    prefs.uiTab = "flipkart"
    _ui.update { it.copy(tab = AppTab.Flipkart, panelExpanded = true) }
  }

  private fun isFlipkartPaymentsUrl(url: String?): Boolean {
    val u = url.orEmpty().lowercase()
    return u.contains("pay.flipkart.com") && u.contains("/payments")
  }

  fun setCardNumber(value: String) {
    val digits = value.filter { it.isDigit() }.take(19)
    prefs.cardNumber = digits
    _ui.update { it.copy(cardNumber = digits, hasCard = prefs.hasCard()) }
  }

  fun setCardExpiry(value: String) {
    val digits = value.filter { it.isDigit() }.take(4)
    prefs.cardExpiry = digits
    _ui.update { it.copy(cardExpiry = digits, hasCard = prefs.hasCard()) }
  }

  fun setCardCvv(value: String) {
    val digits = value.filter { it.isDigit() }.take(4)
    prefs.cardCvv = digits
    _ui.update { it.copy(cardCvv = digits, hasCard = prefs.hasCard()) }
  }

  fun setPaymentMethod(method: String) {
    prefs.paymentMethod = method
    _ui.update { it.copy(paymentMethod = prefs.paymentMethod) }
  }

  fun setNotifyEnabled(enabled: Boolean) {
    prefs.notifyEnabled = enabled
    _ui.update { it.copy(notifyEnabled = enabled) }
    if (enabled) {
      AlertNotifier.ensureChannel(getApplication())
    }
  }

  fun setApplyOffersEnabled(enabled: Boolean) {
    prefs.applyOffersEnabled = enabled
    _ui.update { it.copy(applyOffersEnabled = enabled) }
  }

  fun setSkipScBannerCheck(enabled: Boolean) {
    prefs.skipScBannerCheck = enabled
    _ui.update { it.copy(skipScBannerCheck = enabled) }
  }

  fun setAutoBuyEnabled(enabled: Boolean) {
    prefs.autoBuyEnabled = enabled
    _ui.update {
      it.copy(
        autoBuyEnabled = enabled,
        watchingSummary = watchingSummaryText(),
        status = if (enabled) watchingSummaryText() else idleGuidanceText(_ui.value.flipkartSignedIn),
      )
    }
    if (enabled && !prefs.isPaused()) startPolling() else {
      pollJob?.cancel()
      pollJob = null
    }
  }

  fun togglePause() {
    if (prefs.isPaused()) {
      prefs.pauseUntil = 0L
      _ui.update {
        it.copy(
          paused = false,
          pauseLabel = "",
          watchingSummary = watchingSummaryText(),
          status = watchingSummaryText(),
        )
      }
      if (prefs.autoBuyEnabled) startPolling()
    } else {
      prefs.pauseUntil = System.currentTimeMillis() + 60L * 60L * 1000L
      pollJob?.cancel()
      pollJob = null
      _ui.update {
        it.copy(
          paused = true,
          pauseLabel = pauseLabel(),
          watchingSummary = pauseLabel(),
          status = "Paused for 1 hour. Your deals stay saved.",
        )
      }
    }
  }

  fun setWatchSearch(query: String) {
    // Update search + filter in one write so Compose always sees matching text + list.
    val selected = prefs.watchedPids()
    val q = query.trim().lowercase()
    val rows = catalogueCache
      .map {
        WatchRow(
          productId = it.pid(),
          title = it.displayTitle(),
          selected = selected.contains(it.pid()),
        )
      }
      .filter {
        q.isEmpty()
          || it.title.lowercase().contains(q)
          || it.productId.lowercase().contains(q)
      }
      .sortedWith(compareByDescending<WatchRow> { it.selected }.thenBy { it.title.lowercase() })
    _ui.update {
      it.copy(
        watchSearch = query,
        watches = rows,
        selectedDealCount = selected.size,
        watchingSummary = watchingSummaryText(),
      )
    }
  }

  fun toggleWatch(productId: String) {
    prefs.toggleWatch(productId)
    publishWatches()
    _ui.update {
      it.copy(
        watchingSummary = watchingSummaryText(),
        status = watchingSummaryText(),
      )
    }
  }

  fun clearWatches() {
    prefs.setWatchedPids(emptySet())
    publishWatches()
    _ui.update { it.copy(watchingSummary = watchingSummaryText(), status = watchingSummaryText()) }
  }

  fun watchAllVisible() {
    val q = _ui.value.watchSearch.trim().lowercase()
    val selected = prefs.watchedPids().toMutableSet()
    catalogueCache.forEach { w ->
      val title = w.displayTitle().lowercase()
      if (q.isEmpty() || title.contains(q) || w.pid().lowercase().contains(q)) {
        selected.add(w.pid())
      }
    }
    prefs.setWatchedPids(selected)
    publishWatches()
    _ui.update { it.copy(watchingSummary = watchingSummaryText(), status = watchingSummaryText()) }
  }

  fun refreshCatalogue() {
    viewModelScope.launch {
      _ui.update { it.copy(catalogueLoading = true, catalogueError = null) }
      try {
        catalogueCache = client.catalogue()
        publishWatches()
        _ui.update { it.copy(catalogueLoading = false) }
      } catch (e: Exception) {
        _ui.update {
          it.copy(
            catalogueLoading = false,
            catalogueError = friendlyNetworkError(e, "Could not load deals"),
          )
        }
      }
    }
  }

  /** User-facing network errors — never show raw DNS / OkHttp exceptions. */
  private fun friendlyNetworkError(error: Throwable, fallback: String): String {
    val raw = (error.message ?: error.toString()).lowercase()
    return when {
      raw.contains("unable to resolve host") ||
        raw.contains("no address associated") ||
        raw.contains("unknownhost") ->
        "Can’t reach Tapworthy servers on this network. Check Wi‑Fi / mobile data, or try mobile data instead of Wi‑Fi."
      raw.contains("timeout") || raw.contains("timed out") ->
        "Network is slow — retrying…"
      raw.contains("failed to connect") || raw.contains("connection") ->
        "No connection to Tapworthy right now — retrying…"
      else -> fallback
    }
  }

  private fun publishWatches() {
    val selected = prefs.watchedPids()
    val q = _ui.value.watchSearch.trim().lowercase()
    val rows = catalogueCache
      .map {
        WatchRow(
          productId = it.pid(),
          title = it.displayTitle(),
          selected = selected.contains(it.pid()),
        )
      }
      .filter {
        q.isEmpty()
          || it.title.lowercase().contains(q)
          || it.productId.lowercase().contains(q)
      }
      .sortedWith(compareByDescending<WatchRow> { it.selected }.thenBy { it.title.lowercase() })
    _ui.update {
      it.copy(
        watches = rows,
        selectedDealCount = selected.size,
        watchingSummary = watchingSummaryText(),
        whyNot = prefs.whyNotLog(),
      )
    }
  }

  fun openHome() {
    setTab(AppTab.Flipkart)
    viewModelScope.launch {
      _commands.emit(WebCommand.LoadUrl(ShellUiState.START_URL))
    }
  }

  /** Flipkart tab pull-to-refresh → reload current page (not home). */
  fun pullRefreshFlipkartPage() {
    pendingBuy = null
    pendingResumeInFlight = false
    setStage(CheckoutStage.Idle, "")
    _ui.update { it.copy(status = "Refreshing page…") }
    viewModelScope.launch {
      _commands.emit(WebCommand.Reload)
    }
  }

  fun openUrl(url: String) {
    val clean = url.trim()
    if (clean.isEmpty()) return
    viewModelScope.launch {
      _commands.emit(WebCommand.LoadUrl(clean))
    }
  }

  fun onPage(title: String?, url: String?, bridgeReady: Boolean? = null) {
    val nextUrl = url?.takeIf { u -> u.isNotBlank() } ?: _ui.value.pageUrl
    val signedIn = detectFlipkartSignedIn(nextUrl)
    val stage = _ui.value.stage
    val idle = stage == CheckoutStage.Idle || stage == CheckoutStage.Cancelled || stage == CheckoutStage.Failed
    if (bridgeReady == false) {
      // New navigation — allow a fresh resume after the next inject.
      pendingResumeInFlight = false
    }
    _ui.update {
      it.copy(
        pageTitle = title?.takeIf { t -> t.isNotBlank() } ?: "Flipkart",
        pageUrl = nextUrl,
        flipkartSignedIn = signedIn,
        bridgeReady = bridgeReady ?: it.bridgeReady,
        status = if (idle) idleGuidanceText(signedIn) else it.status,
        watchingSummary = watchingSummaryText(),
      )
    }
    // Do not resume here — wait for bridge inject (otherwise startBuy no-ops and we look stuck).
  }

  fun onBridgeMessage(raw: String) {
    val type = Regex(""""type"\s*:\s*"([^"]+)"""").find(raw)?.groupValues?.getOrNull(1)
    val message = Regex(""""message"\s*:\s*"([^"]*)"""").find(raw)?.groupValues?.getOrNull(1)
    val error = Regex(""""error"\s*:\s*"([^"]*)"""").find(raw)?.groupValues?.getOrNull(1)
    when (type) {
      "bridge_ready", "ready" -> {
        // onBridgeInjected already resumes — avoid double startBuy race.
        _ui.update { it.copy(bridgeReady = true) }
      }
      "start_buy_ack" -> {
        // Keep pendingBuy until checkout_result so a busy overlap can't orphan the alert.
        Log.i(BUY_TAG, "start_buy_ack")
        buyAcked = true
        pendingResumeInFlight = false
        showFlipkartForCheckout()
        setStage(CheckoutStage.Offer, "Getting your deal ready…")
        _ui.update { it.copy(status = "Getting your deal ready…") }
      }
      "navigate" -> {
        val navUrl = Regex(""""url"\s*:\s*"([^"]+)"""").find(raw)?.groupValues?.getOrNull(1)
          ?.replace("\\u0026", "&")
          ?.replace("\\/", "/")
          ?.trim()
          .orEmpty()
        if (navUrl.startsWith("http")) {
          Log.i(BUY_TAG, "navigate ${navUrl.take(100)}")
          showFlipkartForCheckout()
          if (isFlipkartPaymentsUrl(navUrl) || navUrl.contains("/payments", ignoreCase = true)) {
            setStage(CheckoutStage.Payment, "Almost there!")
            _ui.update { it.copy(status = "Almost there!") }
          }
          viewModelScope.launch {
            _commands.emit(WebCommand.LoadUrl(navUrl))
          }
        } else {
          Log.i(BUY_TAG, "navigate ignored (bad url) raw=${raw.take(120)}")
        }
      }
      "status" -> {
        if (!message.isNullOrBlank()) {
          Log.i(BUY_TAG, "status $message")
          // Bridge is alive — don't let EvalJs watchdog re-fire startBuy.
          if (
            message.contains("Applying", true) ||
            message.contains("Checking offers", true) ||
            message.contains("Getting your deal ready", true) ||
            message.contains("Almost there", true)
          ) {
            buyAcked = true
          }
          pendingResumeInFlight = false
          when {
            message.contains("Checking offers", true) ||
              message.contains("Applying discounts", true) ||
              message.contains("offer", true) ||
              message.contains("SuperCoin", true) ||
              message.contains("Applying", true) ->
              setStage(CheckoutStage.Offer, message)
            message.contains("Almost there", true) ||
              message.contains("Confirming your order", true) ||
              message.contains("Order confirmed", true) ||
              message.contains("Cash on Delivery", true) ->
              setStage(CheckoutStage.Payment, message)
            message.contains("Getting your deal ready", true) ||
              message.contains("Preparing", true) ->
              setStage(CheckoutStage.Checkout, message)
            else -> Unit
          }
          _ui.update { it.copy(status = message) }
        }
      }
      "checkout_result" -> {
        pendingResumeInFlight = false
        val ok = raw.contains("\"ok\":true") || raw.contains("\"ok\": true")
        val retryable = raw.contains("\"retryable\":true") || error.equals("busy", true)
        // Real https payments URL only — ignore "paymentsUrl":null substring matches.
        val paymentsUrl = Regex(""""paymentsUrl"\s*:\s*"(https?://[^"]+)"""")
          .find(raw)
          ?.groupValues
          ?.getOrNull(1)
          .orEmpty()
        val openedPay = paymentsUrl.contains("/payments", ignoreCase = true) &&
          (paymentsUrl.contains("pay.flipkart.com", ignoreCase = true) ||
            paymentsUrl.contains("token=", ignoreCase = true))
        if (ok) {
          pendingBuy = null
          // Keep acked while payments load so a late PDP onPageFinished can't re-arm.
          buyAcked = openedPay
          showFlipkartForCheckout()
          if (openedPay) {
            setStage(CheckoutStage.Payment, "Almost there!")
            rememberEvent(
              _ui.value.lastEventTitle ?: "Deal",
              "",
              "Opened Flipkart payments",
            )
            _ui.update {
              it.copy(
                status = message?.takeIf { m -> m.isNotBlank() } ?: "Almost there!",
              )
            }
          } else {
            val otp = raw.contains("\"otp\":true") || raw.contains("\"otp\": true")
            buyAcked = false
            if (otp) {
              setStage(CheckoutStage.Payment, "Almost there!")
              rememberEvent(
                _ui.value.lastEventTitle ?: "Deal",
                "",
                "Card Pay → bank OTP",
              )
            } else {
              setStage(CheckoutStage.Checkout, "Almost there!")
              rememberEvent(
                _ui.value.lastEventTitle ?: "Deal",
                "",
                "Checkout ready",
              )
            }
            _ui.update {
              it.copy(
                status = message?.takeIf { m -> m.isNotBlank() } ?: "Almost there!",
              )
            }
          }
        } else if (retryable) {
          // Overlap / bridge not ready — don't start a second buy; primary or next inject wins.
          Log.i(BUY_TAG, "checkout_result retryable error=$error")
          _ui.update { it.copy(status = message ?: "Getting your deal ready…") }
        } else {
          buyAcked = false
          pendingBuy = null
          val friendlyFail = when {
            error.equals("no_banner", true) -> "No SuperCoin offer on this account"
            error.equals("notify_me", true) -> "Not available right now"
            !message.isNullOrBlank() -> message
            else -> "Couldn’t prepare your deal"
          }
          setStage(CheckoutStage.Failed, friendlyFail)
          prefs.pushWhyNot(friendlyFail, _ui.value.lastEventTitle.orEmpty())
          _ui.update {
            it.copy(
              status = friendlyFail,
              whyNot = prefs.whyNotLog(),
            )
          }
        }
      }
      "cod_result" -> {
        // Step 8 — COD rail open (place/cancel comes next).
        Log.i(BUY_TAG, "cod_result ok=${raw.contains("\"ok\":true")} err=$error")
        val codOk = raw.contains("\"ok\":true") || raw.contains("\"ok\": true")
        showFlipkartForCheckout()
        if (codOk) {
          setStage(CheckoutStage.Payment, "Almost there!")
          _ui.update {
            it.copy(status = message?.takeIf { m -> m.isNotBlank() } ?: "Almost there!")
          }
        } else {
          setStage(CheckoutStage.Payment, "Almost there!")
          prefs.pushWhyNot(
            error ?: "COD select failed — tap Cash on Delivery",
            _ui.value.lastEventTitle.orEmpty(),
          )
          _ui.update {
            it.copy(
              status = message?.takeIf { m -> m.isNotBlank() }
                ?: "Almost there — pick Cash on Delivery",
              whyNot = prefs.whyNotLog(),
            )
          }
        }
      }
      "cod_cancel_result", "cod_place_result" -> {
        // Sheet action: cancel (dry-run) or confirm (places COD order).
        val via = runCatching {
          org.json.JSONObject(raw).optString("via", "")
        }.getOrDefault("")
        Log.i(BUY_TAG, "cod_place_result ok=${raw.contains("\"ok\":true")} via=$via err=$error")
        val ok = raw.contains("\"ok\":true") || raw.contains("\"ok\": true")
        showFlipkartForCheckout()
        if (ok && via == "confirm") {
          setStage(CheckoutStage.Payment, "Order confirmed!")
          rememberEvent(_ui.value.lastEventTitle ?: "Deal", "", "COD Confirm order tapped")
          _ui.update {
            it.copy(status = message?.takeIf { m -> m.isNotBlank() } ?: "Order confirmed!")
          }
        } else if (ok) {
          setStage(CheckoutStage.Payment, "Cancelled")
          rememberEvent(_ui.value.lastEventTitle ?: "Deal", "", "COD Cancel OK (not placed)")
          _ui.update {
            it.copy(
              status = message?.takeIf { m -> m.isNotBlank() } ?: "Cancelled — order not placed",
            )
          }
        } else {
          setStage(CheckoutStage.Payment, "Something went wrong")
          _ui.update {
            it.copy(status = message?.takeIf { m -> m.isNotBlank() } ?: "Something went wrong — try again")
          }
        }
      }
      "card_result" -> {
        // Card path: fkpay CREDIT → bank OTP (no payments page).
        Log.i(BUY_TAG, "card_result ok=${raw.contains("\"ok\":true")} err=$error")
        val ok = raw.contains("\"ok\":true") || raw.contains("\"ok\": true")
        showFlipkartForCheckout()
        if (ok) {
          setStage(CheckoutStage.Payment, "Almost there!")
          rememberEvent(_ui.value.lastEventTitle ?: "Deal", "", "Card Pay → bank OTP")
          _ui.update {
            it.copy(status = message?.takeIf { m -> m.isNotBlank() } ?: "Almost there!")
          }
        } else {
          setStage(CheckoutStage.Failed, error ?: "Card pay failed")
          prefs.pushWhyNot(
            error ?: "Card pay failed",
            _ui.value.lastEventTitle.orEmpty(),
          )
          _ui.update {
            it.copy(
              status = "Couldn’t complete payment — try again",
              whyNot = prefs.whyNotLog(),
            )
          }
        }
      }
    }
  }

  fun onBridgeInjected() {
    _ui.update { it.copy(bridgeReady = true) }
    // startBuy usually already ran appended to inject. Only EvalJs-fallback if not.
    if (pendingBuy != null && !pendingResumeInFlight) {
      Log.i(BUY_TAG, "onBridgeInjected → EvalJs fallback resume")
      maybeResumePendingBuy(_ui.value.pageUrl)
    } else {
      Log.i(BUY_TAG, "onBridgeInjected (startBuy chained or idle)")
    }
  }

  /**
   * Called from WebView onPageFinished before evaluateJavascript(bridge).
   * Returns startBuy IIFE to append in the SAME eval — avoids 2nd-eval queue lag.
   */
  fun bridgeInjectExtra(): String {
    val js = takeStartBuyJsOrNull() ?: return ""
    Log.i(BUY_TAG, "bridgeInjectExtra startBuy chained")
    return js
  }

  private fun flipkartPageReadyForCheckout(url: String, productId: String): Boolean {
    val u = url.lowercase()
    if (!u.contains("flipkart.com")) return false
    if (u.contains("login") || u.contains("signup") || u.contains("oauth")) return false
    // Require this product on the URL — bare "/p/" fires too early on redirect hops.
    val pid = productId.lowercase()
    if (pid.isEmpty()) return false
    return u.contains(pid) || u.contains("pid=$pid")
  }

  private fun listingIdFromUrl(url: String): String {
    return Regex("[?&]lid=([^&#]+)", RegexOption.IGNORE_CASE)
      .find(url)
      ?.groupValues
      ?.getOrNull(1)
      ?.let { android.net.Uri.decode(it) }
      .orEmpty()
      .ifBlank {
        Regex("LST[A-Z0-9]{10,}", RegexOption.IGNORE_CASE).find(url)?.value.orEmpty()
      }
  }

  /** Build startBuy JS once; marks in-flight. Null if not ready. */
  private fun takeStartBuyJsOrNull(): String? {
    val pending = pendingBuy ?: return null
    if (System.currentTimeMillis() - pending.at > 120_000L) {
      pendingBuy = null
      pendingResumeInFlight = false
      setStage(CheckoutStage.Failed, "Timed out")
      _ui.update { it.copy(status = "This took too long — wait for the next alert") }
      return null
    }
    val page = _ui.value.pageUrl
    if (!flipkartPageReadyForCheckout(page, pending.productId)) {
      Log.i(BUY_TAG, "startBuy skip: page not ready ${page.take(100)}")
      return null
    }
    if (pendingResumeInFlight) {
      Log.i(BUY_TAG, "startBuy skip: already in flight")
      return null
    }
    if (buyAcked) {
      Log.i(BUY_TAG, "startBuy skip: already acked")
      return null
    }
    val liveLid = listingIdFromUrl(page)
    // Require lid on the live PDP URL — event listingId alone fires on redirect hops too early.
    if (liveLid.isBlank()) {
      Log.i(BUY_TAG, "startBuy skip: waiting for lid on URL")
      return null
    }
    val lidForBuy = liveLid
    pendingResumeInFlight = true
    setStage(CheckoutStage.Offer, pending.title)
    showFlipkartForCheckout()
    _ui.update { it.copy(status = "Getting your deal ready…") }
    val payMethod = prefs.paymentMethod
    val skipBanner = prefs.skipScBannerCheck
    // Banner-skip forces no Apply/page-fetch even if Apply toggle is on.
    val applyOffers = prefs.applyOffersEnabled && !skipBanner
    Log.i(
      BUY_TAG,
      "startBuy armed pid=${pending.productId} lid=${lidForBuy.take(24)} applyOffers=$applyOffers skipBanner=$skipBanner",
    )
    return """
      (function(){
        if (window.TapworthyCheckout && window.TapworthyCheckout.startBuy) {
          window.TapworthyCheckout.startBuy({
            productId: ${jsonString(pending.productId)},
            buyUrl: ${jsonString(pending.buyUrl)},
            listingId: ${jsonString(lidForBuy)},
            paymentMethod: ${jsonString(payMethod)},
            applyOffers: ${if (applyOffers) "true" else "false"},
            skipBannerCheck: ${if (skipBanner) "true" else "false"},
            alreadyOnPage: true
          });
        } else if (window.TapworthyNative && window.TapworthyNative.postMessage) {
          window.TapworthyNative.postMessage(JSON.stringify({
            type: 'checkout_result', ok: false, retryable: true, error: 'busy'
          }));
        }
      })();
    """.trimIndent()
  }

  private fun maybeResumePendingBuy(url: String?) {
    val pending = pendingBuy ?: return
    if (System.currentTimeMillis() - pending.at > 120_000L) {
      pendingBuy = null
      pendingResumeInFlight = false
      setStage(CheckoutStage.Failed, "Timed out")
      _ui.update { it.copy(status = "This took too long — wait for the next alert") }
      return
    }
    val page = url.orEmpty().ifBlank { _ui.value.pageUrl }
    if (!flipkartPageReadyForCheckout(page, pending.productId)) return
    if (!_ui.value.bridgeReady) return
    if (pendingResumeInFlight || buyAcked) return
    val js = takeStartBuyJsOrNull() ?: run {
      // lid may still be missing — brief retry (stop once acked)
      viewModelScope.launch {
        delay(400)
        if (pendingBuy != null && !pendingResumeInFlight && !buyAcked) {
          maybeResumePendingBuy(_ui.value.pageUrl)
        }
      }
      return
    }
    viewModelScope.launch {
      Log.i(BUY_TAG, "EvalJs fallback emit")
      _commands.emit(WebCommand.EvalJs(js))
      // Short watchdog — chained inject should ack fast; missing bridge posts retryable.
      delay(800)
      if (pendingBuy != null && pendingResumeInFlight) {
        Log.i(BUY_TAG, "watchdog: no ack, retry")
        pendingResumeInFlight = false
        maybeResumePendingBuy(_ui.value.pageUrl)
      }
    }
  }

  fun handleDeepLink(uri: String?) {
    if (uri.isNullOrBlank()) return
    val q = android.net.Uri.parse(uri)
    val url = q.getQueryParameter("url") ?: q.getQueryParameter("buyUrl")
    val pid = q.getQueryParameter("pid") ?: q.getQueryParameter("productId")
    if (!url.isNullOrBlank()) {
      setStage(CheckoutStage.Alert, pid ?: "Deep link")
      _ui.update { it.copy(status = "Deep link buy${pid?.let { " · $it" } ?: ""}", panelExpanded = true) }
      openUrl(url)
    } else if (!pid.isNullOrBlank()) {
      openUrl("https://www.flipkart.com/search?q=$pid")
    }
  }

  fun runStageDemo() {
    viewModelScope.launch {
      val sample = "Demo deal"
      listOf(
        CheckoutStage.Alert to sample,
        CheckoutStage.Offer to sample,
        CheckoutStage.Checkout to sample,
        CheckoutStage.Payment to sample,
        CheckoutStage.Otp to "Enter OTP — we never type it",
      ).forEach { (stage, detail) ->
        setStage(stage, detail)
        _ui.update { it.copy(status = "${stage.name}: $detail", panelExpanded = true) }
        delay(700)
      }
      delay(1200)
      setStage(CheckoutStage.Idle, watchingSummaryText())
      _ui.update { it.copy(status = watchingSummaryText()) }
    }
  }

  fun onboardNext() {
    _ui.update { it.copy(onboardStep = (it.onboardStep + 1).coerceAtMost(3)) }
  }

  fun onboardBack() {
    _ui.update { it.copy(onboardStep = (it.onboardStep - 1).coerceAtLeast(0)) }
  }

  fun openTutorial() {
    _ui.update { it.copy(showTutorial = true, onboardStep = 0) }
  }

  fun finishOnboarding() {
    prefs.onboarded = true
    val firstTime = !_ui.value.onboarded
    // Never auto-enable Auto checkout from the tips sheet.
    if (firstTime) {
      prefs.autoBuyEnabled = false
      pollJob?.cancel()
      pollJob = null
    }
    _ui.update {
      it.copy(
        onboarded = true,
        showTutorial = false,
        onboardStep = 0,
        autoBuyEnabled = if (firstTime) false else it.autoBuyEnabled,
        watchingSummary = watchingSummaryText(),
        status = if (firstTime) idleGuidanceText(it.flipkartSignedIn) else it.status,
        tab = if (firstTime) AppTab.Deals else it.tab,
      )
    }
  }

  fun skipOnboarding() = finishOnboarding()

  private fun startPolling() {
    pollJob?.cancel()
    pollJob = viewModelScope.launch {
      // First start / reinstall: jump past old DB backlog (no notify / no UI spam).
      catchUpStaleCursor()
      while (isActive && prefs.autoBuyEnabled) {
        if (prefs.isPaused()) {
          _ui.update {
            it.copy(paused = true, pauseLabel = pauseLabel(), watchingSummary = pauseLabel())
          }
          delay(5_000)
          continue
        }
        try {
          val events = client.poll(prefs.lastEventId)
          for (event in events) {
            handleEvent(event)
          }
        } catch (e: Exception) {
          _ui.update {
            it.copy(status = friendlyNetworkError(e, "Can’t check for alerts right now — retrying…"))
          }
        }
        delay(1_500)
      }
    }
  }

  /**
   * Advance cursor past stale + cancel backlog so install/reload does not replay hours-old
   * extension_auto_buy_events (same idea as extension catchUpStaleAutoBuyCursor).
   */
  private suspend fun catchUpStaleCursor() {
    try {
      val events = client.poll(prefs.lastEventId)
      var maxId = prefs.lastEventId
      for (event in events) {
        val id = event.id ?: continue
        if (id <= maxId) continue
        if (event.isCancel() || event.isStale()) {
          if (id > maxId) maxId = id
        }
      }
      // Fresh install (cursor 0): always skip entire first page — only live alerts after this.
      if (prefs.lastEventId == 0L && events.isNotEmpty()) {
        maxId = events.mapNotNull { it.id }.maxOrNull() ?: maxId
      }
      if (maxId > prefs.lastEventId) {
        prefs.lastEventId = maxId
        _ui.update {
          it.copy(status = watchingSummaryText())
        }
      }
    } catch (_: Exception) {
      /* live poll still applies isStale */
    }
  }

  private suspend fun handleEvent(event: AutoBuyEvent) {
    val id = event.id ?: return
    if (id <= prefs.lastEventId) return
    prefs.lastEventId = id

    val pid = event.pid()
    val title = event.displayTitle()

    // Stale backlog: consume id only (no toast / stage / why-not).
    if (event.isStale()) return

    if (event.isCancel()) {
      val watched = prefs.watchedPids()
      // Only surface cancels for deals the user actually watches.
      if (watched.isEmpty() || !watched.contains(pid)) return
      setStage(CheckoutStage.Cancelled, title)
      rememberEvent(title, pid, "Cancelled — alert blinked")
      prefs.pushWhyNot("Alert cancelled (blink)", title, pid)
      _ui.update {
        it.copy(
          status = "Alert cancelled — not buying",
          whyNot = prefs.whyNotLog(),
          panelExpanded = true,
        )
      }
      maybeNotify("Tapworthy SuperCoins — cancelled", title)
      return
    }

    val type = event.type?.lowercase().orEmpty()
    if (type.isNotEmpty() && type != "buy" && !event.action.isNullOrBlank() && !event.action.equals("buy", true)) {
      return
    }

    val watched = prefs.watchedPids()
    if (watched.isEmpty() || !watched.contains(pid)) {
      // Quiet skip — don't flood why-not on every catalogue alert.
      return
    }

    val buyUrl = event.url().trim()
    val listingId = event.listingId.orEmpty().ifBlank {
      Regex("[?&]lid=([^&#]+)", RegexOption.IGNORE_CASE).find(buyUrl)?.groupValues?.getOrNull(1)
        ?.let { android.net.Uri.decode(it) }
        .orEmpty()
    }.ifBlank {
      Regex("LST[A-Z0-9]{10,}", RegexOption.IGNORE_CASE).find(buyUrl)?.value.orEmpty()
    }
    setStage(CheckoutStage.Alert, title)
    rememberEvent(title, pid, "Alert received")
    // Jump Home → Flipkart immediately so status strip + WebView stay active for COD/card.
    showFlipkartForCheckout()
    _ui.update {
      it.copy(
        lastEventTitle = title,
        lastEventOutcome = "Alert received",
        status = "Alert · $title",
        panelExpanded = true,
      )
    }
    maybeNotify("Tapworthy SuperCoins", title)

    if (buyUrl.isEmpty()) {
      prefs.pushWhyNot("No buy link on alert", title, pid)
      setStage(CheckoutStage.Failed, "No buy link")
      _ui.update { it.copy(status = "Alert had no buy link", whyNot = prefs.whyNotLog()) }
      return
    }

    // Always open the event buyUrl first (short deal link) — never skip to cart on a cold page.
    pendingResumeInFlight = false
    buyAcked = false
    pendingBuy = PendingBuy(
      productId = pid,
      listingId = listingId,
      buyUrl = buyUrl,
      title = title,
    )
    setStage(CheckoutStage.Checkout, title)
    _ui.update {
      it.copy(status = "Opening deal…")
    }
    // Only navigate — checkout starts after Flipkart lands + bridge inject.
    _commands.emit(WebCommand.LoadUrl(buyUrl))
  }

  private fun rememberEvent(title: String, productId: String, outcome: String) {
    val event = Prefs.LastEvent(
      at = System.currentTimeMillis(),
      title = title,
      productId = productId,
      outcome = outcome,
    )
    prefs.setLastEvent(event)
    _ui.update {
      it.copy(lastEventTitle = title, lastEventOutcome = outcome)
    }
  }

  private fun maybeNotify(title: String, body: String) {
    if (!prefs.notifyEnabled) return
    AlertNotifier.show(getApplication(), title, body)
  }

  private fun jsonString(value: String): String =
    "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

  companion object {
    private val FLIPKART_SESSION_COOKIES = setOf(
      "T", "SN", "at", "rt", "K", "vh", "ud", "S", "AMCV",
    )
  }
}
