#!/usr/bin/env python3
"""功能验证：画布卡存在性校验（伪造 cardId 被剔除）。"""
import os,sys,json
HERE=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(HERE); sys.path.insert(0,HERE)
import serve
loaded=serve.ai_cards()
real_id=int(loaded[1].get('id',0)) if loaded else 77098449
cv={'nodes':[
  {'uid':1,'cardId':real_id,'name':'真卡','x':0,'y':0},
  {'uid':2,'cardId':99999999,'name':'伪造卡','x':100,'y':0},
 ],'edges':[],'notes':[],'summary':'test'}
clean,issues=serve.ai_validate_canvas(cv)
names=[n['name'] for n in clean['nodes']]
print('保留:', names)
print('issues:', issues)
assert '伪造卡' not in names and any('不在卡库' in i for i in issues)
print('画布校验 ✓')
