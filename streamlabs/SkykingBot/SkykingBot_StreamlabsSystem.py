import json
import time
import urllib2

try:
    text_type = unicode
except NameError:
    text_type = str

ScriptName = "SkykingBot Streamlabs Bridge"
Website = ""
Description = "Sends Streamlabs Chatbot follows, tips, and hosts to SkykingBot."
Creator = "SkykingBot"
Version = "1.0.0"

ENDPOINT = "http://127.0.0.1:3000/api/integrations/streamlabs"
HEARTBEAT_INTERVAL = 15
script_enabled = False
last_heartbeat = 0


def _get(item, key, default=None):
    if hasattr(item, "get"):
        return item.get(key, default)
    try:
        return item[key]
    except (KeyError, IndexError, TypeError):
        return getattr(item, key, default)


def _first(item, keys, default=None):
    for key in keys:
        value = _get(item, key)
        if value is not None and value != "":
            return value
    return default


def _post(payload):
    request = urllib2.Request(
        ENDPOINT,
        json.dumps(payload),
        {"Content-Type": "application/json"},
    )
    response = urllib2.urlopen(request, timeout=3)
    response.close()


def _send_event(event_type, event_data):
    username = _first(
        event_data,
        ["username", "user", "name", "displayName"],
        "viewer",
    )
    payload = {"type": event_type, "username": text_type(username)}

    if event_type == "donation":
        amount = _first(event_data, ["amount", "value"])
        currency = _first(event_data, ["currency"], "USD")
        if amount is None:
            return
        payload["amount"] = float(amount)
        payload["currency"] = text_type(currency)
    elif event_type == "host":
        viewers = _first(
            event_data,
            ["viewers", "viewerCount", "count"],
            0,
        )
        payload["viewers"] = int(viewers)

    _post(payload)


def ScriptToggled(state):
    global script_enabled, last_heartbeat
    script_enabled = bool(state)
    if script_enabled:
        last_heartbeat = 0
        Tick()


def Init():
    return


def Tick():
    global last_heartbeat
    if not script_enabled or time.time() - last_heartbeat < HEARTBEAT_INTERVAL:
        return
    try:
        _post({"type": "heartbeat"})
        last_heartbeat = time.time()
    except Exception as error:
        Parent.Log(ScriptName, "SkykingBot is unavailable: " + str(error))


def OnEvent(event):
    if not script_enabled:
        return
    event_type = str(_get(event, "type", "")).strip().lower()
    event_type = event_type.replace("_", "").replace(" ", "")
    event_data = _get(event, "data", event)

    if event_type in ("follow", "newfollow", "newfollower"):
        normalized_type = "follow"
    elif event_type in ("donation", "tip"):
        normalized_type = "donation"
    elif event_type == "host":
        normalized_type = "host"
    else:
        return

    try:
        _send_event(normalized_type, event_data)
    except Exception as error:
        Parent.Log(ScriptName, "Could not send viewer event to SkykingBot: " + str(error))


def ReloadSettings(jsonData):
    return


def OpenReadMe():
    import os
    os.startfile(os.path.join(os.path.dirname(__file__), "README.txt"))


def Unload():
    global script_enabled
    script_enabled = False
