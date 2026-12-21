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

## First-time setup

The installer starts SkykingBot and opens its local dashboard. Twitch and X-Plane use separate connections:

1. **Connect Twitch.** Create an application in the [Twitch Developer Console](https://dev.twitch.tv/console/apps). Set its OAuth Redirect URL to `http://127.0.0.1:3000/auth/twitch/callback` and choose confidential application type. Enter its Client ID and Client Secret, plus the channel to monitor, in the dashboard; select **Save app settings**.
2. **Authorize the bot account.** Select **Open Twitch and authorize bot account**. Sign in to the Twitch account SkykingBot should use and approve the requested `chat:read` and `chat:edit` permissions. These allow the bot to read chat/events and send chat replies; the account must be a moderator or broadcaster to use `!repair`. Twitch returns authorization to the running app automatically. **Do not copy or paste an OAuth code or token**; no code-entry step is required. SkykingBot stores app credentials and tokens in local `config.json`; keep it private. Your Twitch password is never collected.
3. **Connect X-Plane 12.** The installer places `SkykingBot.lua` in the FlyWithLua Scripts folder you selected. Start X-Plane 12 with FlyWithLua installed, then wait for the dashboard to show the FlyWithLua panel as connected. X-Plane does not require Twitch OAuth or a separate simulator authorization code. Activate the bot only after Twitch is connected and the simulator panel is detected.

If Twitch asks for consent again or revokes access, use the dashboard's reconnect button. Access tokens are validated and refreshed automatically when possible. Keep SkykingBot running during authorization so Twitch can return to its local callback URL.

The FlyWithLua panel communicates with the dashboard at `http://127.0.0.1:3000`. If it reports that the dashboard is unavailable, make sure SkykingBot is running and that `SkykingBot.lua` is in the selected FlyWithLua Scripts folder. Use the FlyWithLua **SkykingBot: show/hide panel** macro or bind the `FlyWithLua/skykingbot/toggle_window` command to show or hide the panel. The panel applies failure and repair actions through X-Plane's standard failure datarefs.

Active issues remain visible in the dashboard until corrected. The error window then allows you to close it. Use **Copy log.txt** to copy diagnostic details for a report. The dashboard listens on this computer only.

## Test

Run `npm test` to exercise Twitch consent, permission validation, connection, and refresh-token rotation with mocked responses. The tests use no real credentials and do not contact Twitch.
