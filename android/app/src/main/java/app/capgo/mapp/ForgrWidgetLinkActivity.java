package app.capgo.mapp;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import app.capgo.widgetkit.CapgoWidgetKit;
import app.capgo.widgetkit.CapgoWidgetKitConstants;
import org.json.JSONObject;

/**
 * Non-exported internal trampoline for Android custom-widget link hotspots.
 * Executes the declarative widget action in native storage before launching
 * MainActivity with an action-free navigation URI so outside deep links
 * cannot trigger widget mutations or spoof hotspot payloads.
 */
public class ForgrWidgetLinkActivity extends Activity {

    static final String EXTRA_APP_ID = "appId";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Intent incoming = getIntent();
        if (incoming != null) {
            String activityId = incoming.getStringExtra(CapgoWidgetKitConstants.EXTRA_ACTIVITY_ID);
            String actionId = incoming.getStringExtra(CapgoWidgetKitConstants.EXTRA_ACTION_ID);
            String sourceId = incoming.getStringExtra(CapgoWidgetKitConstants.EXTRA_SOURCE_ID);
            String payloadJson = incoming.getStringExtra(CapgoWidgetKitConstants.EXTRA_PAYLOAD_JSON);
            String appId = incoming.getStringExtra(EXTRA_APP_ID);

            if (activityId != null && !activityId.isEmpty() && actionId != null && !actionId.isEmpty()) {
                try {
                    JSONObject payload = payloadJson != null && !payloadJson.isEmpty()
                        ? new JSONObject(payloadJson)
                        : null;
                    new CapgoWidgetKit(this).performTemplateAction(activityId, actionId, sourceId, payload);
                } catch (Exception ignored) {
                    // Proceed opening the target screen even if the widget activity was already removed.
                }
            }

            StringBuilder url = new StringBuilder();
            if (appId != null && !appId.isEmpty()) {
                url.append("mapp://open?app=").append(Uri.encode(appId));
                if (activityId != null && !activityId.isEmpty()) {
                    url.append("&widget=").append(Uri.encode(activityId));
                }
            } else if (activityId != null && !activityId.isEmpty()) {
                url.append("mapp://widget?id=").append(Uri.encode(activityId));
            } else {
                url.append("mapp://widget");
            }

            Intent launch = new Intent(Intent.ACTION_VIEW, Uri.parse(url.toString()));
            launch.setClass(this, MainActivity.class);
            launch.addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP
            );
            startActivity(launch);
        }
        finish();
    }
}
