package com.homealone;

import android.Manifest;
import android.app.AppOpsManager;
import android.app.AlarmManager;
import android.app.NotificationManager;
import android.app.usage.UsageEvents;
import android.app.usage.UsageStats;
import android.app.usage.UsageStatsManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.Process;
import android.provider.Settings;
import android.telephony.PhoneStateListener;
import android.telephony.TelephonyCallback;
import android.telephony.TelephonyManager;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.core.content.ContextCompat;

import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.WritableArray;
import com.facebook.react.bridge.WritableMap;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

public class UsageModule extends ReactContextBaseJavaModule {
  private static final String MODULE_NAME = "UsageModule";
  private static final String TAG = "UsageModule";
  private static final long LOOKBACK_MS = 24L * 60L * 60L * 1000L;

  private static final String CALL_PREFS = "homealone_call_state";
  private static final String CALL_EVENTS_KEY = "events";
  private static final long CALL_EVENT_TTL_MS = 24L * 60L * 60L * 1000L;
  private static final int MAX_CALL_EVENTS = 10;

  private final Object callEventLock = new Object();
  private TelephonyManager telephonyManager;
  private Object telephonyCallback;
  private PhoneStateListener phoneStateListener;
  private boolean callListenerPending = false;
  private boolean callListenerRegistered = false;
  private int lastCallState = TelephonyManager.CALL_STATE_IDLE;

  public UsageModule(ReactApplicationContext reactContext) {
    super(reactContext);
    // Best effort at startup. If permission has not been granted yet this is a
    // no-op; the public methods re-check and register later.
    ensureCallStateListener();
  }

  @Override
  public void invalidate() {
    unregisterCallStateListener();
    super.invalidate();
  }

  @NonNull
  @Override
  public String getName() {
    return MODULE_NAME;
  }

  @ReactMethod
  public void hasUsageAccess(Promise promise) {
    try {
      boolean allowed = hasUsageStatsPermission();
      Log.d(TAG, "hasUsageAccess -> " + allowed);
      promise.resolve(allowed);
    } catch (Exception e) {
      Log.e(TAG, "hasUsageAccess failed", e);
      promise.reject("USAGE_ACCESS_CHECK_FAILED", e);
    }
  }

  @ReactMethod
  public void openUsageAccessSettings() {
    Log.d(TAG, "Opening usage access settings");
    Intent intent = new Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS);
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    getReactApplicationContext().startActivity(intent);
  }

  @ReactMethod
  public void canScheduleExactAlarms(Promise promise) {
    try {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
        promise.resolve(true);
        return;
      }
      AlarmManager alarmManager = (AlarmManager)
        getReactApplicationContext().getSystemService(Context.ALARM_SERVICE);
      promise.resolve(alarmManager != null && alarmManager.canScheduleExactAlarms());
    } catch (Exception e) {
      promise.reject("EXACT_ALARM_CHECK_FAILED", e);
    }
  }

  @ReactMethod
  public void openExactAlarmSettings() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return;
    try {
      Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
      intent.setData(android.net.Uri.parse("package:" + getReactApplicationContext().getPackageName()));
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      getReactApplicationContext().startActivity(intent);
    } catch (Exception e) {
      Log.e(TAG, "Failed to open exact-alarm settings", e);
    }
  }

  @ReactMethod
  public void canUseFullScreenIntent(Promise promise) {
    try {
      if (Build.VERSION.SDK_INT < 34) {
        promise.resolve(true);
        return;
      }
      NotificationManager notificationManager = (NotificationManager)
        getReactApplicationContext().getSystemService(Context.NOTIFICATION_SERVICE);
      promise.resolve(notificationManager != null && notificationManager.canUseFullScreenIntent());
    } catch (Exception e) {
      promise.reject("FULL_SCREEN_INTENT_CHECK_FAILED", e);
    }
  }

  @ReactMethod
  public void openFullScreenIntentSettings() {
    if (Build.VERSION.SDK_INT < 34) return;
    try {
      Intent intent = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT);
      intent.setData(android.net.Uri.parse("package:" + getReactApplicationContext().getPackageName()));
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
      getReactApplicationContext().startActivity(intent);
    } catch (Exception e) {
      Log.e(TAG, "Failed to open full-screen intent settings", e);
    }
  }

  @ReactMethod
  public void getMostRecentForegroundUsage(Promise promise) {
    try {
      if (!hasUsageStatsPermission()) {
        Log.d(TAG, "getMostRecentForegroundUsage denied: usage permission missing");
        promise.reject("USAGE_ACCESS_NOT_GRANTED", "Usage access permission is not granted");
        return;
      }

      long now = System.currentTimeMillis();
      long start = now - LOOKBACK_MS;

      UsageStatsManager usm =
        (UsageStatsManager) getReactApplicationContext().getSystemService(Context.USAGE_STATS_SERVICE);

      if (usm == null) {
        Log.e(TAG, "UsageStatsManager unavailable");
        promise.reject("USAGE_STATS_UNAVAILABLE", "UsageStatsManager unavailable");
        return;
      }

      String packageName = null;
      long lastTimeUsed = 0L;
      long totalTimeInForeground = 0L;

      UsageEvents events = usm.queryEvents(start, now);
      UsageEvents.Event event = new UsageEvents.Event();

      while (events.hasNextEvent()) {
        events.getNextEvent(event);
        int type = event.getEventType();
        boolean interactionEvent = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
          && type == UsageEvents.Event.USER_INTERACTION;
        if (
          type == UsageEvents.Event.MOVE_TO_FOREGROUND
            || type == UsageEvents.Event.ACTIVITY_RESUMED
            || interactionEvent
        ) {
          long ts = event.getTimeStamp();
          if (ts > lastTimeUsed) {
            lastTimeUsed = ts;
            packageName = event.getPackageName();
          }
        }
      }

      if (lastTimeUsed == 0L) {
        List<UsageStats> stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, start, now);
        if (stats != null) {
          for (UsageStats stat : stats) {
            if (stat != null && stat.getLastTimeUsed() > lastTimeUsed) {
              lastTimeUsed = stat.getLastTimeUsed();
              packageName = stat.getPackageName();
              totalTimeInForeground = stat.getTotalTimeInForeground();
            }
          }
        }
      }

      WritableMap map = Arguments.createMap();
      map.putDouble("lastTimeUsed", (double) lastTimeUsed);
      map.putDouble("totalTimeInForeground", (double) totalTimeInForeground);
      map.putString("packageName", packageName == null ? "" : packageName);
      map.putBoolean("hasUsageAccess", true);
      Log.d(TAG, "getMostRecentForegroundUsage -> timestamp=" + lastTimeUsed);
      promise.resolve(map);
    } catch (Exception e) {
      Log.e(TAG, "getMostRecentForegroundUsage failed", e);
      promise.reject("USAGE_QUERY_FAILED", e);
    }
  }

  @ReactMethod
  public void getForegroundUsageWithTime(Promise promise) {
    try {
      if (!hasUsageStatsPermission()) {
        Log.d(TAG, "getForegroundUsageWithTime denied: usage permission missing");
        promise.reject("USAGE_ACCESS_NOT_GRANTED", "Usage access permission is not granted");
        return;
      }

      long now = System.currentTimeMillis();
      long start = now - LOOKBACK_MS;

      UsageStatsManager usm =
        (UsageStatsManager) getReactApplicationContext().getSystemService(Context.USAGE_STATS_SERVICE);

      if (usm == null) {
        Log.e(TAG, "UsageStatsManager unavailable");
        promise.reject("USAGE_STATS_UNAVAILABLE", "UsageStatsManager unavailable");
        return;
      }

      List<UsageStats> stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, start, now);
      String packageName = null;
      long lastTimeUsed = 0L;
      long totalTimeInForeground = 0L;

      if (stats != null) {
        for (UsageStats stat : stats) {
          if (stat == null) continue;
          if (stat.getLastTimeUsed() > lastTimeUsed) {
            lastTimeUsed = stat.getLastTimeUsed();
            packageName = stat.getPackageName();
            totalTimeInForeground = stat.getTotalTimeInForeground();
          }
        }
      }

      WritableMap map = Arguments.createMap();
      map.putString("packageName", packageName == null ? "" : packageName);
      map.putDouble("lastTimeUsed", (double) lastTimeUsed);
      map.putDouble("totalTimeInForeground", (double) totalTimeInForeground);
      Log.d(TAG, "getForegroundUsageWithTime -> timestamp=" + lastTimeUsed);
      promise.resolve(map);
    } catch (Exception e) {
      Log.e(TAG, "getForegroundUsageWithTime failed", e);
      promise.reject("USAGE_QUERY_FAILED", e);
    }
  }

  @ReactMethod
  public void getRecentForegroundUsage(int limit, Promise promise) {
    try {
      if (!hasUsageStatsPermission()) {
        Log.d(TAG, "getRecentForegroundUsage denied: usage permission missing");
        promise.reject("USAGE_ACCESS_NOT_GRANTED", "Usage access permission is not granted");
        return;
      }

      int maxCount = limit > 0 ? limit : 3;
      long now = System.currentTimeMillis();
      long start = now - LOOKBACK_MS;

      UsageStatsManager usm =
        (UsageStatsManager) getReactApplicationContext().getSystemService(Context.USAGE_STATS_SERVICE);

      if (usm == null) {
        Log.e(TAG, "UsageStatsManager unavailable");
        promise.reject("USAGE_STATS_UNAVAILABLE", "UsageStatsManager unavailable");
        return;
      }

      Map<String, Long> lastUsedByPackage = new HashMap<>();
      UsageEvents events = usm.queryEvents(start, now);
      UsageEvents.Event event = new UsageEvents.Event();

      while (events.hasNextEvent()) {
        events.getNextEvent(event);
        int type = event.getEventType();
        boolean interactionEvent = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
          && type == UsageEvents.Event.USER_INTERACTION;
        if (
          type == UsageEvents.Event.MOVE_TO_FOREGROUND
            || type == UsageEvents.Event.ACTIVITY_RESUMED
            || interactionEvent
        ) {
          long ts = event.getTimeStamp();
          String pkg = event.getPackageName();
          Long prev = lastUsedByPackage.get(pkg);
          if (prev == null || ts > prev) {
            lastUsedByPackage.put(pkg, ts);
          }
        }
      }

      Map<String, Long> fgByPackage = new HashMap<>();
      List<UsageStats> stats = usm.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, start, now);
      if (stats != null) {
        for (UsageStats stat : stats) {
          if (stat == null) continue;
          String pkg = stat.getPackageName();
          long ts = stat.getLastTimeUsed();
          Long prev = lastUsedByPackage.get(pkg);
          if (prev == null || ts > prev) {
            lastUsedByPackage.put(pkg, ts);
          }
          long existing = fgByPackage.containsKey(pkg) ? fgByPackage.get(pkg) : 0L;
          fgByPackage.put(pkg, existing + stat.getTotalTimeInForeground());
        }
      }

      List<Map.Entry<String, Long>> entries = new ArrayList<>(lastUsedByPackage.entrySet());
      entries.sort(
        (a, b) -> Long.compare(b.getValue(), a.getValue())
      );

      WritableArray array = Arguments.createArray();
      int count = Math.min(maxCount, entries.size());
      for (int i = 0; i < count; i += 1) {
        Map.Entry<String, Long> entry = entries.get(i);
        WritableMap map = Arguments.createMap();
        map.putString("packageName", entry.getKey());
        map.putDouble("lastTimeUsed", entry.getValue());
        map.putDouble("totalTimeInForeground", fgByPackage.containsKey(entry.getKey()) ? fgByPackage.get(entry.getKey()) : 0L);
        array.pushMap(map);
      }

      Log.d(TAG, "getRecentForegroundUsage -> count=" + count);
      promise.resolve(array);
    } catch (Exception e) {
      Log.e(TAG, "getRecentForegroundUsage failed", e);
      promise.reject("USAGE_QUERY_FAILED", e);
    }
  }

  /** Return only coarse, timestamped interaction evidence. Package names stay on-device. */
  @ReactMethod
  public void getRecentActivityEvents(double startAtMs, double endAtMs, Promise promise) {
    try {
      if (!hasUsageStatsPermission()) {
        promise.reject("USAGE_ACCESS_NOT_GRANTED", "Usage access permission is not granted");
        return;
      }
      long endAt = (long) endAtMs;
      long startAt = Math.max(0L, Math.min((long) startAtMs, endAt));
      UsageStatsManager manager = (UsageStatsManager)
        getReactApplicationContext().getSystemService(Context.USAGE_STATS_SERVICE);
      if (manager == null) {
        promise.reject("USAGE_STATS_UNAVAILABLE", "UsageStatsManager unavailable");
        return;
      }

      UsageEvents events = manager.queryEvents(startAt, endAt);
      UsageEvents.Event event = new UsageEvents.Event();
      WritableArray result = Arguments.createArray();
      Map<String, Boolean> seen = new HashMap<>();
      while (events != null && events.hasNextEvent()) {
        events.getNextEvent(event);
        int type = event.getEventType();
        String source = null;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
          && type == UsageEvents.Event.KEYGUARD_HIDDEN) {
          source = "device_unlock";
        } else {
          String packageName = event.getPackageName() == null ? "" : event.getPackageName().toLowerCase();
          if (packageName.isEmpty()
            || packageName.equals("com.homealone")
            || packageName.contains("launcher")
            || packageName.contains("systemui")
            || packageName.contains("keyguard")
            || packageName.contains("permissioncontroller")) {
            continue;
          }
          if ((Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
            && type == UsageEvents.Event.USER_INTERACTION)
          || type == UsageEvents.Event.MOVE_TO_FOREGROUND
          || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
            && type == UsageEvents.Event.ACTIVITY_RESUMED)) {
            source = "app_interaction";
          }
        }

        if (source != null) {
          long eventAt = event.getTimeStamp();
          String key = source + ":" + eventAt;
          if (seen.put(key, true) == null) {
            WritableMap item = Arguments.createMap();
            item.putDouble("activityAt", (double) eventAt);
            item.putString("source", source);
            result.pushMap(item);
          }
        }
      }
      promise.resolve(result);
    } catch (Exception e) {
      Log.e(TAG, "getRecentActivityEvents failed", e);
      promise.reject("USAGE_EVENTS_QUERY_FAILED", e);
    }
  }

  @ReactMethod
  public void getCurrentCallState(Promise promise) {
    try {
      ensureCallStateListener();

      int state = TelephonyManager.CALL_STATE_IDLE;
      if (hasCallStatePermission()) {
        if (telephonyManager == null) {
          telephonyManager =
            (TelephonyManager) getReactApplicationContext().getSystemService(Context.TELEPHONY_SERVICE);
        }
        if (telephonyManager != null) {
          state = telephonyManager.getCallState();
        }
      }

      AudioManager audioManager =
        (AudioManager) getReactApplicationContext().getSystemService(Context.AUDIO_SERVICE);
      int mode = audioManager != null ? audioManager.getMode() : AudioManager.MODE_NORMAL;

      String stateValue = "idle";
      if (state == TelephonyManager.CALL_STATE_RINGING) {
        stateValue = "ringing";
      } else if (state == TelephonyManager.CALL_STATE_OFFHOOK) {
        stateValue = "offhook";
      }

      String modeValue = "normal";
      if (mode == AudioManager.MODE_IN_CALL) {
        modeValue = "in_call";
      } else if (mode == AudioManager.MODE_IN_COMMUNICATION) {
        modeValue = "in_communication";
      } else if (mode == AudioManager.MODE_RINGTONE) {
        modeValue = "ringtone";
      }

      WritableMap map = Arguments.createMap();
      map.putString("state", stateValue);
      map.putString("mode", modeValue);
      Log.d(TAG, "getCurrentCallState -> state=" + stateValue + " mode=" + modeValue);
      promise.resolve(map);
    } catch (Exception e) {
      Log.e(TAG, "getCurrentCallState failed", e);
      promise.reject("CALL_STATE_QUERY_FAILED", e);
    }
  }

  @ReactMethod
  public void consumeCallEvents(Promise promise) {
    try {
      ensureCallStateListener();
      long now = System.currentTimeMillis();
      WritableArray result = Arguments.createArray();

      synchronized (callEventLock) {
        JSONArray stored = readStoredCallEvents();
        for (int i = 0; i < stored.length(); i += 1) {
          JSONObject entry = stored.optJSONObject(i);
          if (entry == null) continue;

          long eventAt = entry.optLong("eventAt", 0L);
          if (eventAt <= 0L || now - eventAt > CALL_EVENT_TTL_MS) {
            continue;
          }

          WritableMap map = Arguments.createMap();
          map.putString("eventId", entry.optString("eventId", ""));
          map.putDouble("eventAt", eventAt);
          map.putString("kind", entry.optString("kind", "answered"));
          result.pushMap(map);
        }

        getCallPrefs().edit().remove(CALL_EVENTS_KEY).apply();
      }

      Log.d(TAG, "consumeCallEvents -> count=" + result.size());
      promise.resolve(result);
    } catch (Exception e) {
      Log.e(TAG, "consumeCallEvents failed", e);
      promise.reject("CALL_EVENTS_QUERY_FAILED", e);
    }
  }

  private void ensureCallStateListener() {
    synchronized (this) {
      if (callListenerPending || callListenerRegistered) {
        return;
      }

      if (!hasCallStatePermission()) {
        return;
      }

      final Context context = getReactApplicationContext();
      telephonyManager = (TelephonyManager) context.getSystemService(Context.TELEPHONY_SERVICE);
      if (telephonyManager == null) {
        return;
      }

      callListenerPending = true;

      // PhoneStateListener (API < 31) must be created on a thread with a
      // Looper. Post to the main thread so this works on API 24-28 too.
      new Handler(Looper.getMainLooper()).post(() -> {
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            // TelephonyCallback is a base class; the listener methods live on
            // its nested interfaces.
            class CallStateCallback extends TelephonyCallback
              implements TelephonyCallback.CallStateListener {
              @Override
              public void onCallStateChanged(int state) {
                handleCallStateChanged(state);
              }
            }

            CallStateCallback callback = new CallStateCallback();
            telephonyCallback = callback;
            telephonyManager.registerTelephonyCallback(
              ContextCompat.getMainExecutor(context),
              callback
            );
          } else {
            // Posted on the main thread, so the no-arg constructor binds to
            // the main Looper on every supported API level.
            phoneStateListener = new PhoneStateListener() {
              @Override
              public void onCallStateChanged(int state, String phoneNumber) {
                handleCallStateChanged(state);
              }
            };
            telephonyManager.listen(phoneStateListener, PhoneStateListener.LISTEN_CALL_STATE);
          }

          lastCallState = telephonyManager.getCallState();
          callListenerRegistered = true;
          Log.d(TAG, "call-state listener registered");
        } catch (Exception e) {
          Log.e(TAG, "call-state listener registration failed", e);
        } finally {
          callListenerPending = false;
        }
      });
    }
  }

  private synchronized void unregisterCallStateListener() {
    try {
      if (telephonyManager != null) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && telephonyCallback != null) {
          telephonyManager.unregisterTelephonyCallback((TelephonyCallback) telephonyCallback);
        } else if (phoneStateListener != null) {
          telephonyManager.listen(phoneStateListener, PhoneStateListener.LISTEN_NONE);
        }
      }
    } catch (Exception e) {
      Log.e(TAG, "call-state listener unregister failed", e);
    }

    telephonyCallback = null;
    phoneStateListener = null;
    callListenerRegistered = false;
    callListenerPending = false;
  }

  private void handleCallStateChanged(int state) {
    int previous = lastCallState;
    lastCallState = state;

    if (state != TelephonyManager.CALL_STATE_OFFHOOK || previous == TelephonyManager.CALL_STATE_OFFHOOK) {
      return;
    }

    // RINGING -> OFFHOOK is an answered incoming call. IDLE -> OFFHOOK is an
    // outgoing call. Any other transition into OFFHOOK is still real activity.
    String kind = previous == TelephonyManager.CALL_STATE_RINGING ? "answered" : "outgoing";
    persistCallEvent(kind);
    Log.d(TAG, "call activity recorded kind=" + kind + " previous=" + previous);
  }

  private void persistCallEvent(String kind) {
    long now = System.currentTimeMillis();

    synchronized (callEventLock) {
      try {
        JSONArray stored = readStoredCallEvents();
        JSONArray next = new JSONArray();

        for (int i = 0; i < stored.length(); i += 1) {
          JSONObject entry = stored.optJSONObject(i);
          if (entry == null) continue;
          long eventAt = entry.optLong("eventAt", 0L);
          if (eventAt > 0L && now - eventAt <= CALL_EVENT_TTL_MS) {
            next.put(entry);
          }
        }

        JSONObject event = new JSONObject();
        event.put("eventId", "call-" + now + "-" + kind + "-" + UUID.randomUUID().toString().substring(0, 8));
        event.put("eventAt", now);
        event.put("kind", kind);
        next.put(event);

        JSONArray capped = new JSONArray();
        int start = Math.max(0, next.length() - MAX_CALL_EVENTS);
        for (int i = start; i < next.length(); i += 1) {
          JSONObject entry = next.optJSONObject(i);
          if (entry != null) capped.put(entry);
        }

        getCallPrefs().edit().putString(CALL_EVENTS_KEY, capped.toString()).apply();
      } catch (Exception e) {
        Log.e(TAG, "persistCallEvent failed", e);
      }
    }
  }

  private JSONArray readStoredCallEvents() {
    try {
      String raw = getCallPrefs().getString(CALL_EVENTS_KEY, "[]");
      return new JSONArray(raw == null ? "[]" : raw);
    } catch (Exception e) {
      Log.e(TAG, "readStoredCallEvents failed", e);
      return new JSONArray();
    }
  }

  private SharedPreferences getCallPrefs() {
    return getReactApplicationContext().getSharedPreferences(CALL_PREFS, Context.MODE_PRIVATE);
  }

  private boolean hasCallStatePermission() {
    return (
      ContextCompat.checkSelfPermission(
        getReactApplicationContext(),
        Manifest.permission.READ_PHONE_STATE
      ) == PackageManager.PERMISSION_GRANTED
    );
  }

  private boolean hasUsageStatsPermission() {
    AppOpsManager appOps =
      (AppOpsManager) getReactApplicationContext().getSystemService(Context.APP_OPS_SERVICE);
    if (appOps == null) return false;

    String packageName = getReactApplicationContext().getPackageName();
    int uid = Process.myUid();
    int mode;

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      mode = appOps.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, uid, packageName);
    } else {
      mode = appOps.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, uid, packageName);
    }

    return mode == AppOpsManager.MODE_ALLOWED;
  }
}
