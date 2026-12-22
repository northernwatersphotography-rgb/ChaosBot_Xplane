if not SUPPORTS_FLOATING_WINDOWS then
  logMsg("SkykingBot requires a FlyWithLua version with floating-window support.")
  return
end

local ok_http, http = pcall(require, "socket.http")
local ok_ltn12, ltn12 = pcall(require, "ltn12")
local base_url = "http://127.0.0.1:3000"
local bot_enabled = false
local severity = 0
local twitch_status = "Waiting for bot"
local xplane_status = "Waiting for receiver"
local panel_status = "Disconnected"
local recent_events = {}
local active_errors = {}
local connection_message = ""
local saved_failures = {}
local active_failures = {}

if not ok_http or not ok_ltn12 then
  connection_message = "LuaSocket is unavailable. Check your FlyWithLua installation."
else
  http.TIMEOUT = 0.25
end

dataref("skyking_rel_engfai0", "sim/operation/failures/rel_engfai0", "writable")
dataref("skyking_rel_engfai1", "sim/operation/failures/rel_engfai1", "writable")
dataref("skyking_rel_vacuum", "sim/operation/failures/rel_vacuum", "writable")
dataref("skyking_rel_genera0", "sim/operation/failures/rel_genera0", "writable")

local failure_refs = {
  engine1_failure = {
    { id = "engine1", read = function() return skyking_rel_engfai0 end, write = function(value) skyking_rel_engfai0 = value end },
  },
  engine2_failure = {
    { id = "engine2", read = function() return skyking_rel_engfai1 end, write = function(value) skyking_rel_engfai1 = value end },
  },
  vacuum_failure = {
    { id = "vacuum", read = function() return skyking_rel_vacuum end, write = function(value) skyking_rel_vacuum = value end },
  },
  generator_failure = {
    { id = "generator", read = function() return skyking_rel_genera0 end, write = function(value) skyking_rel_genera0 = value end },
  },
  electrical_failure = {
    { id = "generator", read = function() return skyking_rel_genera0 end, write = function(value) skyking_rel_genera0 = value end },
    { id = "vacuum", read = function() return skyking_rel_vacuum end, write = function(value) skyking_rel_vacuum = value end },
  },
}

local function post_json(endpoint, body)
  local response = {}
  local _, status = http.request{
    url = base_url .. endpoint,
    method = "POST",
    headers = {
      ["content-type"] = "application/json",
      ["content-length"] = tostring(#body),
    },
    source = ltn12.source.string(body),
    sink = ltn12.sink.table(response),
  }
  return status
end

local function send_system_telemetry()
  if not ok_http or not ok_ltn12 then
    return
  end

  local body = string.format(
    '{"systems":{"engine1":%s,"engine2":%s,"generator":%s,"vacuum":%s}}',
    tostring(skyking_rel_engfai0),
    tostring(skyking_rel_engfai1),
    tostring(skyking_rel_genera0),
    tostring(skyking_rel_vacuum)
  )
  post_json("/api/xplane/telemetry", body)
end

local pending_results = {}

local function json_string(value)
  local escaped = {}
  value = tostring(value)
  for index = 1, #value do
    local byte = value:byte(index)
    if byte == 34 then
      escaped[#escaped + 1] = "\\\""
    elseif byte == 92 then
      escaped[#escaped + 1] = "\\\\"
    elseif byte == 8 then
      escaped[#escaped + 1] = "\\b"
    elseif byte == 9 then
      escaped[#escaped + 1] = "\\t"
    elseif byte == 10 then
      escaped[#escaped + 1] = "\\n"
    elseif byte == 12 then
      escaped[#escaped + 1] = "\\f"
    elseif byte == 13 then
      escaped[#escaped + 1] = "\\r"
    elseif byte < 32 then
      escaped[#escaped + 1] = string.format("\\u%04x", byte)
    else
      escaped[#escaped + 1] = string.char(byte)
    end
  end
  return '"' .. table.concat(escaped) .. '"'
end

local function report_action_result(action_id, ok, message)
  table.insert(pending_results, {
    id = action_id,
    ok = ok,
    message = message,
  })
end

local function send_pending_results()
  for index = #pending_results, 1, -1 do
    local result = pending_results[index]
    local body = string.format(
      '{"id":%d,"ok":%s,"message":%s}',
      result.id,
      result.ok and "true" or "false",
      json_string(result.message)
    )
    if post_json("/api/xplane/action-result", body) == 204 then
      table.remove(pending_results, index)
    end
  end
end

local function apply_action(action_id, command, failure_id, repair_amount)
  local ok, message = pcall(function()
    if command == "repair" then
      for _ = 1, math.min(repair_amount, #active_failures) do
        table.remove(active_failures)
      end
    else
      local refs = failure_refs[failure_id]
      if command ~= "fail" or not refs then
        error("Unsupported SkykingBot action: " .. tostring(failure_id))
      end
      table.insert(active_failures, failure_id)
      for _, ref in ipairs(refs) do
        if saved_failures[ref.id] == nil then
          saved_failures[ref.id] = { ref = ref, value = ref.read() }
        end
      end
    end

    for _, saved in pairs(saved_failures) do
      saved.ref.write(saved.value)
    end
    for _, active_failure in ipairs(active_failures) do
      for _, ref in ipairs(failure_refs[active_failure]) do
        ref.write(6)
      end
    end

    if command == "repair" then
      return "X-Plane failures restored to their previous state."
    end
    return "Applied X-Plane failure: " .. failure_id
  end)

  report_action_result(action_id, ok, tostring(message))
end

local function parse_status(body)
  local parsed_events = {}
  local parsed_errors = {}
  for line in body:gmatch("[^\r\n]+") do
	local key, value = line:match("^([^=]+)=(.*)$")
	if key == "enabled" then
	  bot_enabled = value == "true"
	elseif key == "severity" then
	  severity = tonumber(value) or 0
	elseif key == "twitch" then
	  twitch_status = value
	elseif key == "xplane" then
	  xplane_status = value
	elseif key == "panel" then
	  panel_status = value
	elseif key == "event" then
	  local timestamp, source, event_severity, detail = value:match("^([^|]+)|([^|]+)|([^|]+)|(.*)$")
	  if timestamp then
		table.insert(parsed_events, {
		  timestamp = timestamp,
		  source = source,
		  severity = event_severity,
		  detail = detail,
		})
	  end
	elseif key == "error" then
	  local code, message = value:match("^([^|]+)|(.*)$")
	  if code then table.insert(parsed_errors, { code = code, message = message }) end
	elseif key == "action" then
	  local action_id, command, failure_id, repair_amount = value:match("^(%d+);([^;]+);([^;]*);(%d+);")
	  if action_id then
		apply_action(tonumber(action_id), command, failure_id, tonumber(repair_amount))
	  end
	end
  end
  recent_events = parsed_events
  active_errors = parsed_errors
end

local function refresh_status()
  if not ok_http or not ok_ltn12 then
	return
  end

  local response = {}
  local _, status = http.request{
	url = base_url .. "/xplane/status",
	method = "GET",
	sink = ltn12.sink.table(response),
  }

  if status == 200 then
	connection_message = ""
	parse_status(table.concat(response))
  else
	connection_message = "Dashboard unavailable. Start SkykingBot on this computer."
  end
end

local function set_enabled(value)
  if not ok_http or not ok_ltn12 then
	connection_message = "Cannot toggle: LuaSocket is unavailable."
	return
  end

  local body = string.format('{"enabled":%s}', value and "true" or "false")
  local status = post_json("/api/toggle", body)

  if status == 200 then
	bot_enabled = value
	connection_message = ""
	refresh_status()
  else
	connection_message = "Could not reach the bot dashboard."
  end
end

function build_window(window, x, y)
  imgui.TextUnformatted("SkykingBot | X-Plane 12")
  imgui.TextUnformatted("GPL-3.0-only | No warranty | gnu.org/licenses/gpl-3.0.html")
  imgui.Separator()

  local changed, value = imgui.SliderInt(
	"Bot activation",
	bot_enabled and 1 or 0,
	0,
	1,
	bot_enabled and "ON" or "OFF"
  )
  if changed then
	set_enabled(value == 1)
  end

  imgui.TextUnformatted("Twitch: " .. twitch_status)
  imgui.TextUnformatted("X-Plane 12: " .. xplane_status)
  imgui.TextUnformatted("FlyWithLua panel: " .. panel_status)
  imgui.TextUnformatted("Failure severity: " .. tostring(severity))
  if connection_message ~= "" then
	imgui.TextUnformatted(connection_message)
  end

  imgui.Separator()
  if #active_errors > 0 then
	imgui.TextUnformatted("ERRORS - correct these issues in SkykingBot:")
	for index = 1, math.min(#active_errors, 4) do
	  imgui.TextUnformatted(active_errors[index].code .. ": " .. active_errors[index].message)
	end
  end

  imgui.Separator()
  imgui.TextUnformatted("Recent events")
  if #recent_events == 0 then
	imgui.TextUnformatted("No events yet.")
  end
  for index = 1, math.min(#recent_events, 8) do
	local event = recent_events[index]
	imgui.TextUnformatted(string.format(
	  "%s | %s | %s | %s",
	  event.timestamp,
	  event.source,
	  event.severity,
	  event.detail
	))
  end
end

local window = float_wnd_create(520, 390, 1, true)
float_wnd_set_title(window, "SkykingBot")
float_wnd_set_imgui_builder(window, "build_window")

local panel_visible = true
function skyking_toggle_window()
  panel_visible = not panel_visible
  if panel_visible then
    float_wnd_show(window)
  else
    float_wnd_hide(window)
  end
end

function update_panel()
  send_system_telemetry()
  refresh_status()
  send_pending_results()
end

do_often("update_panel()")

create_command(
  "FlyWithLua/skykingbot/toggle_window",
  "Show or hide the SkykingBot panel",
  "skyking_toggle_window()",
  "",
  ""
)

add_macro(
  "SkykingBot: show/hide panel",
  "skyking_toggle_window()",
  "",
  "deactivate"
)

refresh_status()
send_system_telemetry()
logMsg("SkykingBot panel loaded. Use the FlyWithLua macro or command to show or hide it.")
