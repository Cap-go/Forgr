package app.capgo.mapp;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.widget.RemoteViews;
import app.capgo.widgetkit.CapgoTemplateActionReceiver;
import app.capgo.widgetkit.CapgoTemplateSvgBitmapRenderer;
import app.capgo.widgetkit.CapgoTemplateWidgetBridge;
import app.capgo.widgetkit.CapgoWidgetKitConstants;
import org.json.JSONArray;
import org.json.JSONObject;

/** Interactive custom Home Screen widget backed by @capgo/capacitor-widget-kit SVG templates. */
public class ForgrCustomWidget extends AppWidgetProvider {

    private static final String SURFACE_HOME_SCREEN = "homeScreen";
    private static final int FALLBACK_WIDTH_PX = 720;
    private static final int FALLBACK_HEIGHT_PX = 360;
    private static final int[] ACTION_BUTTON_IDS = new int[] {
        R.id.custom_action_0,
        R.id.custom_action_1,
        R.id.custom_action_2,
        R.id.custom_action_3,
    };

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        for (int appWidgetId : appWidgetIds) {
            update(context, manager, appWidgetId);
        }
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager, int appWidgetId, Bundle newOptions) {
        super.onAppWidgetOptionsChanged(context, manager, appWidgetId, newOptions);
        update(context, manager, appWidgetId);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (intent == null || !CapgoWidgetKitConstants.ACTION_TEMPLATE_STORE_CHANGED.equals(intent.getAction())) {
            return;
        }
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        int[] ids = manager.getAppWidgetIds(new ComponentName(context, ForgrCustomWidget.class));
        onUpdate(context, manager, ids);
    }

    private void update(Context context, AppWidgetManager manager, int appWidgetId) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.forgr_custom_widget);
        try {
            CapgoTemplateWidgetBridge bridge = new CapgoTemplateWidgetBridge(context);
            JSONArray activities = bridge.listActivities();
            JSONObject activity = selectActiveWidget(activities);
            if (activity == null) {
                renderEmpty(context, views, appWidgetId);
                manager.updateAppWidget(appWidgetId, views);
                return;
            }

            String activityId = activity.optString("activityId", "");
            JSONObject layout = bridge.resolveLayout(activityId, SURFACE_HOME_SCREEN);
            if (layout == null) {
                renderEmpty(context, views, appWidgetId);
                manager.updateAppWidget(appWidgetId, views);
                return;
            }

            JSONObject definition = activity.optJSONObject("definition");
            JSONObject metadata = definition != null ? definition.optJSONObject("metadata") : null;
            String bgHex = metadata != null ? metadata.optString("backgroundColor", "#1C1C1E") : "#1C1C1E";
            String appId = metadata != null && !metadata.isNull("appId") ? metadata.optString("appId", "") : "";
            tint(views, R.id.custom_widget_root, parseColor(bgHex), R.drawable.widget_bg);

            String openUrl = activity.optString("openUrl", "");
            if (openUrl.isEmpty()) {
                openUrl = "mapp://widget?id=" + Uri.encode(activityId);
            }
            views.setOnClickPendingIntent(R.id.custom_widget_root, launchUrlIntent(context, appWidgetId * 10, openUrl));

            views.setViewVisibility(R.id.custom_widget_empty, View.GONE);
            views.setViewVisibility(R.id.custom_widget_image, View.VISIBLE);

            try {
                Bitmap bitmap = CapgoTemplateSvgBitmapRenderer.renderForWidget(
                    context,
                    manager,
                    appWidgetId,
                    layout,
                    FALLBACK_WIDTH_PX,
                    FALLBACK_HEIGHT_PX
                );
                views.setImageViewBitmap(R.id.custom_widget_image, bitmap);
            } catch (Exception ignored) {
                views.setImageViewResource(R.id.custom_widget_image, android.R.color.transparent);
            }

            JSONArray hotspots = layout.optJSONArray("hotspots");
            int visibleActions = 0;
            for (int i = 0; i < ACTION_BUTTON_IDS.length; i += 1) {
                int viewId = ACTION_BUTTON_IDS[i];
                JSONObject hotspot = hotspots != null ? hotspots.optJSONObject(i) : null;
                if (hotspot == null) {
                    views.setViewVisibility(viewId, View.GONE);
                    continue;
                }
                String actionId = hotspot.optString("actionId", "");
                if (actionId.isEmpty() && !"link".equals(hotspot.optString("role", ""))) {
                    views.setViewVisibility(viewId, View.GONE);
                    continue;
                }
                visibleActions += 1;
                views.setViewVisibility(viewId, View.VISIBLE);
                String label = hotspot.optString("label", "");
                views.setTextViewText(viewId, label.isEmpty() ? actionId : label);
                views.setOnClickPendingIntent(
                    viewId,
                    hotspotIntent(context, appWidgetId, i + 1, activityId, appId, hotspot)
                );
            }
            views.setViewVisibility(R.id.custom_widget_actions, visibleActions > 0 ? View.VISIBLE : View.GONE);
        } catch (Exception ignored) {
            renderEmpty(context, views, appWidgetId);
        }
        manager.updateAppWidget(appWidgetId, views);
    }

    private void renderEmpty(Context context, RemoteViews views, int appWidgetId) {
        tint(views, R.id.custom_widget_root, parseColor("#1C1C1E"), R.drawable.widget_bg);
        views.setViewVisibility(R.id.custom_widget_empty, View.VISIBLE);
        views.setViewVisibility(R.id.custom_widget_image, View.GONE);
        views.setViewVisibility(R.id.custom_widget_actions, View.GONE);
        views.setOnClickPendingIntent(R.id.custom_widget_root, launchUrlIntent(context, appWidgetId * 10, "mapp://widget"));
    }

    private static JSONObject selectActiveWidget(JSONArray activities) {
        JSONObject firstActive = null;
        for (int i = 0; i < activities.length(); i += 1) {
            JSONObject item = activities.optJSONObject(i);
            if (item == null || !"active".equals(item.optString("status"))) continue;
            if (firstActive == null) firstActive = item;
            JSONObject def = item.optJSONObject("definition");
            JSONObject meta = def != null ? def.optJSONObject("metadata") : null;
            if (meta != null && meta.optBoolean("isDefault", false)) return item;
        }
        return firstActive;
    }

    private static PendingIntent hotspotIntent(
        Context context,
        int appWidgetId,
        int slot,
        String activityId,
        String appId,
        JSONObject hotspot
    ) {
        String actionId = hotspot.optString("actionId", "");
        String sourceId = hotspot.optString("id", "");
        if ("link".equals(hotspot.optString("role", ""))) {
            StringBuilder url = new StringBuilder();
            if (appId != null && !appId.isEmpty()) {
                url.append("mapp://open?app=").append(Uri.encode(appId)).append("&widget=").append(Uri.encode(activityId));
            } else {
                url.append("mapp://widget?id=").append(Uri.encode(activityId));
            }
            if (!actionId.isEmpty()) url.append("&action=").append(Uri.encode(actionId));
            if (!sourceId.isEmpty()) url.append("&source=").append(Uri.encode(sourceId));
            return launchUrlIntent(context, appWidgetId * 10 + slot, url.toString());
        }

        Intent intent = new Intent(context, CapgoTemplateActionReceiver.class)
            .setAction(CapgoWidgetKitConstants.ACTION_PERFORM_TEMPLATE_ACTION)
            .putExtra(CapgoWidgetKitConstants.EXTRA_ACTIVITY_ID, activityId)
            .putExtra(CapgoWidgetKitConstants.EXTRA_ACTION_ID, actionId);
        if (!sourceId.isEmpty()) {
            intent.putExtra(CapgoWidgetKitConstants.EXTRA_SOURCE_ID, sourceId);
        }
        JSONObject payload = hotspot.optJSONObject("payload");
        if (payload != null) {
            intent.putExtra(CapgoWidgetKitConstants.EXTRA_PAYLOAD_JSON, payload.toString());
        }
        int requestCode = (appWidgetId + ":" + activityId + ":" + actionId + ":" + sourceId).hashCode();
        return PendingIntent.getBroadcast(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private static PendingIntent launchUrlIntent(Context context, int requestCode, String url) {
        Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
        intent.setPackage(context.getPackageName());
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private static void tint(RemoteViews views, int viewId, int color, int background) {
        views.setInt(viewId, "setBackgroundResource", background);
        if (Build.VERSION.SDK_INT >= 31) {
            views.setColorStateList(viewId, "setBackgroundTintList", ColorStateList.valueOf(color));
        }
    }

    private static int parseColor(String hex) {
        try {
            return Color.parseColor(hex);
        } catch (IllegalArgumentException error) {
            return Color.parseColor("#1C1C1E");
        }
    }
}
