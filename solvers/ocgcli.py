#!/usr/bin/env python3
"""YGOCardSearch 原生 ocgcore CLI — 用真实 YGOPro 决斗引擎验证展开链路。

加载 YGOPro2 自带的 libocgcore.bundle (arm64)，通过 ctypes 调 C API：
  create_duel → new_card → start_duel → process/get_message → 解析 LP/伤害/胜利
card_reader 读 cards.cdb，script_reader 读 script/，全程本地、零网络。

子命令：
  selftest    跑一局空决斗，验证引擎可用
  lp          用 puzzle 脚本设局面并跑，输出最终 LP/伤害/胜负 JSON
"""
from __future__ import annotations
import ctypes, json, os, sqlite3, sys

BUNDLE = '/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/YGOPro2.app/Contents/PlugIns/libocgcore.bundle'
YGOPRO = '/Users/apple/Library/Application Support/MyCardLibrary/ygopro2'
CDB = YGOPRO + '/cdb/cards.cdb'
SCRIPT_DIR = YGOPRO + '/script'

# ygopro-core card_data（与 bundle 配套，第一个 probe 实测稳定）
class CardData(ctypes.Structure):
    _fields_ = [
        ('code', ctypes.c_uint32), ('alias', ctypes.c_uint32),
        ('setcode', ctypes.c_uint32 * 4),
        ('type', ctypes.c_uint32), ('atk', ctypes.c_int32), ('dfn', ctypes.c_int32),
        ('level', ctypes.c_uint32), ('race', ctypes.c_uint32),
        ('attr', ctypes.c_uint32), ('category', ctypes.c_uint32),
        ('scope', ctypes.c_uint16 * 8),
    ]

SCRIPT_READER = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int))
CARD_READER = ctypes.CFUNCTYPE(ctypes.c_uint32, ctypes.c_uint32, ctypes.POINTER(CardData))
MSG_HANDLER = ctypes.CFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32)

class OCG:
    def __init__(self):
        self.lib = ctypes.CDLL(BUNDLE)
        self._script_cache: dict[bytes, ctypes.Array] = {}
        self._card_cache: dict[int, tuple] = {}
        self._connect = sqlite3.connect(CDB)
        self._bind()
        self._cbs = (SCRIPT_READER(self._script_reader),
                     CARD_READER(self._card_reader),
                     MSG_HANDLER(self._msg_handler))
        self.lib.set_script_reader(self._cbs[0])
        self.lib.set_card_reader(self._cbs[1])
        self.lib.set_message_handler(self._cbs[2])

    def _bind(self):
        L = self.lib
        L.create_duel.argtypes = [ctypes.c_uint32]; L.create_duel.restype = ctypes.c_void_p
        L.create_duel_v2.argtypes = [ctypes.POINTER(ctypes.c_uint32)]; L.create_duel_v2.restype = ctypes.c_void_p
        L.start_duel.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        L.end_duel.argtypes = [ctypes.c_void_p]
        L.set_player_info.argtypes = [ctypes.c_void_p, ctypes.c_int32, ctypes.c_int32, ctypes.c_int32, ctypes.c_int32]
        L.new_card.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint8,
                               ctypes.c_uint8, ctypes.c_uint8, ctypes.c_uint8, ctypes.c_uint8]
        L.process.argtypes = [ctypes.c_void_p]; L.process.restype = ctypes.c_uint32
        L.get_message.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint8)]; L.get_message.restype = ctypes.c_int32
        L.get_log_message.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        L.preload_script.argtypes = [ctypes.c_void_p, ctypes.c_char_p]; L.preload_script.restype = ctypes.c_int32
        L.query_field_count.argtypes = [ctypes.c_void_p, ctypes.c_uint8, ctypes.c_uint8]; L.query_field_count.restype = ctypes.c_int32

    def _script_reader(self, name, out_len):
        try:
            nm = name.decode(errors='ignore')
            path = os.path.join(SCRIPT_DIR, os.path.basename(nm))
            with open(path, 'rb') as f:
                data = f.read()
            if not data:
                out_len[0] = 0; return 0
            buf = ctypes.create_string_buffer(data)
            self._script_cache[name] = buf
            out_len[0] = len(data)
            return ctypes.addressof(buf)
        except Exception:
            out_len[0] = 0
            return 0

    def _card_reader(self, code, data):
        try:
            if code not in self._card_cache:
                row = self._connect.execute(
                    'select code,alias,setcode,type,atk,def,level,race,attribute,category '
                    'from datas where id=?', (code,)).fetchone()
                self._card_cache[code] = row or (code, 0, 0, 0x1, 0, 0, 1, 0, 0, 0)
            row = self._card_cache[code]
            d = data.contents
            d.code = row[0] or code
            d.alias = row[1] or 0
            sc = row[2] or 0
            for i in range(4):
                d.setcode[i] = (sc >> (32 * i)) & 0xffffffff
            d.type = row[3] or 0x1
            d.atk = row[4] or 0
            d.dfn = row[5] or 0
            d.level = row[6] or 1
            d.race = row[7] or 0
            d.attr = row[8] or 0
            d.category = row[9] or 0
            return 1
        except Exception:
            return 0

    def _msg_handler(self, pduel, msg_type):
        return 0

    def duel(self, seed=12345):
        return self.lib.create_duel(seed)

    def start(self, d, opts=0):
        self.lib.start_duel(d, opts)

    def read_messages(self, d, max_rounds=60):
        """驱动 process 并收集消息；返回 (raw_messages, lp_events, win)。"""
        buf = (ctypes.c_uint8 * 65536)()
        msgs, lp_events, win = [], [], None
        for _ in range(max_rounds):
            r = self.lib.process(d)
            n = self.lib.get_message(d, buf)
            if n > 0:
                b = bytes(buf[:n])
                msgs.append(b)
                ev = self._parse_msg(b)
                if ev:
                    lp_events.append(ev)
                    if ev.get('kind') == 'win':
                        win = ev
            if r == 0:
                break
        return msgs, lp_events, win

    @staticmethod
    def _parse_msg(b: bytes):
        """极简消息解析：MSG_DAMAGE/MSG_RECOVER/MSG_LPUPDATE/MSG_WIN。"""
        if len(b) < 5:
            return None
        # YGOPro 消息：msg(1) + player(1) + value(4 LE)
        msg = b[0]
        if msg in (0x17, 0x18, 0x19) and len(b) >= 6:  # DAMAGE/RECOVER/LPUPDATE
            import struct
            try:
                val = struct.unpack_from('<I', b, 2)[0]
                return {'kind': 'lp', 'msg': msg, 'player': b[1], 'value': val}
            except Exception:
                return None
        if msg == 0x28 and len(b) >= 2:  # MSG_WIN
            return {'kind': 'win', 'result': b[1]}
        return None


def cmd_selftest():
    ocg = OCG()
    d = ocg.duel()
    if not d:
        return {'ok': False, 'error': 'create_duel 失败'}
    ocg.lib.set_player_info(d, 0, 8000, 5, 1)
    ocg.lib.set_player_info(d, 1, 8000, 5, 1)
    ocg.start(d, 0)
    msgs, lp, win = ocg.read_messages(d, max_rounds=30)
    ocg.lib.end_duel(d)
    return {'ok': True, 'msg_count': len(msgs), 'lp_events': lp, 'win': win,
            'first_msgs': [m.hex() for m in msgs[:6]]}


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else 'selftest'
    if cmd == 'selftest':
        print(json.dumps(cmd_selftest(), ensure_ascii=False, indent=2))
    else:
        print(json.dumps({'ok': False, 'error': f'未知命令 {cmd}'}, ensure_ascii=False))
        sys.exit(1)


if __name__ == '__main__':
    main()
