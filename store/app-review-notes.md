# App Review notes: Forgr (iOS)

Source of truth for the App Review notes. Nothing in the release pipeline sets
them, so paste the block below into App Store Connect > App Review Information >
Notes on every submission (keep any other notes, such as test steps, alongside it).
Native releases are submitted for review automatically by the release workflow,
so the notes must be in place before a native release starts (see "App Review
notes" in the README, which also covers what may ship as a live update).

## Live updates disclosure (Capgo)

```
Live updates disclosure (Capgo):
Forgr is built with Capacitor and uses Capgo (capgo.app), a live update service, so we can ship bug fixes quickly between App Store releases. Live updates only replace the app's web layer (HTML, CSS and JavaScript run by WKWebView). They never download or run native code, never change the app's primary purpose, and never add features or permissions that were not reviewed. Any change to native code, permissions or the app's purpose ships as a new build through App Review. The app states this to users in Settings > Live updates (tap the profile button at the top of the home screen to open Settings). This follows section 3.3.1(B) of the Apple Developer Program License Agreement and App Review Guidelines 2.5.2 and 2.5.19.
```

The in-app text lives in `src/ui/shell.ts` (`LIVE_UPDATES_DISCLOSURE`, shown in
the Settings sheet above About). Keep both in sync.
