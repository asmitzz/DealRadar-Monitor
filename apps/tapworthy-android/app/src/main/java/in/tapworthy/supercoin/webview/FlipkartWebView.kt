package `in`.tapworthy.supercoin.webview

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.util.Log
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import kotlinx.coroutines.flow.SharedFlow

private const val TAG = "TapworthyBuy"

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun FlipkartWebView(
  modifier: Modifier = Modifier,
  startUrl: String,
  commands: SharedFlow<`in`.tapworthy.supercoin.ui.WebCommand>,
  savedCardJson: () -> String?,
  paymentMethod: () -> String,
  onPage: (title: String?, url: String?, bridgeReady: Boolean?) -> Unit,
  onBridgeMessage: (String) -> Unit,
  onBridgeInjected: () -> Unit,
  /** Optional JS appended in the same evaluateJavascript as bridge inject (avoids 2nd-eval queue). */
  bridgeInjectExtra: () -> String = { "" },
  onPullRefreshHome: () -> Unit = {},
) {
  val context = LocalContext.current
  val cardProvider = remember { java.util.concurrent.atomic.AtomicReference(savedCardJson) }
  cardProvider.set(savedCardJson)
  val payMethodProvider = remember { java.util.concurrent.atomic.AtomicReference(paymentMethod) }
  payMethodProvider.set(paymentMethod)
  val pullRefreshProvider = remember { java.util.concurrent.atomic.AtomicReference(onPullRefreshHome) }
  pullRefreshProvider.set(onPullRefreshHome)
  val injectExtraProvider = remember { java.util.concurrent.atomic.AtomicReference(bridgeInjectExtra) }
  injectExtraProvider.set(bridgeInjectExtra)

  val host = remember {
    val webView = WebView(context).apply {
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
      setBackgroundColor(0xFF0B0D17.toInt())
      settings.javaScriptEnabled = true
      settings.domStorageEnabled = true
      settings.databaseEnabled = true
      settings.javaScriptCanOpenWindowsAutomatically = true
      settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
      settings.userAgentString = settings.userAgentString
        .replace("; wv", "")
        .replace("Version/4.0 ", "")
      settings.cacheMode = WebSettings.LOAD_DEFAULT
      settings.setSupportZoom(true)
      settings.builtInZoomControls = true
      settings.displayZoomControls = false
      settings.loadWithOverviewMode = true
      settings.useWideViewPort = true

      val cookies = CookieManager.getInstance()
      cookies.setAcceptCookie(true)
      cookies.setAcceptThirdPartyCookies(this, true)

      addJavascriptInterface(
        object {
          @JavascriptInterface
          fun postMessage(message: String) {
            onBridgeMessage(message)
          }

          @JavascriptInterface
          fun getSavedCardJson(): String {
            return cardProvider.get()?.invoke().orEmpty()
          }

          @JavascriptInterface
          fun getPaymentMethod(): String {
            return payMethodProvider.get()?.invoke().orEmpty().ifBlank { "card" }
          }
        },
        "TapworthyNative",
      )
    }

    SwipeRefreshLayout(context).apply {
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
      setColorSchemeColors(0xFFB6F54A.toInt())
      setProgressBackgroundColorSchemeColor(0xFF161A2B.toInt())
      // Allow pull even when Flipkart page is mid-crash / not scrolled.
      setOnChildScrollUpCallback { _, _ -> webView.scrollY > 0 }
      setOnRefreshListener {
        isRefreshing = true
        pullRefreshProvider.get()?.invoke()
      }
      addView(
        webView,
        ViewGroup.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        ),
      )
      tag = webView

      webView.webChromeClient = object : WebChromeClient() {
        override fun onReceivedTitle(view: WebView?, title: String?) {
          onPage(title, view?.url, null)
        }
      }
      webView.webViewClient = object : WebViewClient() {
        override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
          Log.i(TAG, "onPageStarted ${url?.take(120)}")
          onPage(view?.title, url, false)
        }

        override fun onPageFinished(view: WebView?, url: String?) {
          isRefreshing = false
          Log.i(TAG, "onPageFinished ${url?.take(120)}")
          onPage(view?.title, url, false)
          CookieManager.getInstance().flush()
          val extra = injectExtraProvider.get()?.invoke().orEmpty()
          Log.i(TAG, "injectBridge extraChars=${extra.length}")
          injectBridge(view, extra) {
            Log.i(TAG, "injectBridge done")
            onBridgeInjected()
          }
        }
      }
      webView.loadUrl(startUrl)
    }
  }

  val webView = remember(host) { host.tag as WebView }

  LaunchedEffect(commands) {
    commands.collect { cmd ->
      when (cmd) {
        is `in`.tapworthy.supercoin.ui.WebCommand.LoadUrl -> webView.loadUrl(cmd.url)
        is `in`.tapworthy.supercoin.ui.WebCommand.EvalJs -> {
          Log.i(TAG, "EvalJs chars=${cmd.js.length}")
          webView.evaluateJavascript(cmd.js, null)
        }
        `in`.tapworthy.supercoin.ui.WebCommand.InjectBridge -> {
          val extra = injectExtraProvider.get()?.invoke().orEmpty()
          injectBridge(webView, extra) { onBridgeInjected() }
        }
        `in`.tapworthy.supercoin.ui.WebCommand.Reload -> webView.reload()
      }
    }
  }

  DisposableEffect(host) {
    onDispose {
      runCatching { CookieManager.getInstance().flush() }
      webView.stopLoading()
    }
  }

  AndroidView(
    modifier = modifier,
    factory = { host },
  )
}

private fun injectBridge(view: WebView?, extraJs: String = "", onDone: () -> Unit) {
  val wv = view ?: return
  try {
    val bridge = wv.context.assets.open("checkout-bridge.js").bufferedReader().use { it.readText() }
    // Append startBuy in the SAME eval as bridge install — a 2nd evaluateJavascript sits
    // behind Flipkart's busy JS thread for 1–3s (stuck "Starting on product…").
    val js = if (extraJs.isBlank()) bridge else bridge + "\n;" + extraJs
    wv.evaluateJavascript(js) { onDone() }
  } catch (_: Exception) {
    // ignore — page may not be Flipkart yet
  }
}
