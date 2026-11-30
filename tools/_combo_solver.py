"""Continuous Xyz-overlay FTK solver: each overlay triggers Galaxy Wave 500."""
import importlib.util, sys, re
spec = importlib.util.spec_from_file_location('srv', 'serve.py')
srv = importlib.util.module_from_spec(spec); sys.modules['srv'] = srv; spec.loader.exec_module(srv)

setup = {'title': 'overlap FTK', 'seed': 1,
  'p1': {'lp': 8000,
         'monsters': [{'card': '39030163', 'zone': 1, 'position': 'attack',
                       'materials': ['89631139','89631139','89631139']}],
         'spells_traps': [{'card': '77098449', 'zone': 1, 'face_up': True}],
         'hand': [], 'extra_deck': ['92517928','28331069','39030163','92517928','28331069'],
         'deck_filler': 5},
  'p2': {'lp': 8000, 'deck_filler': 5}}

log = srv._mcp_call('start_duel', {'setup': srv._normalize_setup(setup)})
did = re.search(r'Started duel ([0-9a-f]+)', log).group(1)

def dlg():
    return log.rsplit('Decision for P1:', 1)[-1] if 'Decision for P1:' in log else ''

def do(choice):
    global log
    log = srv._mcp_call('choose', {'duel_id': did, 'choices': [choice]})

# Each overlay = Special Summon from Extra [0] -> select material [0] -> zone [0] -> position [0]
# repeat while "Special Summon ... Extra Deck" offered
for turn in range(16):
    d = dlg()
    m = re.search(r'\[(\d+)\]\s+Special Summon [^\n]*\(P1 Extra Deck\)', d)
    if not m:
        break
    do(int(m.group(1)))            # xyz summon
    # material select (usually one) - choose [0] until zone appears
    for _ in range(6):
        if 'choose a zone' in dlg().lower():
            break
        opts = re.findall(r'\[(\d+)\]\s+([^\n]+)', dlg())
        if not opts: break
        do(0)
    if 'choose a zone' in dlg().lower(): do(0)   # zone 1
    if 'battle position' in dlg().lower(): do(0) # attack
    dmg = re.findall(r'P2 takes (\d+) damage \(LP (\d+)\)', log)
    print(f'overlay {turn+1}: {len(dmg)}×500 = {sum(int(x[0]) for x in dmg)}, P2 LP {dmg[-1][1] if dmg else 8000}')

dmg = re.findall(r'P2 takes (\d+) damage \(LP (\d+)\)', log)
print(f'RESULT: {len(dmg)} overlays, total {sum(int(x[0]) for x in dmg)} damage, P2 LP {dmg[-1][1] if dmg else 8000}')
