# Daedalus dock band for PowerToys Command Palette

One dock band with one item, showing what the harness is doing:
`2 running - 1 waiting`. Click it to open the harness in a browser.

## What it reads

Two routes of the harness's own API, every 3 seconds. Both need the bearer
token.

| Shown as | Source | Field |
|---|---|---|
| `N running` | `GET /api/sessions` | rows where `promptActive` or `backgroundActive` is true |
| `M waiting` | `GET /api/pending` | one entry per permission or question a live agent is blocked on |

`/api/sessions` builds each row through the same `readThreadStatus` the
`/events` socket publishes (`server/src/sessions.ts`), so the band and the app
cannot disagree about what is running.

## Settings

The extension's settings page in Command Palette takes:

- **Server URL** - origin only, e.g. `http://192.168.1.20:4001`. A bare
  `host:port` is accepted and gets `http://`. The deployed harness listens on
  4001 (`DAEDALUS_PORT`), and `pnpm dev` prints its own.
- **Bearer token** - the one the server prints at boot. The field starts empty
  every time: a saved token is never read back into a text box, and leaving it
  blank keeps the stored one. A remote server needs this; there is no
  unauthenticated route except `/api/health`.

Both are written to `%LOCALAPPDATA%\Daedalus\powertoys-dock.json`. The token is a
credential - treat that file as one.

## Requirements

- PowerToys with Command Palette and the Dock (0.98 or later; the dock shipped
  there). Multi-monitor Dock needs 0.100+.
- `Microsoft.CommandPalette.Extensions` **0.9.260303001 or later** for
  `GetDockBands()`. This project pins 0.12.260812002. The C# toolkit is **inside
  that one package** (`lib/net8.0-windows.../Microsoft.CommandPalette.Extensions.Toolkit.dll`);
  there is no `...Extensions.Toolkit` package id on nuget.org.
- .NET 10 SDK, Visual Studio with the WinUI / Windows App SDK workloads, and
  Developer Mode on, to build and deploy the package.

## What is verified, and what is not

Verified on Linux without a Windows SDK:

- `dotnet restore` succeeds against the real 0.12.260812002 package.
- `HarnessUrl` and `HarnessClient` compile under `net10.0` and pass a check
  program against a real `HttpListener`: a bare host gains `http` and port 4001,
  a deep link is cut to its origin, `ftp:` is refused, and the client returns
  `running=2 waiting=2`, `Bearer token rejected` on a 401, `Set the Daedalus
  bearer token` when none is set, and `Daedalus server unreachable` for a dead
  port.

Not verified, because it cannot run here:

- The build stops at CsWinRT's projection step
  (`cswinrt.exe` is a Windows executable), so `DaedalusExtension`,
  `DaedalusCommandsProvider`, `OpenHarnessCommand` and `SettingsPage` have never
  been through a compiler. Their API use was checked by reading the toolkit
  source in `microsoft/PowerToys`
  (`GetDockBands()` returns `ICommandItem[]?`, `WrappedDockItem(IListItem[], id,
  title)`, `SettingsChanged` is `TypedEventHandler<object, Settings>`,
  `Subtitle` is settable, `CommandSettings` is the `ICommandSettings` base).
- MSIX packaging, which needs Windows.

## Build and deploy

**Read [WINDOWS.md](WINDOWS.md)** - it is the whole procedure: required
workloads, the exact build line, what a successful build prints, the difference
between building and deploying, the four checks that prove the host sees the
extension, and a troubleshooting table by symptom.

The short version:

```powershell
cd extensions/powertoys-dock
dotnet build DaedalusDock\DaedalusDock.csproj -c Debug -p:Platform=x64
```

Then **Build > Deploy** in Visual Studio (a plain build does not update the
registered package), **Reload** in Command Palette, and pin the band via
**Edit Dock > +**.

## Project layout

Mirrors PowerToys' extension template, pins and all:

| File | Role |
|---|---|
| `Directory.Packages.props` | every version, once (Central Package Management) |
| `DaedalusDock/DaedalusDock.csproj` | the template's property set, plus the MSIX build tools |
| `DaedalusDock/Package.appxmanifest` | COM server + `windows.appExtension` registration |
| `DaedalusDock/Properties/launchSettings.json` | the `MsixPackage` profile Deploy uses |
| `DaedalusDock/Properties/PublishProfiles/*.pubxml` | self-contained publish, per architecture |
| `DaedalusDock/Assets/*` | the images the manifest names, at MSIX scale variants |

## Why it mutates the item instead of refreshing the band

`GetDockBands()` is asked once, at registration, and a band appears to be a
snapshot bound at that point - neither `RaiseItemsChanged` on the band's page nor
a session transition reliably makes the host re-pull it
([microsoft/PowerToys#50367](https://github.com/microsoft/PowerToys/issues/50367),
open). So the band item is built once and its `Subtitle` is rewritten in place on
the timer, which is also how the built-in Time & Date band keeps its clock
current. The item's command opens a URL through the shell rather than depending
on the host re-activating the extension, which is the failure that issue reports.

Only a changed subtitle is written: the host repaints on property change, and a
3-second no-op write is a repaint for nothing.

## Source files

| File | Role |
|---|---|
| `DaedalusDock/Program.cs` | COM server entry point (`-RegisterProcessAsComServer`) |
| `DaedalusDock/DaedalusExtension.cs` | `IExtension`; its GUID is the CLSID in the manifest |
| `DaedalusDock/Commands/DaedalusCommandsProvider.cs` | the band, the poll timer, the reading |
| `DaedalusDock/HarnessClient.cs` | the two HTTP reads and their failure wording |
| `DaedalusDock/DaedalusSettingsStore.cs` | the settings file |
| `DaedalusDock/Commands/SettingsPage.cs` | the settings form the host draws |
| `DaedalusDock/Commands/OpenHarnessCommand.cs` | opens the harness in a browser |
| `DaedalusDock/Package.appxmanifest` | registers the COM server and the app extension |
