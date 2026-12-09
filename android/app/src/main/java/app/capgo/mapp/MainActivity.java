package app.capgo.mapp;

import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
        paintSystemBarArea(getResources().getConfiguration());
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        paintSystemBarArea(newConfig);
    }

    /**
     * On WebViews older than 140 Capacitor pads the WebView instead of drawing
     * under the system bars; paint that strip (and the WebView itself) with
     * the app background.
     */
    private void paintSystemBarArea(Configuration config) {
        boolean dark = (config.uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        int background = dark ? Color.BLACK : Color.parseColor("#F2F2F7");
        getWindow().getDecorView().setBackgroundColor(background);
        // The WebView shows this color before the first paint and during rotation:
        // match the app background so there is no white or off-theme flash.
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().setBackgroundColor(background);
        }
    }
}
