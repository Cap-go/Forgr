package app.capgo.mapp;

import android.app.AlarmManager;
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
import java.util.Iterator;
import org.json.JSONArray;
import org.json.JSONObject;

/** Interactive custom Home Screen widget backed by @capgo/capacitor-widget-kit SVG templates. */
public class ForgrCustomWidget extends AppWidgetProvider {

    private static final String SURFACE_HOME_SCREEN = "homeScreen";
    private static final String ACTION_TIMER_TICK = "app.capgo.mapp.ACTION_CUSTOM_WIDGET_TIMER_TICK";
    private static final int TIMER_ALARM_REQUEST_CODE = 94101;
    private static final long TIMER_REFRESH_INTERVAL_MS = 30_000L;
    private static final int FALLBACK_WIDTH_PX = 720;
    private static final int FALLBACK_HEIGHT_PX = 360;
    private static final int[] ACTION_BUTTON_IDS = new int[] {
        R.id.custom_action_0,
        R.id.custom_action_1,
        R.id.custom_action_2,
        R.id.custom_action_3,
        R.id.custom_action_4,
        R.id.custom_action_5,
        R.id.custom_action_6,
        R.id.custom_action_7,
    };

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] appWidgetIds) {
        long nextTriggerAt = Long.MAX_VALUE;
        for (int appWidgetId : appWidgetIds) {
            long widgetTrigger = update(context, manager, appWidgetId);
            if (widgetTrigger > 0L && widgetTrigger < nextTriggerAt) {
                nextTriggerAt = widgetTrigger;
            }
        }
        if (appWidgetIds.length > 0 && nextTriggerAt != Long.MAX_VALUE) {
            scheduleTimerRefresh(context, nextTriggerAt);
        } else {
            cancelTimerRefresh(context);
        }
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager, int appWidgetId, Bundle newOptions) {
        super.onAppWidgetOptionsChanged(context, manager, appWidgetId, newOptions);
        int[] allIds = manager.getAppWidgetIds(new ComponentName(context, ForgrCustomWidget.class));
        onUpdate(context, manager, allIds.length > 0 ? allIds : new int[] { appWidgetId });
    }

    @Override
    public void onDisabled(Context context) {
        super.onDisabled(context);
        cancelTimerRefresh(context);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        if (intent == null) return;
        String action = intent.getAction();
        if (!CapgoWidgetKitConstants.ACTION_TEMPLATE_STORE_CHANGED.equals(action)
            && !ACTION_TIMER_TICK.equals(action)) {
            return;
        }
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        int[] ids = manager.getAppWidgetIds(new ComponentName(context, ForgrCustomWidget.class));
        if (ids.length == 0) {
            cancelTimerRefresh(context);
            return;
        }
        onUpdate(context, manager, ids);
    }

    private long update(Context context, AppWidgetManager manager, int appWidgetId) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.forgr_custom_widget);
        long nextTriggerAt = 0L;
        try {
            CapgoTemplateWidgetBridge bridge = new CapgoTemplateWidgetBridge(context);
            JSONArray activities = bridge.listActivities();
            JSONObject activity = selectActiveWidget(activities);
            if (activity == null) {
                renderEmpty(context, views, appWidgetId);
                manager.updateAppWidget(appWidgetId, views);
                return 0L;
            }

            String activityId = activity.optString("activityId", "");
            long renderAtMs = System.currentTimeMillis();
            JSONObject layout = bridge.resolveLayout(activityId, SURFACE_HOME_SCREEN);
            if (layout == null) {
                renderEmpty(context, views, appWidgetId);
                manager.updateAppWidget(appWidgetId, views);
                return 0L;
            }

            nextTriggerAt = nextRunningTimerTriggerAt(activity, renderAtMs);

            JSONObject definition = activity.optJSONObject("definition");
            JSONObject metadata = definition != null ? definition.optJSONObject("metadata") : null;
            String bgHex = metadata != null ? metadata.optString("backgroundColor", "#1C1C1E") : "#1C1C1E";
            String appId = metadata != null && !metadata.isNull("appId") ? metadata.optString("appId", "") : "";
            tint(views, R.id.custom_widget_root, parseColor(bgHex), R.drawable.widget_bg);

            String openUrl = activity.optString("openUrl", "");
            if (openUrl.isEmpty()) {
                openUrl = "mapp://widget?id=" + Uri.encode(activityId);
            }
            views.setOnClickPendingIntent(R.id.custom_widget_root, launchUrlIntent(context, appWidgetId * 20, openUrl));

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
            if (hotspots != null) {
                for (int i = 0; i < hotspots.length() && visibleActions < ACTION_BUTTON_IDS.length; i += 1) {
                    JSONObject hotspot = hotspots.optJSONObject(i);
                    if (hotspot == null) continue;
                    String actionId = hotspot.optString("actionId", "");
                    if (actionId.isEmpty() && !"link".equals(hotspot.optString("role", ""))) {
                        continue;
                    }
                    int viewId = ACTION_BUTTON_IDS[visibleActions];
                    views.setViewVisibility(viewId, View.VISIBLE);
                    String label = hotspot.optString("label", "");
                    views.setTextViewText(viewId, label.isEmpty() ? actionId : label);
                    views.setOnClickPendingIntent(
                        viewId,
                        hotspotIntent(context, appWidgetId, visibleActions + 1, activityId, appId, hotspot)
                    );
                    visibleActions += 1;
                }
            }
            for (int slot = visibleActions; slot < ACTION_BUTTON_IDS.length; slot += 1) {
                views.setViewVisibility(ACTION_BUTTON_IDS[slot], View.GONE);
            }
            views.setViewVisibility(R.id.custom_widget_actions, visibleActions > 0 ? View.VISIBLE : View.GONE);
            views.setViewVisibility(R.id.custom_widget_actions_row_2, visibleActions > 4 ? View.VISIBLE : View.GONE);
        } catch (Exception ignored) {
            renderEmpty(context, views, appWidgetId);
            nextTriggerAt = 0L;
        }
        manager.updateAppWidget(appWidgetId, views);
        return nextTriggerAt;
    }

    private void renderEmpty(Context context, RemoteViews views, int appWidgetId) {
        tint(views, R.id.custom_widget_root, parseColor("#1C1C1E"), R.drawable.widget_bg);
        views.setViewVisibility(R.id.custom_widget_empty, View.VISIBLE);
        views.setViewVisibility(R.id.custom_widget_image, View.GONE);
        views.setViewVisibility(R.id.custom_widget_actions, View.GONE);
        views.setViewVisibility(R.id.custom_widget_actions_row_2, View.GONE);
        views.setOnClickPendingIntent(R.id.custom_widget_root, launchUrlIntent(context, appWidgetId * 20, "mapp://widget"));
    }

    private static long nextRunningTimerTriggerAt(JSONObject activity, long nowMs) {
        JSONObject timers = activity.optJSONObject("timers");
        if (timers == null) return 0L;
        long earliest = Long.MAX_VALUE;
        Iterator<String> keys = timers.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            JSONObject timer = timers.optJSONObject(key);
            if (timer == null || !"running".equals(timer.optString("status"))) continue;
            long startedAt = timer.optLong("startedAt", 0L);
            long durationMs = timer.optLong("durationMs", 0L);
            long baseElapsedMs = Math.max(0L, timer.optLong("elapsedMs", 0L));
            if (startedAt <= 0L || durationMs <= 0L) continue;
            long elapsedMs = baseElapsedMs + Math.max(0L, nowMs - startedAt);
            long remainingMs = durationMs - elapsedMs;
            if (remainingMs <= 0L) continue;
            long delayMs = Math.max(1_000L, Math.min(TIMER_REFRESH_INTERVAL_MS, remainingMs + 250L));
            long triggerAt = Math.max(System.currentTimeMillis() + 1_000L, nowMs + delayMs);
            if (triggerAt < earliest) earliest = triggerAt;
        }
        return earliest == Long.MAX_VALUE ? 0L : earliest;
    }

    private static PendingIntent timerTickIntent(Context context) {
        Intent intent = new Intent(context, ForgrCustomWidget.class).setAction(ACTION_TIMER_TICK);
        return PendingIntent.getBroadcast(
            context,
            TIMER_ALARM_REQUEST_CODE,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private static void scheduleTimerRefresh(Context context, long triggerAtMillis) {
        AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarmManager == null) return;
        PendingIntent pending = timerTickIntent(context);
        alarmManager.cancel(pending);
        alarmManager.setAndAllowWhileIdle(AlarmManager.RTC, triggerAtMillis, pending);
    }

    private static void cancelTimerRefresh(Context context) {
        AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarmManager == null) return;
        alarmManager.cancel(timerTickIntent(context));
    }

    private static JSONObject selectActiveWidget(JSONArray activities) {
        JSONObject firstFallback = null;
        for (int i = 0; i < activities.length(); i += 1) {
            JSONObject item = activities.optJSONObject(i);
            if (item == null || !"active".equals(item.optString("status"))) continue;
            JSONObject def = item.optJSONObject("definition");
            JSONObject meta = def != null ? def.optJSONObject("metadata") : null;
            if (meta != null && meta.optBoolean("isDefault", false)) return item;
            if (firstFallback == null && (meta == null || !meta.has("isDefault"))) {
                firstFallback = item;
            }
        }
        return firstFallback;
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
        JSONObject payload = hotspot.optJSONObject("payload");
        if ("link".equals(hotspot.optString("role", ""))) {
            Intent intent = new Intent(context, ForgrWidgetLinkActivity.class)
                .putExtra(CapgoWidgetKitConstants.EXTRA_ACTIVITY_ID, activityId)
                .putExtra(CapgoWidgetKitConstants.EXTRA_ACTION_ID, actionId)
                .putExtra(ForgrWidgetLinkActivity.EXTRA_APP_ID, appId != null ? appId : "");
            if (!sourceId.isEmpty()) {
                intent.putExtra(CapgoWidgetKitConstants.EXTRA_SOURCE_ID, sourceId);
            }
            if (payload != null) {
                intent.putExtra(CapgoWidgetKitConstants.EXTRA_PAYLOAD_JSON, payload.toString());
            }
            return PendingIntent.getActivity(
                context,
                appWidgetId * 20 + slot,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );
        }

        Intent intent = new Intent(context, CapgoTemplateActionReceiver.class)
            .setAction(CapgoWidgetKitConstants.ACTION_PERFORM_TEMPLATE_ACTION)
            .setData(Uri.parse("forgr-widget-action://" + appWidgetId + "/" + slot))
            .putExtra(CapgoWidgetKitConstants.EXTRA_ACTIVITY_ID, activityId)
            .putExtra(CapgoWidgetKitConstants.EXTRA_ACTION_ID, actionId);
        if (!sourceId.isEmpty()) {
            intent.putExtra(CapgoWidgetKitConstants.EXTRA_SOURCE_ID, sourceId);
        }
        if (payload != null) {
            intent.putExtra(CapgoWidgetKitConstants.EXTRA_PAYLOAD_JSON, payload.toString());
        }
        int requestCode = appWidgetId * 20 + 10 + slot;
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
        int fallback = Color.parseColor("#1C1C1E");
        if (hex == null) return fallback;
        String clean = hex.trim();
        if (clean.startsWith("#")) {
            clean = clean.substring(1);
        }
        int len = clean.length();
        if (len != 3 && len != 6 && len != 8) return fallback;
        for (int i = 0; i < len; i++) {
            if (Character.digit(clean.charAt(i), 16) < 0) return fallback;
        }
        try {
            if (len == 3) {
                int r = Character.digit(clean.charAt(0), 16) * 17;
                int g = Character.digit(clean.charAt(1), 16) * 17;
                int b = Character.digit(clean.charAt(2), 16) * 17;
                return Color.rgb(r, g, b);
            }
            if (len == 6) {
                return Color.parseColor("#" + clean);
            }
            long rgba = Long.parseLong(clean, 16);
            int r = (int) ((rgba >> 24) & 0xFF);
            int g = (int) ((rgba >> 16) & 0xFF);
            int b = (int) ((rgba >> 8) & 0xFF);
            int a = (int) (rgba & 0xFF);
            return Color.argb(a, r, g, b);
        } catch (IllegalArgumentException error) {
            return fallback;
        }
    }
}
