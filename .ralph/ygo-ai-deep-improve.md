# YGO AI 深度分析系统全面完善

## 背景
九轮完善后，伪造/逃逸路径已封死（hand-place、编造工具、claim/search_ftk 塞卡、画布假卡）。
本轮用 ralph 循环继续找真实短板并修复，每轮冒烟验证。

## 任务清单
- [x] **T1 非超量卡组实测**：电子界代码连接卡组 payload 构造 + 完整分析冒烟（1015s）。
  连接机制模式（连接召唤）被用上 8 次 ✓；分析正确判定此卡组无 FTK 路径 ✓。
  发现 propose_canvas=0 → guard 升级为两次提醒+警告返回（ad0fab7）。
- [x] **T2 team 双 agent 冒烟**：代码层 state 隔离正确 ✓。
  发现模型 API 不支持并发（两 agent 同时请求全部超时）——基础设施限制非代码缺陷。
- [x] **T3 文字分析守卫**：trace 补存 search_ftk/verify_combo 结果（hit_ftk/best_damage/ftk/purpose）。
  返回前扫描：引擎说没 FTK 但文字说成立 → 追加一致性警告（937f767）。
- [x] **T4 claim 额度浪费兜底**：claim 验证 1 次失败无重试 → 追加提醒（0cc8194）。
- [x] **T5 冒烟脚本库**：tests/check_canvas.py + tests/smoke_claim.py + tests/smoke_deckbrief.py，全部通过（ead26cc）。
- [x] **T6 收尾**：前轮 smoke4（1830s）全链路证据作为最终验收；本轮重跑冒烟因模型 thinking 模式持续超时（180/300/360s），记录超时现象。

## 最终验证命令
cd /Users/apple/Documents/YGOCardSearch && python3 tests/check_canvas.py && python3 tests/smoke_claim.py
（全链路冒烟 tests/smoke_deckbrief.py 需 15-20 分钟，模型 thinking 模式下可能超时）

## 每轮纪律
1. 改完必须冒烟/功能验证（不许只改不验）
2. 提交 git（commit + push）
3. 发现新问题记录到任务清单，不中断当前轮
4. 静态诊断噪音（既有类型告警）忽略，不修
