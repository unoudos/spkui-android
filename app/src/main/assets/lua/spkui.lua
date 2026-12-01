-- spkui para Android (Lua con fengari) — la misma API que spkui de Python/C/etc., sin DLL.
--   local spkui = require "spkui"
--   spkui.on_message(function(name, data) spkui.eval("document.title = '" .. name .. "'") end)
--   spkui.run("<h1>Hola</h1><button onclick=\"spkui_emit('clic', {})\">+1</button>", "Demo")
-- run() NO bloquea: abre la ventana y vuelve; los manejadores siguen vivos mientras la app esté abierta.
local js = require "js"
local host = js.global.__spkhost

local M = { DEVTOOLS = 1, FRAMELESS = 2, ALWAYS_ON_TOP = 4, NO_DMABUF = 8, PLATFORM = "android-fengari" }

function M.version() return tostring(host.version) end

function M.on_message(fn)
  -- JS llama a deliver(name, json): según cómo lo envuelva fengari puede llegar `this` delante
  host.deliver = function(a, b, c)
    local name, data = a, b
    if c ~= nil then name, data = b, c end
    local ok, err = pcall(fn, tostring(name), tostring(data))
    if not ok then host:log("err", tostring(err)) end
  end
end

function M.eval(code) return host:eval(tostring(code)) end
function M.close() return host:close() end
function M.run(html, title) return host:run(tostring(html), tostring(title or "spkui")) end
function M.open() error("spkui.open() no está disponible en Android; usa spkui.run(html)") end

-- print() al panel de registro
_G.print = function(...)
  local t = {}
  for i = 1, select("#", ...) do t[i] = tostring((select(i, ...))) end
  host:log("out", table.concat(t, "\t"))
end

return M
