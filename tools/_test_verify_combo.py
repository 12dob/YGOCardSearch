import importlib.util, sys, json
spec = importlib.util.spec_from_file_location('srv', 'serve.py')
srv = importlib.util.module_from_spec(spec); sys.modules['srv'] = srv; spec.loader.exec_module(srv)
args = {
  'setup': {
    'title': 'verify', 'seed': 1,
    'p1': {'lp': 8000,
           'monsters': [{'card': '89631139', 'zone': 1, 'position': 'attack'},
                        {'card': '89631139', 'zone': 2, 'position': 'attack'},
                        {'card': '89631139', 'zone': 3, 'position': 'attack'}],
           'spells_traps': [{'card': '77098449', 'zone': 1, 'face_up': True}],
           'hand': [], 'extra_deck': ['39030163'], 'deck_filler': 5},
    'p2': {'lp': 8000, 'deck_filler': 5}},
  'actions': [0, [0, 1, 2], 0, 0],
}
r = srv.verify_combo(args)
print('ok:', r.get('ok'), 'duel:', r.get('duel_id'), 'steps:', r.get('steps'))
print('damage:', r.get('damage_events'))
print('error:', r.get('error'))
print('--- log tail ---')
print((r.get('log') or '')[-900:])
