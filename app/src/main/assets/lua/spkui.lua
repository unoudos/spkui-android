-- spkui para Android (Lua 5.4 en WASM con wasmoon) — la misma API que spkui de Python/C/etc., sin DLL.
--   local spkui = require "spkui"
--   spkui.on_message(function(name, data) spkui.eval("document.title = '" .. name .. "'") end)
--   spkui.run("<h1>Hola</h1><button onclick=\"spkui_emit('clic', {})\">+1</button>", "Demo")
-- run() NO bloquea: abre la ventana y vuelve; los manejadores siguen vivos mientras la app esté abierta.
-- Las funciones __spk_* las pone spkui_lua.js (puente con la página).
local M = { DEVTOOLS = 1, FRAMELESS = 2, ALWAYS_ON_TOP = 4, NO_DMABUF = 8, PLATFORM = "android-wasm" }

local handler = nil

function M.version() return tostring(__spk_version) end
function M.on_message(fn) handler = fn end
function M.eval(code) return __spk_eval(tostring(code)) end
function M.close() return __spk_close() end
function M.run(html, title) return __spk_run(tostring(html), tostring(title or "spkui")) end
function M.open() error("spkui.open() no está disponible en Android; usa spkui.run(html)") end

-- lo llama la página con cada spkui_emit(name, datos)
function __spkui_deliver(name, data)
  if handler then
    local ok, err = pcall(handler, tostring(name), tostring(data))
    if not ok then __spk_log("err", tostring(err)) end
  end
end

-- print() al panel de registro
_G.print = function(...)
  local t = {}
  for i = 1, select("#", ...) do t[i] = tostring((select(i, ...))) end
  __spk_log("out", table.concat(t, "\t"))
end

return M
