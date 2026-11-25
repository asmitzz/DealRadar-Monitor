package `in`.tapworthy.supercoin.webview

import android.annotation.SuppressLint
import android.graphics.Bitmap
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
import kotlinx.coroutines.flow.SharedFlow

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun FlipkartWebView(
  modifier: Modifier = Modifier,
  startUrl: String,
  commands: SharedFlow<`in`.tapworthy.supercoin.ui.WebCommand>,
  savedCardJson: () -> String?,
  onPage: (title: String?, url: String?, bridgeReady: Boolean?) -> Unit,
  onBridgeMessage: (String) -> Unit,
  onBridgeInjected: () -> Unit,
) {
  val context = LocalContext.current
  val cardProvider = remember { java.util.concurrent.atomic.AtomicReference(savedCardJson) }
  cardProvider.set(savedCardJson)
  val webView = remember {
    WebView(context).apply {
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
        },
        "TapworthyNative",
      )

      webChromeClient = object : WebChromeClient() {
        override fun onReceivedTitle(view: WebView?, title: String?) {
          onPage(title, view?.url, null)
        }
      }

      webViewClient = object : WebViewClient() {
        override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
          // New document — previous bridge is gone until inject finishes.
          onPage(view?.title, url, false)
        }

        override fun onPageFinished(view: WebView?, url: String?) {
          onPage(view?.title, url, false)
          CookieManager.getInstance().flush()
          injectBridge(view) {
            onBridgeInjected()
          }
        }
      }

      loadUrl(startUrl)
    }
  }

  LaunchedEffect(commands) {
    commands.collect { cmd ->
      when (cmd) {
        is `in`.tapworthy.supercoin.ui.WebCommand.LoadUrl -> webView.loadUrl(cmd.url)
        is `in`.tapworthy.supercoin.ui.WebCommand.EvalJs ->
          webView.evaluateJavascript(cmd.js, null)
        `in`.tapworthy.supercoin.ui.WebCommand.InjectBridge ->
          injectBridge(webView) { onBridgeInjected() }
      }
    }
  }

  DisposableEffect(webView) {
    onDispose {
      // Persist Flipkart session before teardown. Avoid destroy() here when possible —
      // destroying the last WebView clears session cookies on some OEM builds.
      runCatching { CookieManager.getInstance().flush() }
      webView.stopLoading()
    }
  }

  AndroidView(
    modifier = modifier,
    factory = { webView },
  )
}

private fun injectBridge(view: WebView?, onDone: () -> Unit) {
  val wv = view ?: return
  try {
    val js = wv.context.assets.open("checkout-bridge.js").bufferedReader().use { it.readText() }
    // Wait until the script has actually run — otherwise startBuy no-ops on a missing bridge.
    wv.evaluateJavascript(js) { onDone() }
  } catch (_: Exception) {
    // ignore — page may not be Flipkart yet
  }
}
