package `in`.tapworthy.supercoin

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.webkit.CookieManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Surface
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.core.content.ContextCompat
import `in`.tapworthy.supercoin.ui.AlertNotifier
import `in`.tapworthy.supercoin.ui.AppViewModel
import `in`.tapworthy.supercoin.ui.ShellScreen
import `in`.tapworthy.supercoin.ui.TapworthyTheme

class MainActivity : ComponentActivity() {
  private val viewModel: AppViewModel by viewModels()

  private val notifyPermission = registerForActivityResult(
    ActivityResultContracts.RequestPermission(),
  ) { granted ->
    viewModel.setNotifyEnabled(granted)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    enableEdgeToEdge()
    AlertNotifier.ensureChannel(this)
    viewModel.handleDeepLink(intent?.dataString)
    maybeAskNotifyPermission()

    setContent {
      TapworthyTheme {
        Surface(
          modifier = Modifier
            .fillMaxSize()
            .safeDrawingPadding(),
          color = `in`.tapworthy.supercoin.ui.Ink,
        ) {
          val state by viewModel.ui.collectAsState()
          ShellScreen(state = state, viewModel = viewModel)
        }
      }
    }
  }

  override fun onPause() {
    super.onPause()
    // Flush Flipkart cookies + card prefs before process can be killed.
    runCatching { CookieManager.getInstance().flush() }
    viewModel.persistSensitivePrefs()
  }

  override fun onNewIntent(intent: android.content.Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    viewModel.handleDeepLink(intent.dataString)
  }

  private fun maybeAskNotifyPermission() {
    if (Build.VERSION.SDK_INT < 33) return
    val granted = ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.POST_NOTIFICATIONS,
    ) == PackageManager.PERMISSION_GRANTED
    if (!granted) {
      // Only request when user enables Notify in UI; keep quiet on first launch.
      return
    }
    viewModel.setNotifyEnabled(true)
  }

  fun requestNotifyPermissionFromUi() {
    if (Build.VERSION.SDK_INT < 33) {
      viewModel.setNotifyEnabled(true)
      return
    }
    notifyPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
  }
}
