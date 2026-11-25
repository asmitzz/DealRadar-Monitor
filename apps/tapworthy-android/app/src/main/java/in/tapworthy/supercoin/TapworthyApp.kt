package `in`.tapworthy.supercoin

import android.app.Application
import android.webkit.CookieManager

class TapworthyApp : Application() {
  override fun onCreate() {
    super.onCreate()
    runCatching {
      val cookies = CookieManager.getInstance()
      cookies.setAcceptCookie(true)
      cookies.flush()
    }
  }
}
