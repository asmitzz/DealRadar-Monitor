package `in`.tapworthy.supercoin.ui

import android.app.Application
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

enum class AppTab { Home, Deals, Card, Help }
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
  val notifyEnabled: Boolean = true,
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
      notifyEnabled = prefs.notifyEnabled,
      paused = prefs.isPaused(),
      pauseLabel = pauseLabel(),
      tab = when (prefs.uiTab) {
        "deals" -> AppTab.Deals
        "card", "checkout" -> AppTab.Card
        "help" -> AppTab.Help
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
      !signedIn -> "Sign in to Flipkart below, then turn Auto checkout on."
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
    prefs.uiTab = when (tab) {
      AppTab.Deals -> "deals"
      AppTab.Card -> "card"
      AppTab.Help -> "help"
      else -> "home"
    }
    _ui.update { it.copy(tab = tab) }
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

  fun setNotifyEnabled(enabled: Boolean) {
    prefs.notifyEnabled = enabled
    _ui.update { it.copy(notifyEnabled = enabled) }
    if (enabled) {
      AlertNotifier.ensureChannel(getApplication())
    }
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
    viewModelScope.launch {
      _commands.emit(WebCommand.LoadUrl(ShellUiState.START_URL))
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
        _ui.update { it.copy(bridgeReady = true) }
        maybeResumePendingBuy(_ui.value.pageUrl)
      }
      "start_buy_ack" -> {
        // Checkout actually started in the WebView — drop pending so we don't double-fire.
        pendingBuy = null
        pendingResumeInFlight = false
        setStage(CheckoutStage.Checkout, "Starting checkout…")
        _ui.update { it.copy(status = "Starting checkout…", panelExpanded = true) }
      }
      "status" -> {
        if (!message.isNullOrBlank()) {
          when {
            message.contains("SuperCoin", true) || message.contains("cashback", true) ->
              setStage(CheckoutStage.Offer, message)
            message.contains("Address", true) || message.contains("delivery", true) ->
              setStage(CheckoutStage.Checkout, message)
            message.contains("Cart", true) || message.contains("checkout", true) ||
              message.contains("Starting checkout", true) || message.contains("Opening deal", true) ->
              setStage(CheckoutStage.Checkout, message)
            message.contains("Pay", true) || message.contains("OTP", true) ||
              message.contains("Card Pay", true) || message.contains("payment", true) ->
              setStage(CheckoutStage.Payment, message)
            else -> Unit
          }
          _ui.update { it.copy(status = message) }
        }
      }
      "checkout_result" -> {
        pendingBuy = null
        pendingResumeInFlight = false
        val ok = raw.contains("\"ok\":true") || raw.contains("\"ok\": true")
        val paymentPage =
          raw.contains("\"paymentPage\":true") || raw.contains("\"paymentPage\": true")
        if (ok && paymentPage) {
          // No saved card (or API Pay skipped) — user finishes on Flipkart payment.
          setStage(CheckoutStage.Payment, "Flipkart payment")
          rememberEvent(
            _ui.value.lastEventTitle ?: "Deal",
            "",
            "Payment page — enter card / OTP",
          )
          _ui.update {
            it.copy(status = "On Flipkart payment — enter card / OTP")
          }
          maybeNotify(
            "Tapworthy SuperCoins — payment",
            "Finish card / OTP on Flipkart",
          )
        } else if (ok) {
          setStage(CheckoutStage.Otp, "Enter OTP on this page")
          rememberEvent(_ui.value.lastEventTitle ?: "Deal", "", "Opened payment — enter OTP")
          _ui.update { it.copy(status = "OTP / bank page — enter OTP") }
          maybeNotify("Tapworthy SuperCoins — enter OTP", "Complete payment on Flipkart")
        } else {
          setStage(CheckoutStage.Failed, error ?: "Checkout failed")
          prefs.pushWhyNot(error ?: "Checkout failed", _ui.value.lastEventTitle.orEmpty())
          _ui.update {
            it.copy(
              status = error ?: "Checkout finished (check Flipkart page)",
              whyNot = prefs.whyNotLog(),
            )
          }
        }
      }
    }
  }

  fun onBridgeInjected() {
    _ui.update { it.copy(bridgeReady = true) }
    maybeResumePendingBuy(_ui.value.pageUrl)
  }

  private fun flipkartPageReadyForCheckout(url: String, productId: String): Boolean {
    val u = url.lowercase()
    if (!u.contains("flipkart.com")) return false
    if (u.contains("login") || u.contains("signup") || u.contains("oauth")) return false
    val pid = productId.lowercase()
    return pid.isNotEmpty() && (
      u.contains(pid) ||
        u.contains("pid=$pid") ||
        u.contains("/p/") ||
        u.contains("viewcheckout") ||
        u.contains("/checkout")
      )
  }

  private fun maybeResumePendingBuy(url: String?) {
    val pending = pendingBuy ?: return
    if (System.currentTimeMillis() - pending.at > 120_000L) {
      pendingBuy = null
      pendingResumeInFlight = false
      setStage(CheckoutStage.Failed, "Checkout timed out")
      _ui.update { it.copy(status = "Checkout timed out — wait for the next alert") }
      return
    }
    val page = url.orEmpty()
    if (!flipkartPageReadyForCheckout(page, pending.productId)) return
    if (!_ui.value.bridgeReady) return
    if (pendingResumeInFlight) return
    pendingResumeInFlight = true
    // Keep pendingBuy until start_buy_ack — if EvalJs races before the bridge exists, we retry.
    viewModelScope.launch {
      // Short settle after deal-link → Flipkart redirect (cookies / dc).
      delay(320)
      val still = pendingBuy
      if (still == null || still.productId != pending.productId) {
        pendingResumeInFlight = false
        return@launch
      }
      if (!_ui.value.bridgeReady) {
        pendingResumeInFlight = false
        return@launch
      }
      setStage(CheckoutStage.Checkout, still.title)
      _ui.update {
        it.copy(
          status = "Starting checkout…",
          panelExpanded = true,
          tab = AppTab.Home,
        )
      }
      val js = """
        (function(){
          if (window.TapworthyCheckout && window.TapworthyCheckout.startBuy) {
            window.TapworthyCheckout.startBuy({
              productId: ${jsonString(still.productId)},
              buyUrl: ${jsonString(still.buyUrl)},
              listingId: ${jsonString(still.listingId)},
              alreadyOnPage: true
            });
          }
        })();
      """.trimIndent()
      _commands.emit(WebCommand.EvalJs(js))
      // If start_buy_ack never arrives, allow another resume after re-inject / retry.
      delay(2_000)
      if (pendingBuy != null && pendingResumeInFlight) {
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
    _ui.update {
      it.copy(
        lastEventTitle = title,
        lastEventOutcome = "Alert received",
        status = "Alert · $title",
        panelExpanded = true,
        tab = AppTab.Home,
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
    pendingBuy = PendingBuy(
      productId = pid,
      listingId = listingId,
      buyUrl = buyUrl,
      title = title,
    )
    setStage(CheckoutStage.Checkout, title)
    _ui.update {
      it.copy(
        status = "Opening deal…",
        panelExpanded = true,
        tab = AppTab.Home,
      )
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
