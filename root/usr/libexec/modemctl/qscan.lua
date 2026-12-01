#!/usr/bin/env lua
-- Send one slow AT command (default AT+QSCAN=3,1) and wait up to <timeout>
-- seconds for its final OK/ERROR. The quectel library's send() gives up
-- after one second of silence, and a scan is silent until it finishes,
-- so this takes the port lock through the library and reads on its own.
-- Usage: qscan.lua [timeout] [command]

package.path = "/usr/lib/lua/?.lua;/usr/lib/lua/?/init.lua;" .. package.path

local ok, quectel = pcall(require, "quectel")
if not ok then
	io.stderr:write("quectel Lua library is not installed\n")
	os.exit(2)
end

local posix = require("posix")
local utils = quectel.utils

local timeout = tonumber(arg[1]) or 240
local command = arg[2] or "AT+QSCAN=3,1"
local cfg = quectel.load_config()

-- Wait up to 15 s for the lock; declare we may hold it for the whole scan.
local modem = quectel.modem.new(cfg.device, 2, 15000, 0, timeout + 30)
local opened, err = modem:open()
if not opened then
	io.stderr:write("cannot open modem: " .. tostring(err) .. "\n")
	os.exit(1)
end

-- Drop anything left unread on the port.
for _ = 1, 50 do
	local d = posix.read(modem.fd, 4096)
	if not d or #d == 0 then break end
end

posix.write(modem.fd, command .. "\r\n")

local buf, start, done = {}, utils.now(), false
while utils.now() - start < timeout do
	local d = posix.read(modem.fd, 4096)
	if d and #d > 0 then
		buf[#buf + 1] = d
		local full = table.concat(buf)
		if full:match("\r\nOK\r\n$") or full:match("ERROR[^\r\n]*\r\n$") then
			done = true
			break
		end
	else
		utils.sleep(0.25)
	end
end

modem:close()
io.write(table.concat(buf))

if not done then
	io.stderr:write(string.format("no final response after %d s\n", timeout))
	os.exit(3)
end
