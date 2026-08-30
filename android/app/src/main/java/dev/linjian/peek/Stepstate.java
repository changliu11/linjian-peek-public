package dev.linjian.peek;

import android.content.Context;
import android.content.SharedPreferences;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;

import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 计步层：系统 TYPE_STEP_COUNTER 传感器给的是"开机以来累计步数"，
 * 这里换算成"今日步数"：本地存一个"今天零点时的累计值"作为基线，
 * 每次传感器回调时 今日步数 = 当前累计值 - 基线值。
 * 跨天或设备重启（累计值比基线还小）时会自动重设基线。
 * 需要 CompanionService 在 onStartCommand 里调用 register()，
 * 在 onDestroy 里调用 unregister()。
 */
public class StepState {
    private static final String PREFS = AppPrefs.PREFS;
    private static final String KEY_BASELINE = "step_baseline_count";
    private static final String KEY_BASELINE_DATE = "step_baseline_date";
    private static final String KEY_LATEST_TOTAL = "step_latest_total";
    private static final String KEY_LATEST_TODAY = "step_latest_today";
    private static final String KEY_SENSOR_READY = "step_sensor_ready";

    private static volatile SensorEventListener listener;

    /** 在前台服务启动时调用一次，开始监听计步传感器。 */
    public static void register(Context ctx) {
        try {
            SensorManager sm = (SensorManager) ctx.getApplicationContext().getSystemService(Context.SENSOR_SERVICE);
            if (sm == null) { setReady(ctx, false); return; }
            Sensor sensor = sm.getDefaultSensor(Sensor.TYPE_STEP_COUNTER);
            if (sensor == null) { setReady(ctx, false); return; }
            if (listener != null) return; // 已经注册过，不重复注册

            final Context appCtx = ctx.getApplicationContext();
            listener = new SensorEventListener() {
                @Override public void onSensorChanged(SensorEvent event) {
                    if (event.values == null || event.values.length == 0) return;
                    onStepCounterEvent(appCtx, Math.round(event.values[0]));
                }
                @Override public void onAccuracyChanged(Sensor sensor, int accuracy) { }
            };
            sm.registerListener(listener, sensor, SensorManager.SENSOR_DELAY_NORMAL);
            setReady(ctx, true);
        } catch (Exception e) {
            setReady(ctx, false);
        }
    }

    /** 在前台服务销毁时调用，注销监听，避免泄漏。 */
    public static void unregister(Context ctx) {
        try {
            if (listener == null) return;
            SensorManager sm = (SensorManager) ctx.getApplicationContext().getSystemService(Context.SENSOR_SERVICE);
            if (sm != null) sm.unregisterListener(listener);
        } catch (Exception ignored) {
        } finally {
            listener = null;
        }
    }

    private static synchronized void onStepCounterEvent(Context ctx, long totalSinceBoot) {
        SharedPreferences prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String today = todayStr();
        String baselineDate = prefs.getString(KEY_BASELINE_DATE, "");
        long baseline = prefs.getLong(KEY_BASELINE, -1L);

        boolean needNewBaseline = baseline < 0 || !today.equals(baselineDate) || totalSinceBoot < baseline;
        if (needNewBaseline) {
            baseline = totalSinceBoot;
        }

        long todaySteps = Math.max(0L, totalSinceBoot - baseline);

        SharedPreferences.Editor editor = prefs.edit();
        editor.putLong(KEY_BASELINE, baseline);
        editor.putString(KEY_BASELINE_DATE, today);
        editor.putLong(KEY_LATEST_TOTAL, totalSinceBoot);
        editor.putLong(KEY_LATEST_TODAY, todaySteps);
        editor.apply();
    }

    private static void setReady(Context ctx, boolean ready) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_SENSOR_READY, ready).apply();
    }

    /** 给 LifeState.collect() 调用，读的是上面监听器缓存的值，本身不等待传感器。 */
    public static JSONObject collect(Context ctx) {
        JSONObject o = new JSONObject();
        try {
            SharedPreferences prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            boolean ready = prefs.getBoolean(KEY_SENSOR_READY, false);
            String baselineDate = prefs.getString(KEY_BASELINE_DATE, "");
            String today = todayStr();
            long todaySteps = today.equals(baselineDate) ? prefs.getLong(KEY_LATEST_TODAY, 0L) : 0L;
            o.put("sensor_ready", ready);
            o.put("steps_today", todaySteps);
            o.put("updated_date", baselineDate);
        } catch (Exception e) {
            try { o.put("sensor_ready", false); o.put("steps_today", 0); } catch (Exception ignored) { }
        }
        return o;
    }

    private static String todayStr() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.CHINA).format(new Date());
    }
}
