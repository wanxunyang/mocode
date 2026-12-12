# WebView JS 桥接方法名不可混淆。
-keepclassmembers class com.mocode.mobile.MainActivity$Bridge {
    public *;
}
-keepattributes JavascriptInterface