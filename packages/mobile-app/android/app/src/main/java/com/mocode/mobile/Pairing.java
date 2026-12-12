package com.mocode.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

/**
 * 配对信息的唯一存储：SharedPreferences。
 * 二维码内容是 http://<ip>:<port>/#t=<token>；App 存 base 与 token，
 * 重启后直接拼回 URL 加载，不需要重新扫码。
 */
final class Pairing {
    private static final String PREFS = "mocode-pair";
    private static final String KEY_BASE = "base";
    private static final String KEY_TOKEN = "token";

    private Pairing() {}

    static boolean has(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return !prefs.getString(KEY_BASE, "").isEmpty() && !prefs.getString(KEY_TOKEN, "").isEmpty();
    }

    static String url(Context context) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String base = prefs.getString(KEY_BASE, "");
        String token = prefs.getString(KEY_TOKEN, "");
        if (base.isEmpty() || token.isEmpty()) return "";
        return base + "/#t=" + token;
    }

    static String base(Context context) {
        return context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_BASE, "");
    }

    static void clear(Context context) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply();
    }

    /**
     * 接受两种扫码结果：
     *   http://ip:port/#t=token   （桌面二维码 / 浏览器地址）
     *   mocode://pair?base=…&token=…（深链）
     * 解析成功即持久化并返回 true。
     */
    static boolean save(Context context, String raw) {
        if (raw == null) return false;
        raw = raw.trim();
        try {
            Uri uri = Uri.parse(raw);
            String scheme = uri.getScheme();
            String base;
            String token;
            if ("mocode".equals(scheme) && "pair".equals(uri.getHost())) {
                base = uri.getQueryParameter("base");
                token = uri.getQueryParameter("token");
            } else if ("http".equals(scheme) || "https".equals(scheme)) {
                String fragment = uri.getFragment();
                token = null;
                if (fragment != null) {
                    for (String part : fragment.split("&")) {
                        if (part.startsWith("t=")) token = part.substring(2);
                    }
                }
                int port = uri.getPort();
                base = scheme + "://" + uri.getHost() + (port > 0 ? ":" + port : "");
            } else {
                return false;
            }
            if (base == null || token == null || token.length() < 16) return false;
            if (base.endsWith("/")) base = base.substring(0, base.length() - 1);
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putString(KEY_BASE, base)
                    .putString(KEY_TOKEN, token)
                    .apply();
            return true;
        } catch (Exception e) {
            return false;
        }
    }
}