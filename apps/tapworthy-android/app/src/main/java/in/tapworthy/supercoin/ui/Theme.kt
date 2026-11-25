package `in`.tapworthy.supercoin.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

val Ink = Color(0xFF0B0D17)
val Panel = Color(0xFF141722)
val PanelDeep = Color(0xFF12151F)
val Lime = Color(0xFFC6FF00)
val Cream = Color(0xFFE8EADF)
val Muted = Color(0xFF8B9278)
val Line = Color(0xFF243018)
val Danger = Color(0xFFFF6B6B)

private val TapworthyColors = darkColorScheme(
  primary = Lime,
  onPrimary = Ink,
  secondary = Cream,
  onSecondary = Ink,
  background = Ink,
  onBackground = Cream,
  surface = Panel,
  onSurface = Cream,
  surfaceVariant = PanelDeep,
  onSurfaceVariant = Muted,
  outline = Line,
  error = Danger,
  onError = Cream,
)

@Composable
fun TapworthyTheme(content: @Composable () -> Unit) {
  MaterialTheme(
    colorScheme = TapworthyColors,
    content = content,
  )
}
