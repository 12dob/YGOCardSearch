#!/usr/bin/env python3
"""最小 ocgcore 加载验证：确认 bundle 能 create_duel/start_duel/process 并拿到消息。"""
import ctypes, os, sys

BUNDLE = '/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/YGOPro2.app/Contents/PlugIns/libocgcore.bundle'
SCRIPT_DIR = b'/Users/apple/Library/Application Support/MyCardLibrary/ygopro2/script'

# card_data 结构（ygopro-core card.h，新版含 scope）
class CardData(ctypes.Structure):
    _fields_ = [
        ('code', ctypes.c_uint32), ('alias', ctypes.c_uint32),
        ('setcode', ctypes.c_uint32 * 4),
        ('type', ctypes.c_uint32), ('atk', ctypes.c_int32), ('def', ctypes.c_int32),
        ('level', ctypes.c_uint32), ('race', ctypes.c_uint32),
        ('attribute', ctypes.c_uint32), ('category', ctypes.c_uint32),
        ('scope', ctypes.c_uint16 * 8),
    ]

lib = ctypes.CDLL(BUNDLE)

# 回调签名
# 回调签名（返回类型用 c_void_p 最稳，脚本数据用静态 buffer 保活）
SCRIPT_READER = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int))
CARD_READER = ctypes.CFUNCTYPE(ctypes.c_uint32, ctypes.c_uint32, ctypes.POINTER(CardData))
MSG_HANDLER = ctypes.CFUNCTYPE(ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32)

_script_cache = {}
def script_reader(name, out_len):
    try:
        path = os.path.join(SCRIPT_DIR.decode(), os.path.basename(name.decode()))
        with open(path, 'rb') as f:
            data = f.read()
        if not data:
            out_len[0] = 0
            return 0
        _script_cache[name] = ctypes.create_string_buffer(data)
        out_len[0] = len(data)
        return ctypes.addressof(_script_cache[name])
    except Exception:
        out_len[0] = 0
        return 0

_cards = {}
def card_reader(code, data):
    d = data.contents
    d.code = code
    # 最小占位：通常怪兽，让引擎能建卡
    d.type = 0x1
    d.atk = 0
    setattr(d, 'def', 0)
    d.level = 1
    return 1

def msg_handler(pduel, msg_type):
    return 0

lib.set_script_reader.argtypes = [SCRIPT_READER]
lib.set_card_reader.argtypes = [CARD_READER]
lib.set_message_handler.argtypes = [MSG_HANDLER]
lib.create_duel.argtypes = [ctypes.c_uint32]; lib.create_duel.restype = ctypes.c_void_p
lib.start_duel.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
lib.set_player_info.argtypes = [ctypes.c_void_p, ctypes.c_int32, ctypes.c_int32, ctypes.c_int32, ctypes.c_int32]
lib.end_duel.argtypes = [ctypes.c_void_p]
lib.process.argtypes = [ctypes.c_void_p]; lib.process.restype = ctypes.c_uint32
lib.get_message.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint8)]; lib.get_message.restype = ctypes.c_int32
lib.get_log_message.argtypes = [ctypes.c_void_p, ctypes.c_char_p]

_gc = [SCRIPT_READER(script_reader), CARD_READER(card_reader), MSG_HANDLER(msg_handler)]
lib.set_script_reader(_gc[0]); lib.set_card_reader(_gc[1]); lib.set_message_handler(_gc[2])

duel = lib.create_duel(12345)
print('duel ptr:', duel)
lib.set_player_info(duel, 0, 8000, 5, 1)
lib.set_player_info(duel, 1, 8000, 5, 1)
lib.start_duel(duel, 0)
buf = (ctypes.c_uint8 * 4096)()
for i in range(5):
    r = lib.process(duel)
    n = lib.get_message(duel, buf)
    print(f'process={r} msg_len={n} first={bytes(buf[:min(n,8)]).hex() if n>0 else ""}')
lib.end_duel(duel)
print('OK')
