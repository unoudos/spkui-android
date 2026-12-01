local spkui = require "spkui"

local n = 0
local HTML = [[<!doctype html><meta charset=utf-8>
<body style="font:24px sans-serif;text-align:center;margin-top:60px">
<h1 id=n>0</h1>
<button onclick="spkui_emit('mas', {})">+1</button>
<button onclick="spkui_emit('reset', {})">Reset</button>
</body>]]

spkui.on_message(function(name, data)
  if name == "mas" then n = n + 1 else n = 0 end
  spkui.eval("document.getElementById('n').textContent = " .. n)
end)

print(spkui.version())
spkui.run(HTML, "Contador (Lua)")
