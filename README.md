# OMP RGB quota

An F1-F12 RGB bar for the remaining OpenAI Codex five-hour quota in OMP. It reads the aggregate `capacity["openai-codex"]` from `omp usage --json`, using the `chat` meter. Two accounts at 0% and 100% give 50%. Weekly limits, Spark and credits are not included.

## Requirements

- OMP with JavaScript extensions and `omp usage --json` output that includes `capacity`.
- Node.js 22 or later.
- Windows for foreground-window detection and the native Razer and Corsair providers.
- A keyboard supported by the selected provider. Default device selection is limited; see the provider notes below.

The native Razer provider needs Synapse and its Chroma services. The native Corsair provider needs iCUE with Software/Game Integrations enabled. OpenRGB is a separate alternative for compatible hardware; see [first-time setup](#first-time-setup).

## Install

After the repository is published on GitHub, install it with:

```powershell
omp plugin install github.com/ASV93/omp-rgb-quota
```

For a local checkout, run these commands from its root:

```powershell
New-Item -ItemType Directory -Force .cache/tmp | Out-Null
$env:TEMP = Join-Path $PWD '.cache/tmp'
$env:TMP = $env:TEMP
npm ci --ignore-scripts
omp plugin link .
```

If the checkout is already linked, do not link it again. Restart OMP to load the plugin. Keep the checkout in place while it is linked, and restart OMP after changing its code or configuration.

The npm cache is local to `.cache/npm`. Koffi and the optional official Corsair `cue-sdk` package include prebuilt Windows x64 binaries. The plugin does not install drivers or global components. Razer supplies the Chroma DLL through its own installation. The focus watcher keeps temporary files in `.cache/tmp`.

After upgrading from an earlier version, restart any OMP sessions that were already open, including other terminal tabs. An old instance can keep its previous ownership reservation until it closes. Headless sessions and background jobs do not start lighting automatically.

## Use

The default `focusOnly: "auto"` follows each provider's capabilities. Full-keyboard integrations such as native Chroma pause when OMP loses focus. Providers that preserve the other keys, including iCUE and OpenRGB in an existing Direct mode, stay visible in the background. Set `focusOnly` to `true` or `false` to override this for every selected keyboard.

In Tern, VS Code or Windows Terminal, focus means the ancestor host application, not an individual tab. The plugin never activates a window or changes focus.

| Remaining quota | Color |
| --- | --- |
| 0-45% | Red |
| Above 45%, up to 65% | Yellow |
| Above 65%, up to 95% | Green |
| Above 95% | Blue |

It lights `floor(percentage * 12 / 100)` keys from F1. The remaining function keys are off. At 45%, F1-F5 are red; at 0%, all twelve are off. Less than one segment can also leave the whole bar off.

Commands inside OMP:

- `/rgb-quota status`: show the current percentage, state or error.
- `/rgb-quota refresh`: request a fresh reading.
- `/rgb-quota off`: stop polling and release lighting control.
- `/rgb-quota on`: enable polling and resume when focus permits.

Only one session owns the lighting at a time. It releases ownership when all selected providers are paused or fail. If another session owns it, it waits and retries without terminating that session. Invalid or stale quota data releases lighting control instead of displaying a guessed value. A failed focus watcher never counts as foreground focus; background-safe providers may continue in automatic mode.

### Razer / Synapse

The native provider loads the official `RzChromaSDK64.dll` from System32 through Koffi. It does not use Chroma REST or an HTTP server. Keep Synapse running and allow OMP in Chroma Apps if prompted.

The current native key map supports only the model listed in [`src/chroma.mjs`](src/chroma.mjs). Selecting another name does not add a key map. Chroma broadcasts to Razer keyboards, so the provider refuses to run when it detects multiple Razer keyboards.

Chroma replaces the whole keyboard canvas and cannot read or reliably overlay the current Synapse effect. Its default background is dim white (`32,32,32`). This background applies only to providers that need a full-keyboard canvas; it is not painted over iCUE or OpenRGB lighting. Set `chromaBackground` to another RGB color, or `null` to refuse full-canvas control. In automatic focus mode, losing focus calls `UnInit` to return control to Synapse without reconstructing its profile or applying `CHROMA_NONE`.

### Corsair / iCUE

The provider uses the official optional [`cue-sdk`](https://github.com/CorsairOfficial/cue-sdk-node) package. It writes F1-F12 on shared layer 128 with opaque colors, including unlit keys. Releasing control makes those keys transparent so the lower iCUE effects show again. It does not request exclusive control or intercept keys and macros.

Default selection is listed in [`src/icue.mjs`](src/icue.mjs). An explicit `deviceNames` list can select other keyboards with the required F1-F12 LEDs, but broader hardware compatibility is not verified. Automated checks exercise the SDK API; they do not establish physical Corsair hardware support. Diagnostics report a missing Visual C++ runtime without installing it automatically.

### OpenRGB

[OpenRGB](https://openrgb.org/) is a separate application that controls compatible RGB hardware without requiring Synapse or iCUE. Install it separately from this plugin and keep its SDK server running while using this provider. The plugin does not install or launch OpenRGB, change its modes or load its profiles.

OpenRGB 1.1 on Windows has been physically verified with a supported Razer keyboard. Check OpenRGB's [supported devices](https://openrgb.org/devices_1.1.html) before installing: support varies by model, not just manufacturer. The plugin's default device names are listed in [`src/rgb.mjs`](src/rgb.mjs). Other keyboards need an explicit `deviceNames` list matching the name shown in OpenRGB, plus suitable F1-F12 LEDs.

#### First-time setup

1. Download OpenRGB for your OS from the [official releases page](https://openrgb.org/releases.html). On Windows, you can extract the portable build into a writable folder on any drive.
2. If the plugin is already active, run `/rgb-quota off` in its owning OMP session. Exit competing RGB applications, including their tray applications, before giving OpenRGB control of the same keyboard.
3. On Windows, for an initial launch without scanning hardware, run this from the folder containing `OpenRGB.exe`:

   ```powershell
   .\OpenRGB.exe --gui --nodetect --noautoconnect --config .\config
   ```

   In OpenRGB's detection settings, disable detectors for hardware you do not intend to control, enable your keyboard's detector and save the settings. Then rescan for devices. Keep using the same `--config` folder on later launches.
4. Select the keyboard and choose **Direct** mode. Set the static colors you want on the rest of the keyboard in OpenRGB before starting the plugin. For example, RGB `32,32,32` is dim white. Save this base as an OpenRGB profile so you can load it again on later launches.
5. Start OpenRGB's SDK server on `127.0.0.1`, port `6742`. The server has no authentication: keep it bound to loopback, not a LAN address or `0.0.0.0`. Native providers do not need this server.
6. Create or edit `omp-rgb-quota.local.json` in the linked plugin checkout, merging this setting with any existing configuration:

   ```json
   {
     "provider": "openrgb"
   }
   ```

   Choose the provider explicitly for this setup. Automatic selection falls back only when the native SDK is unavailable and the manufacturer's application is not detected controlling the keyboard. A native permission error does not trigger fallback. Outside Windows, also set `focusOnly` to `false`.
7. From the plugin checkout, run `npm run devices`. With `provider: "openrgb"`, this is a read-only SDK diagnostic. For the selected keyboard, check that `directModeAvailable`, `directModeActive`, `functionKeysIndividuallyAddressable` and `preservesOtherStaticColors` are all `true`. If the device list is empty, check both OpenRGB's detection and the plugin's `deviceNames` selection.
8. Start or restart OMP to load the configuration and run `/rgb-quota status`. Check the physical F1-F12 bar and the rest of the keyboard; SDK acceptance alone cannot confirm the LEDs changed.

#### Running in the background

Keep one OpenRGB instance running; minimizing it to the tray is enough. The SDK server must be running on every launch, and you must load your static base before enabling the plugin.

On Windows, you can also start it from its own folder with the following command. Close the existing OpenRGB instance first, and replace `quota-background` with the name of the profile you saved:

```powershell
.\OpenRGB.exe --startminimized --noautoconnect --config .\config --profile quota-background --server --server-host 127.0.0.1 --server-port 6742
```

This does not configure startup at login. If you configure that separately, use absolute paths for the executable and configuration folder so they do not depend on the working directory. Load the same base profile.

#### What OpenRGB preserves

OpenRGB saves and restores the selected function keys' static colors on the same connection and device. Its color buffer may not reflect a theme previously displayed by firmware, Synapse or iCUE. Some drivers send the whole buffered frame even for a single-key update, so prepare the base in OpenRGB first; otherwise other keys may go dark or change color. The plugin's `chromaBackground` setting does not fill the OpenRGB background.

The diagnostic's `preservesOtherStaticColors` flag refers to that known static buffer. The [SDK protocol](https://gitlab.com/CalcProgrammer1/OpenRGB/-/blob/master/Documentation/OpenRGBSDK.md) exposes LED names, controller colors and modes, but does not certify transparent overlays, preservation of firmware animations, or coexistence with vendor software. Unsupported layouts and inactive Direct mode are rejected rather than changing the whole keyboard or switching modes automatically.

USB disconnection, forced termination or power loss can prevent cleanup or color restoration. Releasing the plugin restores its saved function-key colors, not the previous vendor application's effect.

#### Troubleshooting

- An I2C/SMBus or PawnIO warning on Windows concerns interfaces used by hardware such as RAM, motherboards and some graphics cards. If your USB keyboard is detected and working, that warning alone is not a reason to install PawnIO or run as administrator. Follow OpenRGB's hardware-specific instructions if the keyboard itself is missing.
- If the SDK connection fails, check that the server is running on the configured host and port. The SDK port defaults to `6742`; `6743` is the plugin's separate session-ownership reservation.
- If lighting flickers, gets overwritten or access is denied, check for competing RGB applications and background components. Closing a vendor application's main window may leave them running.
- After restarting OpenRGB, check Direct mode and reload your base profile before resuming the plugin. Use `/rgb-quota refresh` to retry after an error.

## Configuration

Create `omp-rgb-quota.local.json` in the linked checkout to use one private configuration across projects. A file with the same name in OMP's working directory overrides it. An explicit `OMP_RGB_QUOTA_CONFIG` path overrides both; for example, from the checkout root before starting OMP:

```powershell
$env:OMP_RGB_QUOTA_CONFIG = Join-Path $PWD 'omp-rgb-quota.local.json'
```

Example using automatic focus policy and the default dim white background:

```json
{
  "enabled": true,
  "provider": "auto",
  "focusOnly": "auto",
  "chromaBackground": { "red": 32, "green": 32, "blue": 32 },
  "nativeTimeoutMs": 3000,
  "recoveryAttempts": 3,
  "recoveryDelayMs": 1000,
  "pollIntervalMs": 60000,
  "maxAgeMs": 600000,
  "deviceNames": []
}
```

- `provider`: `auto`, `chroma`, `icue` or `openrgb`. Automatic selection can use different native providers for different supported keyboards.
- `focusOnly`: `"auto"` by default, or a boolean override. Automatic mode requires focus only for providers that replace the background. `true` restricts all providers to foreground use; `false` keeps all providers active without starting a focus watcher. Windows checks foreground focus every 500 ms. For OpenRGB outside Windows, set this to `false`.
- `chromaBackground`: dim white (`{"red":32,"green":32,"blue":32}`) by default. Only affects full-canvas Chroma rendering; `null` disables that rendering.
- `recoveryAttempts`: additional attempts after a transient SDK failure, 0-10, default 3. Zero disables recovery retries.
- `recoveryDelayMs`: initial retry delay, 100-30000 ms, default 1000. Each retry doubles the delay, capped at 30 seconds.
- `deviceNames`: an empty list selects the limited defaults in the provider sources. Explicit names restrict selection; they do not bypass Chroma's model and broadcast restrictions.
- `nativeTimeoutMs`: native connection/access wait, 200-5000 ms, default 3000. Chroma waits for the SDK access event before sending colors. This timeout cannot interrupt a blocked synchronous DLL call.
- `host`, `port`: OpenRGB server, default `127.0.0.1:6742`.
- `timeoutMs`: OpenRGB timeout, 100-800 ms, default 700.
- `lockPort`: local ownership reservation, default 6743. Use the same value for sessions sharing keyboards, distinct from the OpenRGB SDK port.
- `pollIntervalMs`: 10000-3600000 ms, default 60000. Polling continues for background-safe providers. If every selected provider needs focus, polling pauses with lighting; expired quota is refreshed on return. OMP or broker caching can delay readings.
- `maxAgeMs`: 1000-3600000 ms, default 600000. Every report contributing to the aggregate must be fresh. An elapsed reset requires a new report; it never implies 100% remaining.
- `ompBin`: optional OMP executable. Packaged OMP reuses its executable; other environments search `PATH`. Shell launchers such as `.cmd` and `.bat` are not supported.

Configuration does not store tokens or account IDs. Local configuration files are ignored by Git.

## Recovery after sleep

Connection loss and the Chroma access timeout can occur while vendor services recover after hibernation. The plugin releases the failed integration and creates a fresh provider for each recovery attempt. With the defaults, it retries three times after the initial failure, waiting 1, 2 and 4 seconds between attempts. Intermediate failures appear in `/rgb-quota status`; a warning is shown only if recovery is exhausted.

Permission refusals, invalid configuration and unsupported layouts are not retried. After a terminal error, automatic attempts stop. `/rgb-quota refresh`, `/rgb-quota on`, or regaining foreground focus when focus tracking is enabled starts a new recovery cycle. Turning the plugin off cancels pending recovery.

## Development

```powershell
npm run check
npm test
```

The automated tests do not need accounts or keyboards. They check the native Chroma ABI buffer, use a local TCP fixture for OpenRGB and exercise the iCUE API with simulated SDK responses. Physical device behavior needs separate hardware testing.

To inspect devices without writing lighting:

```powershell
npm run devices
```

For a bounded preview using the same controller and focus watcher:

```powershell
npm run preview -- --seconds 15
```

Ctrl+C releases control. The preview needs real quota data and a supported device.

## Uninstall

For either an installed copy or a linked checkout:

```powershell
omp plugin uninstall omp-rgb-quota
```

Use `/rgb-quota off` before removal to release lighting, then restart OMP. Remove any `OMP_RGB_QUOTA_CONFIG` environment setting you no longer need.

## License

[MIT](LICENSE)
