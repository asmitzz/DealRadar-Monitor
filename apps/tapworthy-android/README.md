# Tapworthy Android (Buy on Alert)

Kotlin / Jetpack Compose + Flipkart WebView. Package `in.tapworthy.supercoin`.

## UX (0.2.2+)

- **Home** — Auto checkout toggle (default **off**), pause, phone alerts, Flipkart WebView
- **My deals** — full-screen pick list + search (not “watches”)
- **Card** — optional card for faster OTP path (on-device only)
- **Help** — plain steps

Auto-buy stays **off** after install / onboarding until the user turns it on.

## Build

```bash
cd apps/tapworthy-android
./gradlew assembleDebug
cp app/build/outputs/apk/debug/app-debug.apk dist/tapworthy-0.2.2-debug.apk
```

Install: `adb install -r dist/tapworthy-0.2.2-debug.apk`

## First run

1. Finish / skip onboarding (Auto checkout stays off).
2. **My deals** → pick a few products.
3. Sign in to Flipkart on **Home**.
4. Turn **Auto checkout** on. Keep the app open. You enter OTP.
