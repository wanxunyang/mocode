// 从同一张 PNG 生成窗口和各平台打包图标。仅维护图标时调用，需要 Python 与 Pillow。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const assets = fileURLToPath(new URL('../assets/', import.meta.url));
const optionalSource = path.join(assets, 'icon-source.png');
const source = process.argv[2]
  ? path.resolve(process.argv[2])
  : existsSync(optionalSource) ? optionalSource : path.join(assets, 'icon.png');

const generate = `
from io import BytesIO
from pathlib import Path
import sys
from PIL import Image

source = Path(sys.argv[1])
assets = Path(sys.argv[2])
original = source.read_bytes()
with Image.open(BytesIO(original)) as image:
    if image.format != "PNG" or image.width != image.height or image.width < 1024:
        raise SystemExit("Expected a square PNG of at least 1024 x 1024 pixels.")
    master = image.convert("RGBA")

sizes = (16, 24, 32, 48, 64, 96, 128, 256, 512)
frames = {
    size: master.resize((size, size), Image.Resampling.LANCZOS)
    for size in sizes
}
linux_icons = assets / "icons"
linux_icons.mkdir(exist_ok=True)
for size, frame in frames.items():
    frame.save(linux_icons / f"{size}x{size}.png")

master.save(
    assets / "icon.ico",
    sizes=[(size, size) for size in sizes if size <= 256],
    append_images=[frame for size, frame in frames.items() if size <= 256],
)
mac_frames = [frames[size] for size in (32, 64, 128, 256, 512)]
mac_frames.append(master.resize((1024, 1024), Image.Resampling.LANCZOS))
master.save(assets / "icon.icns", append_images=mac_frames)
(assets / "icon.png").write_bytes(original)
`;

const python = process.platform === 'win32' ? 'python' : 'python3';
const result = spawnSync(python, ['-c', generate, source, assets], { stdio: 'inherit' });
if (result.error) {
  console.error(`[gen-app-icon] 无法启动 ${python}: ${result.error.message}`);
}
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`[gen-app-icon] 已从 ${source} 生成窗口和安装包图标。`);
