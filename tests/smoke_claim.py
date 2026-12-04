#!/usr/bin/env python3
"""功能验证：claim 卡组校验（塞卡组外卡被拒、声明替换卡放行）。
用法：python3 tests/smoke_claim.py [payload.json]
"""
import os,sys,json
HERE=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(HERE); sys.path.insert(0,HERE)
import serve
payload=json.load(open(sys.argv[1] if len(sys.argv)>1 else '/tmp/galaxy_payload.json'))
serve._AI_DECK_IDS={int(c) for z in ('main','extra','side') for c in payload['deck'].get(z,{})}
ok_id=next(iter(serve._AI_DECK_IDS))
bad_id=max(serve._AI_DECK_IDS)+99999999
setup={'p1':{'lp':8000,'hand':[{'card':str(ok_id)},{'card':str(bad_id)}]}}
r1=serve.verify_combo({'setup':setup,'purpose':'claim','mode':'auto','added_cards':[]})
print('塞卡组外卡:', '拒绝 ✓' if not r1.get('ok') and str(bad_id) in str(r1.get('error')) else '异常')
r2=serve.verify_combo({'setup':setup,'purpose':'claim','mode':'auto','added_cards':[bad_id]})
print('声明替换卡:', '过校验 ✓' if '卡组外' not in str(r2) else '被误拒')
r3=serve.verify_combo({'setup':setup,'mode':'auto'})
print('dispute 不受限:', '✓' if '卡组外' not in str(r3) else '受限')
