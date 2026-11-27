package `in`.tapworthy.supercoin.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.HelpOutline
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.ListAlt
import androidx.compose.material.icons.rounded.MenuBook
import androidx.compose.material.icons.rounded.Public
import androidx.compose.material.icons.rounded.ShoppingBag
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.foundation.BorderStroke
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import `in`.tapworthy.supercoin.MainActivity
import `in`.tapworthy.supercoin.webview.FlipkartWebView
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

@Composable
fun ShellScreen(
  state: ShellUiState,
  viewModel: AppViewModel,
) {
  Box(
    modifier = Modifier
      .fillMaxSize()
      .background(Ink),
  ) {
    Column(Modifier.fillMaxSize()) {
      // Immersive Flipkart browse/checkout — no Tapworthy brand header on this tab.
      if (state.tab != AppTab.Flipkart) {
        TopBar(
          state = state,
          onHome = { viewModel.openHome() },
          onTutorial = viewModel::openTutorial,
        )
      }

      // Keep Flipkart WebView always composed (session + checkout). Visible only on Flipkart tab.
      Box(Modifier.weight(1f).fillMaxWidth()) {
        FlipkartBrowseScreen(
          state = state,
          viewModel = viewModel,
          visible = state.tab == AppTab.Flipkart,
        )
        if (state.tab != AppTab.Flipkart) {
          Box(
            modifier = Modifier
              .fillMaxSize()
              .background(Ink),
          ) {
            when (state.tab) {
              AppTab.Home, AppTab.Card -> HomeScreen(state = state, viewModel = viewModel)
              AppTab.Deals -> DealsScreen(state, viewModel)
              AppTab.Help -> HelpScreen()
              AppTab.Flipkart -> Unit
            }
          }
        }
      }

      BottomNav(tab = state.tab, onTab = viewModel::setTab, pickedCount = state.selectedDealCount)
    }

    // First launch only via !onboarded; later via header Tutorial.
    if (!state.onboarded || state.showTutorial) {
      OnboardingOverlay(state = state, viewModel = viewModel)
    }
  }
}

@Composable
private fun TopBar(
  state: ShellUiState,
  onHome: () -> Unit,
  onTutorial: () -> Unit,
) {
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .background(Brush.verticalGradient(listOf(Panel, Ink)))
      .padding(horizontal = 14.dp, vertical = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Box(
      modifier = Modifier
        .size(40.dp)
        .clip(CircleShape)
        .background(Ink)
        .border(1.5.dp, Lime, CircleShape),
      contentAlignment = Alignment.Center,
    ) {
      Icon(Icons.Rounded.ShoppingBag, null, tint = Lime, modifier = Modifier.size(20.dp))
    }
    Spacer(Modifier.width(12.dp))
    Column(Modifier.weight(1f)) {
      Text(
        "Tapworthy SuperCoins",
        color = Cream,
        fontSize = 17.sp,
        fontWeight = FontWeight.Bold,
        letterSpacing = (-0.3).sp,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      Text(
        text = state.watchingSummary,
        color = when {
          state.paused -> Color(0xFFF0D878)
          state.autoBuyEnabled -> Lime
          else -> Muted
        },
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
    }
    // Always available after first run; during first onboarding the overlay covers it.
    TextButton(onClick = onTutorial) {
      Icon(Icons.Rounded.MenuBook, null, tint = Lime, modifier = Modifier.size(16.dp))
      Spacer(Modifier.width(4.dp))
      Text("Tutorial", color = Lime, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
    }
    if (state.tab == AppTab.Flipkart) {
      IconButton(onClick = onHome) {
        Icon(Icons.Rounded.Home, "Flipkart home", tint = Cream)
      }
    }
  }
}

@Composable
private fun BottomNav(tab: AppTab, onTab: (AppTab) -> Unit, pickedCount: Int) {
  Row(
    modifier = Modifier
      .fillMaxWidth()
      .background(Panel)
      .border(1.dp, Line)
      .padding(horizontal = 4.dp, vertical = 8.dp),
    horizontalArrangement = Arrangement.SpaceEvenly,
  ) {
    NavItem("Home", Icons.Rounded.Home, tab == AppTab.Home || tab == AppTab.Card) {
      onTab(AppTab.Home)
    }
    NavItem(
      label = if (pickedCount > 0) "Deals ($pickedCount)" else "Deals",
      icon = Icons.Rounded.ListAlt,
      selected = tab == AppTab.Deals,
    ) { onTab(AppTab.Deals) }
    NavItem("Flipkart", Icons.Rounded.Public, tab == AppTab.Flipkart) { onTab(AppTab.Flipkart) }
    NavItem("Help", Icons.Rounded.HelpOutline, tab == AppTab.Help) { onTab(AppTab.Help) }
  }
}

@Composable
private fun NavItem(label: String, icon: ImageVector, selected: Boolean, onClick: () -> Unit) {
  Column(
    horizontalAlignment = Alignment.CenterHorizontally,
    modifier = Modifier
      .clip(RoundedCornerShape(12.dp))
      .clickable(onClick = onClick)
      .padding(horizontal = 10.dp, vertical = 4.dp),
  ) {
    Icon(icon, null, tint = if (selected) Lime else Muted, modifier = Modifier.size(22.dp))
    Text(
      label,
      color = if (selected) Lime else Muted,
      fontSize = 11.sp,
      fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
      maxLines = 1,
    )
  }
}

@Composable
private fun HomeScreen(
  state: ShellUiState,
  viewModel: AppViewModel,
) {
  val context = LocalContext.current
  Column(
    modifier = Modifier
      .fillMaxSize()
      .verticalScroll(rememberScrollState())
      .padding(horizontal = 12.dp, vertical = 8.dp),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    CardBox {
      Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
          .fillMaxWidth()
          .clickable { viewModel.toggleHomeControls() },
      ) {
        Column(Modifier.weight(1f)) {
          Text(
            if (state.autoBuyEnabled) "Auto checkout · On" else "Auto checkout · Off",
            color = Cream,
            fontWeight = FontWeight.SemiBold,
            fontSize = 14.sp,
          )
          Text(
            stageTitle(state.stage).let { stage ->
              if (state.paused) state.pauseLabel.ifBlank { "Paused" }
              else stage
            },
            color = when {
              state.paused -> Color(0xFFF0D878)
              state.autoBuyEnabled -> Lime
              else -> Muted
            },
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
        Switch(
          checked = state.autoBuyEnabled,
          onCheckedChange = viewModel::setAutoBuyEnabled,
          colors = SwitchDefaults.colors(
            checkedThumbColor = Ink,
            checkedTrackColor = Lime,
            uncheckedThumbColor = Cream,
            uncheckedTrackColor = Line,
          ),
        )
        Icon(
          if (state.panelExpanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
          contentDescription = if (state.panelExpanded) "Hide controls" else "Show controls",
          tint = Muted,
        )
      }

      AnimatedVisibility(
        visible = state.panelExpanded,
        enter = fadeIn() + expandVertically(),
        exit = fadeOut() + shrinkVertically(),
      ) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
          Spacer(Modifier.height(4.dp))
          Text(
            "When a picked deal goes live we open the affiliate product page, then cart → checkout. SuperCoin Apply is optional below.",
            color = Muted,
            fontSize = 12.sp,
          )
          Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            OutlinedButton(
              onClick = viewModel::togglePause,
              border = BorderStroke(1.dp, Line),
            ) {
              Text(if (state.paused) "Resume" else "Pause 1 hour", color = Cream, fontSize = 12.sp)
            }
            Row(
              verticalAlignment = Alignment.CenterVertically,
              modifier = Modifier.clickable {
                if (state.notifyEnabled) viewModel.setNotifyEnabled(false)
                else {
                  (context as? MainActivity)?.requestNotifyPermissionFromUi()
                    ?: viewModel.setNotifyEnabled(true)
                }
              },
            ) {
              Checkbox(
                checked = state.notifyEnabled,
                onCheckedChange = { on ->
                  if (on) {
                    (context as? MainActivity)?.requestNotifyPermissionFromUi()
                      ?: viewModel.setNotifyEnabled(true)
                  } else {
                    viewModel.setNotifyEnabled(false)
                  }
                },
                colors = CheckboxDefaults.colors(checkedColor = Lime, uncheckedColor = Muted, checkmarkColor = Ink),
              )
              Text("Phone alerts", color = Muted, fontSize = 12.sp)
            }
          }
          Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
              .fillMaxWidth()
              .clickable { viewModel.setApplyOffersEnabled(!state.applyOffersEnabled) },
          ) {
            Checkbox(
              checked = state.applyOffersEnabled,
              onCheckedChange = viewModel::setApplyOffersEnabled,
              colors = CheckboxDefaults.colors(checkedColor = Lime, uncheckedColor = Muted, checkmarkColor = Ink),
            )
            Column(Modifier.weight(1f)) {
              Text("Apply SuperCoin offer", color = Cream, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
              Text(
                if (state.applyOffersEnabled) "On — Rome CNC Apply before cart"
                else "Off — skip Apply, go straight to cart",
                color = Muted,
                fontSize = 11.sp,
              )
              Text(
                "Tip: Apply the SuperCoin offer on the product page beforehand so you don’t miss extras at checkout. Leave this Off for a faster buy.",
                color = Muted.copy(alpha = 0.85f),
                fontSize = 11.sp,
                modifier = Modifier.padding(top = 4.dp),
              )
            }
          }
          Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier
              .fillMaxWidth()
              .clickable { viewModel.setSkipScBannerCheck(!state.skipScBannerCheck) },
          ) {
            Checkbox(
              checked = state.skipScBannerCheck,
              onCheckedChange = viewModel::setSkipScBannerCheck,
              colors = CheckboxDefaults.colors(checkedColor = Lime, uncheckedColor = Muted, checkmarkColor = Ink),
            )
            Column(Modifier.weight(1f)) {
              Text(
                "Skip SuperCoin banner check",
                color = Cream,
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
              )
              Text(
                if (state.skipScBannerCheck)
                  "On — skip check for faster checkout"
                else
                  "Off — must see SuperCoin offer on this login or buy stops",
                color = Muted,
                fontSize = 11.sp,
              )
              Text(
                "Tip: If you’re sure the SuperCoin offer is already on your account, turn this On for a faster checkout.",
                color = Muted.copy(alpha = 0.85f),
                fontSize = 11.sp,
                modifier = Modifier.padding(top = 4.dp),
              )
            }
          }

          if (!state.lastEventTitle.isNullOrBlank()) {
            Text("Last alert", color = Muted, fontSize = 11.sp, fontWeight = FontWeight.Bold)
            Text(
              state.lastEventTitle!!,
              color = Cream,
              fontWeight = FontWeight.SemiBold,
              fontSize = 13.sp,
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
            )
            Text(state.lastEventOutcome.orEmpty(), color = Muted, fontSize = 11.sp)
          }
        }
      }
    }

    Text(
      text = state.status,
      color = Cream,
      fontSize = 13.sp,
      maxLines = 3,
      overflow = TextOverflow.Ellipsis,
      modifier = Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(12.dp))
        .background(Panel)
        .padding(horizontal = 14.dp, vertical = 12.dp),
    )

    PaymentSection(state = state, viewModel = viewModel)

    if (!state.flipkartSignedIn) {
      Button(
        onClick = { viewModel.setTab(AppTab.Flipkart) },
        modifier = Modifier.fillMaxWidth(),
        colors = ButtonDefaults.buttonColors(containerColor = Lime, contentColor = Ink),
      ) {
        Text("Open Flipkart to sign in", fontWeight = FontWeight.Bold)
      }
    }

    Button(
      onClick = { viewModel.setTab(AppTab.Deals) },
      modifier = Modifier.fillMaxWidth(),
      colors = ButtonDefaults.buttonColors(containerColor = Lime, contentColor = Ink),
    ) {
      val n = state.selectedDealCount
      Text(
        if (n == 0) "Choose deals to buy" else "Manage my deals ($n)",
        fontWeight = FontWeight.Bold,
      )
    }

    OutlinedButton(
      onClick = { viewModel.setTab(AppTab.Flipkart) },
      modifier = Modifier.fillMaxWidth(),
      border = BorderStroke(1.dp, Line),
    ) {
      Text("Browse Flipkart", color = Cream, fontWeight = FontWeight.SemiBold)
    }
  }
}

/** Dedicated Flipkart browse/checkout WebView — always mounted for session cookies. */
@Composable
private fun FlipkartBrowseScreen(
  state: ShellUiState,
  viewModel: AppViewModel,
  visible: Boolean,
) {
  val checkoutLive = state.stage != CheckoutStage.Idle
  Column(Modifier.fillMaxSize()) {
    // Compact checkout header — one title + steps (no repeated “Watching N deals”).
    if (visible) {
      Column(
        modifier = Modifier
          .fillMaxWidth()
          .background(Panel)
          .border(
            width = 1.dp,
            color = if (checkoutLive) Lime.copy(alpha = 0.55f) else Line,
          )
          .padding(horizontal = 14.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
      ) {
        StageStrip(state = state, liveStatus = if (checkoutLive) state.status else null)
      }
    }
    Box(
      modifier = Modifier
        .weight(1f)
        .fillMaxWidth(),
    ) {
      FlipkartWebView(
        modifier = Modifier.fillMaxSize(),
        startUrl = ShellUiState.START_URL,
        commands = viewModel.commands,
        savedCardJson = viewModel::savedCardJson,
        paymentMethod = viewModel::paymentMethod,
        onPage = viewModel::onPage,
        onBridgeMessage = viewModel::onBridgeMessage,
        onBridgeInjected = viewModel::onBridgeInjected,
        bridgeInjectExtra = viewModel::bridgeInjectExtra,
        onPullRefreshHome = viewModel::pullRefreshFlipkartPage,
      )
    }
  }
}

@Composable
private fun DealsScreen(state: ShellUiState, viewModel: AppViewModel) {
  val fieldColors = fieldColors()
  val selectedCount = state.selectedDealCount
  val visibleSelected = state.watches.count { it.selected }

  Column(
    modifier = Modifier
      .fillMaxSize()
      .padding(horizontal = 12.dp, vertical = 8.dp),
    verticalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    Text("My deals", color = Cream, fontSize = 22.sp, fontWeight = FontWeight.Bold)
    Text(
      "Pick a few products you want. We’ll ignore everything else.",
      color = Muted,
      fontSize = 13.sp,
    )

    OutlinedTextField(
      value = state.watchSearch,
      onValueChange = viewModel::setWatchSearch,
      modifier = Modifier.fillMaxWidth(),
      singleLine = true,
      placeholder = { Text("Search by name") },
      colors = fieldColors,
      shape = RoundedCornerShape(12.dp),
    )

    Row(
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(
        text = when {
          selectedCount == 0 -> "None selected"
          state.watchSearch.isNotBlank() && visibleSelected != selectedCount ->
            "$selectedCount selected · $visibleSelected in search"
          else -> "$selectedCount selected"
        },
        color = if (selectedCount == 0) Muted else Lime,
        fontSize = 12.sp,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier.weight(1f),
      )
      TextButton(onClick = viewModel::watchAllVisible) {
        Text("Select all shown", color = Lime, fontSize = 12.sp)
      }
      TextButton(onClick = viewModel::clearWatches) {
        Text("Clear", color = Muted, fontSize = 12.sp)
      }
      TextButton(onClick = viewModel::refreshCatalogue) {
        Text(if (state.catalogueLoading) "Loading…" else "Refresh", color = Muted, fontSize = 12.sp)
      }
    }

    if (!state.catalogueError.isNullOrBlank()) {
      Text(state.catalogueError!!, color = Danger, fontSize = 12.sp)
    }

    if (state.watches.isEmpty() && !state.catalogueLoading) {
      Text(
        if (state.watchSearch.isBlank()) "No deals loaded yet. Tap Refresh."
        else "No matches for “${state.watchSearch}”. Try another name.",
        color = Muted,
        fontSize = 13.sp,
        modifier = Modifier.padding(top = 24.dp),
      )
    }

    LazyColumn(
      modifier = Modifier
        .weight(1f)
        .fillMaxWidth(),
      verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      items(state.watches, key = { it.productId }) { row ->
        Row(
          modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(if (row.selected) PanelDeep else Color.Transparent)
            .border(1.dp, if (row.selected) Lime.copy(alpha = 0.35f) else Line, RoundedCornerShape(12.dp))
            .clickable { viewModel.toggleWatch(row.productId) }
            .padding(horizontal = 8.dp, vertical = 6.dp),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Checkbox(
            checked = row.selected,
            onCheckedChange = { viewModel.toggleWatch(row.productId) },
            colors = CheckboxDefaults.colors(checkedColor = Lime, uncheckedColor = Muted, checkmarkColor = Ink),
          )
          Text(
            row.title,
            color = Cream,
            fontSize = 14.sp,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
          )
        }
      }
    }

    if (state.whyNot.isNotEmpty()) {
      Text("Why we didn’t buy", color = Muted, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
      state.whyNot.take(2).forEach { row ->
        val whenStr = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(row.at))
        Text(
          "$whenStr · ${row.title.ifBlank { row.productId }} — ${row.reason}",
          color = Muted,
          fontSize = 11.sp,
          maxLines = 2,
        )
      }
    }
  }
}

@Composable
private fun PaymentSection(state: ShellUiState, viewModel: AppViewModel) {
  val fieldColors = fieldColors()
  val method = state.paymentMethod
  CardBox {
    Text("Payment", color = Cream, fontSize = 16.sp, fontWeight = FontWeight.Bold)
    Text(
      "We’ll select this on Flipkart. Card uses saved card → OTP; COD opens payments.",
      color = Muted,
      fontSize = 12.sp,
    )
    Spacer(Modifier.height(4.dp))
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
      PaymentMethodChip("Card", selected = method == "card", modifier = Modifier.weight(1f)) {
        viewModel.setPaymentMethod("card")
      }
      PaymentMethodChip("COD", selected = method == "cod", modifier = Modifier.weight(1f)) {
        viewModel.setPaymentMethod("cod")
      }
    }
    Text(
      text = when (method) {
        "cod" -> "COD — we open Flipkart payments and select Cash on Delivery when available."
        else -> "Card — API Pay to bank OTP when a card is saved."
      },
      color = Lime,
      fontSize = 12.sp,
      fontWeight = FontWeight.Medium,
    )

    if (method == "card") {
      Text(
        "Saved only on this phone. You always type the OTP.",
        color = Muted,
        fontSize = 12.sp,
      )
      OutlinedTextField(
        value = state.cardNumber,
        onValueChange = viewModel::setCardNumber,
        modifier = Modifier.fillMaxWidth(),
        singleLine = true,
        label = { Text("Card number") },
        placeholder = { Text("1234 5678 9012 3456") },
        visualTransformation = CardNumberVisualTransformation,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        colors = fieldColors,
        shape = RoundedCornerShape(12.dp),
      )
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
          value = state.cardExpiry,
          onValueChange = viewModel::setCardExpiry,
          modifier = Modifier.weight(1f),
          singleLine = true,
          label = { Text("MM/YY") },
          placeholder = { Text("MM/YY") },
          visualTransformation = ExpiryVisualTransformation,
          keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
          colors = fieldColors,
          shape = RoundedCornerShape(12.dp),
        )
        OutlinedTextField(
          value = state.cardCvv,
          onValueChange = viewModel::setCardCvv,
          modifier = Modifier.weight(1f),
          singleLine = true,
          label = { Text("CVV") },
          placeholder = { Text("123") },
          visualTransformation = PasswordVisualTransformation(),
          keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword),
          colors = fieldColors,
          shape = RoundedCornerShape(12.dp),
        )
      }
      Text(
        text = if (state.hasCard) {
          "Saved on this phone — only used at checkout"
        } else {
          "Optional — without a card we open Flipkart payment for you"
        },
        color = if (state.hasCard) Lime else Muted,
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
      )
    }
  }
}

@Composable
private fun PaymentMethodChip(
  label: String,
  selected: Boolean,
  modifier: Modifier = Modifier,
  onClick: () -> Unit,
) {
  val bg = if (selected) Lime else Panel
  val fg = if (selected) Ink else Cream
  Box(
    modifier = modifier
      .clip(RoundedCornerShape(12.dp))
      .background(bg)
      .border(1.dp, if (selected) Lime else Line, RoundedCornerShape(12.dp))
      .clickable(onClick = onClick)
      .padding(vertical = 12.dp),
    contentAlignment = Alignment.Center,
  ) {
    Text(label, color = fg, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
  }
}

@Composable
private fun HelpScreen() {
  Column(
    modifier = Modifier
      .fillMaxSize()
      .verticalScroll(rememberScrollState())
      .padding(16.dp),
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    Text("How to use Tapworthy SuperCoins", color = Cream, fontSize = 20.sp, fontWeight = FontWeight.Bold)
    HelpStep("1", "Open the Flipkart tab and sign in once.")
    HelpStep("2", "Open Deals and tick a few products you want.")
    HelpStep("3", "Turn Auto checkout on (Home). Keep the app open.")
    HelpStep("4", "On Home, pick Card or COD. Save a card only if you want Card Pay.")
    HelpStep("5", "When a deal is live we open the Flipkart tab — you finish OTP / COD.")
    Spacer(Modifier.height(8.dp))
    Text("Privacy: api.tapworthy.in/privacy", color = Muted, fontSize = 12.sp)
  }
}

@Composable
private fun HelpStep(num: String, text: String) {
  Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
    Box(
      modifier = Modifier
        .size(28.dp)
        .clip(CircleShape)
        .background(Lime),
      contentAlignment = Alignment.Center,
    ) {
      Text(num, color = Ink, fontWeight = FontWeight.Bold, fontSize = 13.sp)
    }
    Text(text, color = Cream, fontSize = 14.sp, modifier = Modifier.padding(top = 4.dp))
  }
}

@Composable
private fun OnboardingOverlay(state: ShellUiState, viewModel: AppViewModel) {
  Box(
    modifier = Modifier
      .fillMaxSize()
      .background(Ink.copy(alpha = 0.96f))
      .padding(18.dp),
    contentAlignment = Alignment.Center,
  ) {
    Column(
      modifier = Modifier
        .fillMaxWidth()
        .clip(RoundedCornerShape(18.dp))
        .background(Brush.verticalGradient(listOf(Panel, Ink)))
        .border(1.dp, Line, RoundedCornerShape(18.dp))
        .padding(18.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      Text("${state.onboardStep + 1} of 4", color = Muted, fontSize = 11.sp, fontWeight = FontWeight.Bold)
      when (state.onboardStep) {
        0 -> {
          Text("Tapworthy SuperCoins", color = Cream, fontSize = 22.sp, fontWeight = FontWeight.Bold)
          Text(
            "Flipkart SuperCoin deals, auto checkout. When a deal you picked goes live, we open checkout — you enter the bank OTP.",
            color = Muted,
            fontSize = 14.sp,
          )
        }
        1 -> {
          Text("Pick your deals", color = Cream, fontSize = 22.sp, fontWeight = FontWeight.Bold)
          Text(
            "Choose only the products you want under My deals. Everything else is ignored.",
            color = Muted,
            fontSize = 14.sp,
          )
        }
        2 -> {
          Text("Turn Auto checkout on", color = Cream, fontSize = 22.sp, fontWeight = FontWeight.Bold)
          Text(
            "It stays off until you flip the switch. Sign in on the Flipkart tab first.",
            color = Muted,
            fontSize = 14.sp,
          )
        }
        else -> {
          Text("You’re ready", color = Cream, fontSize = 22.sp, fontWeight = FontWeight.Bold)
          Text(
            "Next: pick a few deals, then turn Auto checkout on when you want us listening.",
            color = Muted,
            fontSize = 14.sp,
          )
        }
      }
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
        if (state.onboardStep > 0) {
          TextButton(onClick = viewModel::onboardBack) {
            Text("Back", color = Muted)
          }
        }
        Spacer(Modifier.weight(1f))
        TextButton(onClick = viewModel::skipOnboarding) {
          Text(if (state.onboarded) "Close" else "Skip", color = Muted)
        }
        Button(
          onClick = {
            if (state.onboardStep >= 3) viewModel.finishOnboarding()
            else viewModel.onboardNext()
          },
          colors = ButtonDefaults.buttonColors(containerColor = Lime, contentColor = Ink),
        ) {
          Text(
            when {
              state.onboardStep < 3 -> "Continue"
              state.onboarded -> "Done"
              else -> "Choose deals"
            },
            fontWeight = FontWeight.Bold,
          )
        }
      }
    }
  }
}

@Composable
private fun StageStrip(state: ShellUiState, liveStatus: String? = null) {
  // Short flow: Alert → Offers/SC → Checkout ready (no payment steps yet).
  val steps = listOf(
    CheckoutStage.Alert,
    CheckoutStage.Offer,
    CheckoutStage.Checkout,
  )
  val activeIdx = when (state.stage) {
    CheckoutStage.Idle -> -1
    CheckoutStage.Alert -> 0
    CheckoutStage.Offer -> 1
    CheckoutStage.Checkout, CheckoutStage.Payment, CheckoutStage.Otp -> 2
    CheckoutStage.Failed, CheckoutStage.Cancelled -> 1
  }
  val title = stageTitle(state.stage)
  // Prefer live bridge status; never repeat watchingSummary / idle fluff under the title.
  val detail = when {
    state.stage == CheckoutStage.Idle && liveStatus.isNullOrBlank() -> null
    !liveStatus.isNullOrBlank() && !liveStatus.equals(title, ignoreCase = true) -> liveStatus.trim()
    else -> state.stageDetail.trim().takeIf { d ->
      d.isNotEmpty() &&
        !d.equals(title, ignoreCase = true) &&
        !d.equals(state.watchingSummary, ignoreCase = true) &&
        !d.startsWith("Watching ", ignoreCase = true)
    }
  }
  Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
    Text(title, color = Cream, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
    if (!detail.isNullOrBlank()) {
      Text(
        text = detail,
        color = if (liveStatus != null) Lime else Muted,
        fontSize = 11.sp,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
      )
    }
    Spacer(Modifier.height(4.dp))
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      steps.forEachIndexed { i, _ ->
        val color = when {
          state.stage == CheckoutStage.Failed || state.stage == CheckoutStage.Cancelled ->
            if (i == activeIdx) Danger else Line
          activeIdx < 0 -> Line
          i < activeIdx -> Muted
          i == activeIdx -> Lime
          else -> Line
        }
        Box(
          modifier = Modifier
            .weight(1f)
            .height(4.dp)
            .clip(RoundedCornerShape(999.dp))
            .background(color),
        )
      }
    }
  }
}

private fun stageTitle(stage: CheckoutStage): String = when (stage) {
  CheckoutStage.Idle -> "Waiting for a deal"
  CheckoutStage.Alert -> "Affiliate hop"
  CheckoutStage.Offer -> "Offers on product"
  CheckoutStage.Checkout -> "Ready on product"
  CheckoutStage.Payment, CheckoutStage.Otp -> "Ready on product"
  CheckoutStage.Failed -> "Couldn’t prepare deal"
  CheckoutStage.Cancelled -> "Deal went away"
}

@Composable
private fun CardBox(content: @Composable () -> Unit) {
  Column(
    modifier = Modifier
      .fillMaxWidth()
      .clip(RoundedCornerShape(14.dp))
      .background(Panel)
      .border(1.dp, Line, RoundedCornerShape(14.dp))
      .padding(12.dp),
    verticalArrangement = Arrangement.spacedBy(4.dp),
    content = { content() },
  )
}

@Composable
private fun fieldColors() = OutlinedTextFieldDefaults.colors(
  focusedBorderColor = Lime,
  unfocusedBorderColor = Line,
  focusedLabelColor = Lime,
  unfocusedLabelColor = Muted,
  focusedTextColor = Cream,
  unfocusedTextColor = Cream,
  cursorColor = Lime,
  focusedContainerColor = PanelDeep,
  unfocusedContainerColor = PanelDeep,
  focusedPlaceholderColor = Muted,
  unfocusedPlaceholderColor = Muted,
)

/** Digits in state → "1234 5678 …" on screen (cursor maps correctly). */
private object CardNumberVisualTransformation : VisualTransformation {
  override fun filter(text: AnnotatedString): TransformedText {
    val raw = text.text
    val out = buildString {
      raw.forEachIndexed { i, c ->
        append(c)
        if ((i + 1) % 4 == 0 && i != raw.lastIndex) append(' ')
      }
    }
    val offset = object : OffsetMapping {
      override fun originalToTransformed(offset: Int): Int {
        if (offset <= 0) return 0
        if (offset >= raw.length) return out.length
        return offset + offset / 4
      }

      override fun transformedToOriginal(offset: Int): Int {
        if (offset <= 0) return 0
        val spaces = (offset / 5)
        return (offset - spaces).coerceIn(0, raw.length)
      }
    }
    return TransformedText(AnnotatedString(out), offset)
  }
}

/** Digits in state (e.g. 0430) → "04/30" on screen. */
private object ExpiryVisualTransformation : VisualTransformation {
  override fun filter(text: AnnotatedString): TransformedText {
    val raw = text.text.take(4)
    val out = when {
      raw.length <= 2 -> raw
      else -> raw.substring(0, 2) + "/" + raw.substring(2)
    }
    val offset = object : OffsetMapping {
      override fun originalToTransformed(offset: Int): Int {
        val o = offset.coerceIn(0, raw.length)
        return if (o <= 2) o else o + 1
      }

      override fun transformedToOriginal(offset: Int): Int {
        val o = offset.coerceIn(0, out.length)
        return when {
          o <= 2 -> o
          else -> (o - 1).coerceAtMost(raw.length)
        }
      }
    }
    return TransformedText(AnnotatedString(out), offset)
  }
}
