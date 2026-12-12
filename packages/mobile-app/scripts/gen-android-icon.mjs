// 从桌面版同一张母图生成 Android 启动图标（自适应图标前景/背景/单色），仅维护图标时调用。
// 前景内容按 alpha bbox 严格居中于 108dp 画布的 66dp 安全区。
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(root, '..', '..');
const source = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(repo, 'packages', 'work-app', 'assets', 'icon-source.png');
const resRoot = path.join(root, 'android', 'app', 'src', 'main', 'res');

const generate = `
from pathlib import Path
import sys
from PIL import Image
from collections import Counter

source = Path(sys.argv[1])
res = Path(sys.argv[2])
master = Image.open(source).convert("RGBA")
# 只取完全不透明的像素：母图圆角外有一圈半透明投影，含进来会留下鬼影方框。
bbox = master.getchannel("A").point(lambda v: 255 if v >= 250 else 0).getbbox()
content = master.crop(bbox)
# 背景固定纯白：橙色底板会和狐狸本体融成一块（用户实测反馈），白底才衬得出轮廓。
bg = (255, 255, 255)
densities = {"mdpi": 108, "hdpi": 162, "xhdpi": 216, "xxhdpi": 324, "xxxhdpi": 432}
for name, size in densities.items():
    folder = res / f"mipmap-{name}"
    folder.mkdir(parents=True, exist_ok=True)
    Image.new("RGBA", (size, size), bg + (255,)).save(folder / "ic_launcher_background.png")
    # 自适应图标画布 108dp，可见安全区约 66dp；内容等比缩放后严格居中。
    # 60dp：比满安全区略小一档（用户反馈狐狸偏大），四周留白多一圈。
    safe = round(size * 60 / 108)
    scale = min(safe / content.width, safe / content.height)
    scaled = content.resize((max(1, round(content.width * scale)), max(1, round(content.height * scale))), Image.Resampling.LANCZOS)
    offset = ((size - scaled.width) // 2, (size - scaled.height) // 2)
    foreground = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    foreground.paste(scaled, offset, scaled)
    foreground.save(folder / "ic_launcher_foreground.png")
    # 单色层是内容的白色剪影，系统按主题自行着色。
    silhouette = Image.new("RGBA", scaled.size, (255, 255, 255, 0))
    silhouette.putalpha(scaled.getchannel("A"))
    monochrome = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    monochrome.paste(silhouette, offset, silhouette)
    monochrome.save(folder / "ic_launcher_monochrome.png")
    print(f"[gen-android-icon] {name} {size}px content={scaled.size} bg=#{bg[0]:02x}{bg[1]:02x}{bg[2]:02x}")
`;

const python = process.platform === 'win32' ? 'python' : 'python3';
const result = spawnSync(python, ['-c', generate, source, resRoot], { stdio: 'inherit' });
if (result.error) {
  console.error(`[gen-android-icon] 无法启动 ${python}: ${result.error.message}`);
}
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`[gen-android-icon] 已从 ${source} 生成 Android 五档密度启动图标。`);