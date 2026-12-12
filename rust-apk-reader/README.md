# ygo-apk-reader — YGO Mobile APK 卡数据读取器（Rust）

用 Rust 读取 YGO Mobile APK 内的卡数据，输出为 YGOCardSearch 兼容格式。
纯 Rust 实现（无 C 依赖），交叉编译到 Android（aarch64/armv7）。

## 功能

- 打开 APK（ZIP 格式），扫描 `assets/` 下的卡数据文件
- 自动检测格式：JSON / SQLite / 文本 / 二进制
- JSON 格式兼容多种字段名（YGO Mobile 英文 key ↔ YGOCardSearch 缩写）
- 输出：JSON（YGOCardSearch 直接吃）/ SQLite / CSV
- JNI 绑定（Android 端 `nativeReadApk` 直接调用）

## 编译

```bash
# 桌面端
cd rust-apk-reader && cargo build

# Android（需 NDK）
export ANDROID_NDK_HOME=/path/to/ndk
cargo ndk -t arm64-v8a -t armeabi-v7a build --release
```

## 用法

```bash
# CLI
./target/debug/ygo-apk-reader /path/to/ygo.apk --json cards.json
./target/debug/ygo-apk-reader /path/to/ygo.apk --sqlite cards.db
./target/debug/ygo-apk-reader /path/to/ygo.apk --csv cards.csv

# Python 集成（YGOCardSearch）
python3 ../import_apk.py /path/to/ygo.apk --merge
```

## Android JNI

```java
System.loadLibrary("ygo_apk_reader");
String json = YgoApkReader.nativeReadApk(apkPath);
```

## 测试

```bash
# 构造模拟 APK 测试
python3 -c "
import zipfile, json
cards = [[77098449,'银河波动',65538,0,0,0,None,0,0,'效果',1,11,['银河眼'],['超量']]]
with zipfile.ZipFile('/tmp/test.apk','w') as z:
    z.writestr('assets/cards.json', json.dumps({'meta':{'cols':['id','name','type','atk','def','level','scale','race','attr','desc','hasImg','ot','series','cats']},'rows':cards}))
"
./target/debug/ygo-apk-reader /tmp/test.apk --json /tmp/out.json
```
