import sys, os
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'src'))   # usar el spkui del repo sin instalar
import spkui

n = 0
HTML = """<!doctype html><meta charset=utf-8>
<body style="font:24px sans-serif;text-align:center;margin-top:60px">
<h1 id=n>0</h1>
<button onclick="spkui_emit('mas', {})">+1</button>
<button onclick="spkui_emit('reset', {})">Reset</button>
</body>"""

def on_msg(name, data):
    global n
    n = n + 1 if name == "mas" else 0
    spkui.eval(f"document.getElementById('n').textContent = {n}")

print(spkui.version())
spkui.on_message(on_msg)
print("cerrada, código", spkui.run(HTML, title="Contador (spkui como DLL)", width=360, height=260))
