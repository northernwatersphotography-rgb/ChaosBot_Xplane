# SkykingBot for X-Plane 12

SkykingBot listens for Twitch cheers, subscriptions, and gifted subscriptions. Its Windows dashboard and FlyWithLua panel show events, active errors, and failure severity. Optional donation handlers are disabled by default; remote providers need a separately configured local relay.

## Compatibility

SkykingBot is for X-Plane 12 only. It is not compatible with Microsoft Flight Simulator 2020 or 2024. Failure actions use X-Plane's standard failure datarefs and are designed for the Zibo 737 and LevelUP 737. Aircraft and mod versions may handle failures differently, so verify the effects in your installed version. Compatibility has not been independently verified for every Zibo or LevelUP release.

## License

SkykingBot is released under GNU GPL version 3 only. See [LICENSE](LICENSE) or the full terms at <https://www.gnu.org/licenses/gpl-3.0.html>. The software is provided without warranty.

## Build the Windows installer

1. Install Node.js 22 or newer and Inno Setup 6 or 7.
2. From the repository folder, run `npm install`.
3. Run `powershell -ExecutionPolicy Bypass -File installer\build.ps1`.
4. Find `SkykingBot-Setup.exe` in `dist\installer`.

During installation, select the X-Plane **FlyWithLua Scripts** folder, normally `X-Plane 12\Resources\plugins\FlyWithLua\Scripts`. The installer places `SkykingBot.lua` there. FlyWithLua with floating-window support must already be installed. If X-Plane is under a protected folder such as `Program Files`, the installer may request permission to write the Lua file.

## Connect Twitch

The installer starts SkykingBot and opens its local dashboard. Create a Twitch application in the [Twitch Developer Console](https://dev.twitch.tv/console/apps) and register `http://127.0.0.1:3000/auth/twitch/callback` as its OAuth Redirect URL. Choose a confidential application, then enter its Client ID and Client Secret and the channel to monitor. These app credentials and tokens are stored in the local `config.json`; keep it private. Select **Authorize with Twitch** and sign in to the bot account. SkykingBot requests `chat:read` and `chat:edit`; Twitch displays the permission prompt before granting access. No Twitch password is collected by SkykingBot.

Twitch access tokens expire. SkykingBot validates and refreshes them automatically using the refresh token. Twitch may revoke authorization or require a new consent grant; if that happens, the dashboard reports the issue and asks you to authorize again. Keep the bot account's permissions current and reconnect when prompted. Use the dashboard or in-simulator switch to activate or deactivate the bot.

The FlyWithLua panel communicates with the dashboard at `http://127.0.0.1:3000`. If it reports that the dashboard is unavailable, make sure SkykingBot is running. Use the FlyWithLua **SkykingBot: show/hide panel** macro or bind the `FlyWithLua/skykingbot/toggle_window` command to show or hide the panel. The panel applies failure and repair actions through X-Plane's standard failure datarefs.

Active issues remain visible in the dashboard until corrected. The error window then allows you to close it. Use **Copy log.txt** to copy diagnostic details for a report. The dashboard listens on this computer only.

## Test

Run `npm test` to exercise Twitch consent, permission validation, connection, and refresh-token rotation with mocked responses. The tests use no real credentials and do not contact Twitch.
