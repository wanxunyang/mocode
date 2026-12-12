package com.mocode.mobile;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.pm.PackageManager;
import android.graphics.ImageFormat;
import android.hardware.Camera;
import android.os.Bundle;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.widget.Button;
import android.widget.EditText;
import android.widget.Toast;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.Result;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;

/**
 * 扫码页：Camera1 预览 + zxing-core 解码（无 Play Services 依赖，国内设备可用）。
 * 解析成功 → Pairing.save → RESULT_OK 回主界面。
 */
@SuppressWarnings("deprecation")
public class ScanActivity extends Activity implements SurfaceHolder.Callback, Camera.PreviewCallback {
    private static final int REQ_CAMERA = 2001;

    private SurfaceView surface;
    private Camera camera;
    private boolean decoding;
    private boolean finished;
    private final QRCodeReader reader = new QRCodeReader();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_scan);
        surface = findViewById(R.id.preview);
        surface.getHolder().addCallback(this);

        Button manual = findViewById(R.id.manual);
        Button cancel = findViewById(R.id.cancel);
        manual.setOnClickListener(v -> showManualInput());
        cancel.setOnClickListener(v -> {
            setResult(RESULT_CANCELED);
            finish();
        });

        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, REQ_CAMERA);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_CAMERA) return;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            // 授权弹窗期间 surface 已建好但相机没开：授权后必须补开，否则永远黑屏。
            if (surface.getHolder().getSurface().isValid()) openCamera();
        } else {
            Toast.makeText(this, R.string.scan_camera_denied, Toast.LENGTH_LONG).show();
            showManualInput();
        }
    }

    private void showManualInput() {
        EditText input = new EditText(this);
        input.setHint(R.string.manual_hint);
        new AlertDialog.Builder(this)
                .setTitle(R.string.scan_manual)
                .setView(input)
                .setPositiveButton(R.string.confirm, (dialog, which) -> accept(input.getText().toString()))
                .setNegativeButton(R.string.cancel, null)
                .show();
    }

    private void accept(String raw) {
        if (finished) return;
        if (Pairing.save(this, raw)) {
            finished = true;
            setResult(RESULT_OK);
            finish();
        } else {
            Toast.makeText(this, R.string.scan_invalid, Toast.LENGTH_SHORT).show();
        }
    }

    private void openCamera() {
        if (camera != null || finished) return;
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return;
        try {
            camera = Camera.open();
            Camera.Parameters params = camera.getParameters();
            if (params.getSupportedFocusModes().contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE)) {
                params.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
            }
            camera.setParameters(params);
            camera.setDisplayOrientation(90);
            camera.setPreviewDisplay(surface.getHolder());
            camera.setPreviewCallback(this);
            camera.startPreview();
        } catch (Exception e) {
            Toast.makeText(this, R.string.scan_camera_denied, Toast.LENGTH_LONG).show();
        }
    }

    private void closeCamera() {
        if (camera == null) return;
        try {
            camera.setPreviewCallback(null);
            camera.stopPreview();
            camera.release();
        } catch (Exception ignored) {
        }
        camera = null;
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        openCamera();
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
    }

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        closeCamera();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (surface.getHolder().getSurface().isValid()) openCamera();
    }

    @Override
    protected void onPause() {
        closeCamera();
        super.onPause();
    }

    @Override
    public void onPreviewFrame(byte[] data, Camera cam) {
        if (decoding || finished || data == null) return;
        decoding = true;
        Camera.Size size = cam.getParameters().getPreviewSize();
        final byte[] frame = data;
        final int width = size.width;
        final int height = size.height;
        // 解码放到后台线程，预览帧率不受影响。
        new Thread(() -> {
            try {
                // 预览是横向的，二维码方向不定：先按原图试，失败再旋转 90° 试一次。
                String text = decode(frame, width, height);
                if (text == null) {
                    byte[] rotated = rotate90(frame, width, height);
                    text = decode(rotated, height, width);
                }
                if (text != null) {
                    final String result = text;
                    runOnUiThread(() -> accept(result));
                }
            } catch (Exception ignored) {
            } finally {
                decoding = false;
            }
        }).start();
    }

    private String decode(byte[] data, int width, int height) {
        try {
            PlanarYUVLuminanceSource source = new PlanarYUVLuminanceSource(data, width, height, 0, 0, width, height, false);
            BinaryBitmap bitmap = new BinaryBitmap(new HybridBinarizer(source));
            Result result = reader.decode(bitmap);
            return result.getText();
        } catch (Exception e) {
            return null;
        }
    }

    private static byte[] rotate90(byte[] data, int width, int height) {
        byte[] out = new byte[data.length];
        for (int y = 0; y < height; y++) {
            for (int x = 0; x < width; x++) {
                out[x * height + (height - 1 - y)] = data[y * width + x];
            }
        }
        return out;
    }
}