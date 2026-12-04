#!/usr/bin/env python3
"""冒烟：deck_brief 一次读全卡组 + get_card cap + 引擎验证 + propose_canvas 全链路。
用法：python3 tests/smoke_deckbrief.py [payload.json]
"""
import os,sys,json,time
from collections import Counter
HERE=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(HERE); sys.path.insert(0,HERE)
import serve
payload=json.load(open(sys.argv[1] if len(sys.argv)>1 else '/tmp/galaxy_payload.json'))
serve._AI_DECK_IDS={int(c) for z in ('main','extra','side') for c in payload['deck'].get(z,{})}
cfg=serve.ai_load_config(); cfg['timeout']=480
deck_txt=json.dumps(payload['deck'],ensure_ascii=False)
user=f'分析这个卡组的 FTK 展开流程：{deck_txt}\n按你的流程走。'
msgs=[{'role':'system','content':serve.AI_SYSTEM_PROMPT},{'role':'user','content':user}]
t0=time.time()
r=serve.ai_tool_loop(cfg,msgs,lambda **kw:None,max_rounds=14)
trace=r.get('trace') or []
tools=[t.get('tool') for t in trace]
c=Counter(tools)
print(f'DONE {round(time.time()-t0,1)}s ok={r.get("ok")}')
print(f'  deck_brief={c["deck_brief"]} get_card={c["get_card"]} '
      f'verify/search={c["verify_combo"]+c["search_ftk"]} propose_canvas={c["propose_canvas"]}')
ok = c['deck_brief']>=1 and c['get_card']<=6 and (c['verify_combo']+c['search_ftk'])>=1 and c['propose_canvas']>=1
print('全链路:', '✓' if ok else '✗ 缺环节')
