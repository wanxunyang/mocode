// 一键构建自研 MoCode.apk：gradle assembleRelease → 复制到 release/MoCode.apk。
// 工具链固定在仓库 .mocode/android-tools/（JDK21 / SDK37 / Gradle9.8.1 / mocode-upload.jks）。
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(root, '..', '..');
const tools = path.join(repo, '.mocode', 'android-tools');
const project = path.join(root, 'android');
const gradle = path.join(tools, 'gradle-9.8.1', 'bin', process.platform === 'win32' ? 'gradle.bat' : 'gradle');
if (!existsSync(gradle)) throw new Error(`Gradle not found: ${gradle}`);

// 签名口令在 .mocode/android-tools/signing.env（不入库）。
const signingEnv = path.join(tools, 'signing.env');
let keystorePassword = process.env.KEYSTORE_PASSWORD ?? '';
if (!keystorePassword && existsSync(signingEnv)) {
  const match = /KEYSTORE_PASSWORD=(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(
    (await import('node:fs')).readFileSync(signingEnv, 'utf8'),
  );
  keystorePassword = match?.[1] ?? match?.[2] ?? match?.[3] ?? '';
}
if (!keystorePassword) throw new Error('KEYSTORE_PASSWORD missing (set env or .mocode/android-tools/signing.env)');

const env = {
  ...process.env,
  JAVA_HOME: path.join(tools, 'jdk-21.0.13.1+2'),
  ANDROID_HOME: path.join(tools, 'sdk'),
  ANDROID_SDK_ROOT: path.join(tools, 'sdk'),
  GRADLE_USER_HOME: path.join(tools, 'gradle-home'),
  KEYSTORE_PASSWORD: keystorePassword,
  MOCODE_RELEASE_KEYSTORE: path.join(tools, 'mocode-upload.jks'),
};

const result = spawnSync(gradle, [
  '-p', project, ':app:assembleRelease',
  '--no-daemon', '--no-configuration-cache', '--console=plain',
  '-Pandroid.builder.sdkDownload=false',
  '-I', path.join(tools, 'mirrors.gradle'),
], { stdio: 'inherit', env, shell: process.platform === 'win32' });
if (result.status !== 0) process.exit(result.status ?? 1);

const apk = path.join(project, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
if (!existsSync(apk)) throw new Error(`APK not produced: ${apk}`);
const releaseDir = path.join(root, 'release');
mkdirSync(releaseDir, { recursive: true });
const target = path.join(releaseDir, 'MoCode.apk');
copyFileSync(apk, target);
console.log(`[build-android] ${target} ${(statSync(target).size / 1024 / 1024).toFixed(1)}MB`);