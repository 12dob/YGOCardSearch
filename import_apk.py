#!/usr/bin/env python3
"""从 YGO Mobile APK 导入卡数据到 YGOCardSearch。
用法: python3 import_apk.py <apk路径> [--merge]
  --merge: 合并到现有 cards.json（不覆盖）
"""
import json, subprocess, sys, os, tempfile

def main():
    if len(sys.argv) < 2:
        print("用法: python3 import_apk.py <apk路径> [--merge]"); sys.exit(1)
    apk = sys.argv[1]
    merge = '--merge' in sys.argv
    reader = os.path.join(os.path.dirname(__file__), 'rust-apk-reader', 'target', 'debug', 'ygo-apk-reader')
    if not os.path.exists(reader):
        print(f"错误: Rust 读取器未编译，请先 cd rust-apk-reader && cargo build"); sys.exit(1)
    with tempfile.NamedTemporaryFile(suffix='.json', delete=False) as f:
        tmp = f.name
    subprocess.run([reader, apk, '--json', tmp], check=True, capture_output=True)
    with open(tmp) as f:
        data = json.load(f)
    os.unlink(tmp)
    cards = data.get('rows', [])
    if not cards:
        print("APK 中未提取到卡数据"); sys.exit(1)
    cards_path = os.path.join(os.path.dirname(__file__), 'data', 'cards.json')
    if merge and os.path.exists(cards_path):
        with open(cards_path) as f:
            existing = json.load(f)
        existing_ids = {r[0] for r in existing.get('rows', [])}
        new = [c for c in cards if c[0] not in existing_ids]
        existing.setdefault('rows', []).extend(new)
        existing['meta']['total'] = len(existing['rows'])
        with open(cards_path, 'w') as f:
            json.dump(existing, f, ensure_ascii=False)
        print(f"合并完成: 新增 {len(new)} 张, 总计 {len(existing['rows'])} 张")
    else:
        meta = data.get('meta', {})
        out = {'meta': {'generated': 0, 'cols': meta.get('cols', ['id','name','type','atk','def','level','scale','race','attr','desc','hasImg','ot','series','cats']), 'source': 'ygo_apk_reader', 'format': meta.get('format','')}, 'rows': cards}
        with open(cards_path, 'w') as f:
            json.dump(out, f, ensure_ascii=False)
        print(f"导入完成: {len(cards)} 张卡 → {cards_path}")

if __name__ == '__main__':
    main()
