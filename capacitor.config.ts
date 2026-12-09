import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'app.capgo.mapp',
  appName: 'Forgr',
  webDir: 'dist',
  // No fixed backgroundColor: iOS then uses systemBackground (white or black,
  // like the launch screen) and MainActivity paints Android's WebView to match
  // the theme, so launch and rotation never flash the old purple.
  ios: {
    // Long-pressing a link opens our own actions, not a Safari preview.
    allowsLinkPreview: false,
    // The shell is a fixed layout: only its inner panes scroll, so the page
    // itself must never rubber-band.
    scrollEnabled: false,
  },
  server: {
    androidScheme: 'https',
  },
  plugins: {
    CapacitorUpdater: {
      autoUpdate: true,
      defaultChannel: 'production',
      appReadyTimeout: 10000,
    },
    SecureStoragePlugin: {},
    Keyboard: {
      resize: 'native',
    },
    // Capacitor 9 defaults Android to 'native' insets, which stops the WebView
    // from exposing the safe-area insets that src/styles.css reads. Keep the
    // Capacitor 8 behavior.
    SystemBars: {
      insetsHandling: 'css',
    },
  },
};

export default config;
