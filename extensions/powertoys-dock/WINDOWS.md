# Building and deploying on Windows

This is the part that cannot run on the Linux box: CsWinRT's projection step is
`cswinrt.exe`, and MSIX packaging is Windows only. Follow this on the Windows
machine, then send back the build log.

The project mirrors PowerToys' own extension template
(`src/modules/cmdpal/ExtensionTemplate/TemplateCmdPalExtension`), so if a step
here disagrees with the template, the template wins.

## 0. What is already proven

On Linux, in a `mcr.microsoft.com/dotnet/sdk:10.0` container:

- `dotnet restore DaedalusDock/DaedalusDock.csproj -p:Platform=x64 -p:EnableWindowsTargeting=true`
  **succeeds**. Every pinned version resolves, including the MSIX build tools.
- `HarnessUrl` and `HarnessClient` compile and pass nine assertions against a
  real `HttpListener` (see "What is verified" in ../README.md).

So the deliverable here is narrower than "make it build": it is **the WinRT and
MSIX half**, which needs a Windows host.

## 1. Prerequisites

| Thing | Why | Check |
|---|---|---|
| Windows 11 (or 10 21H2+) | the host's minimum | `winver` |
| PowerToys **0.98+** (Dock shipped there; **0.100+** for per-monitor) | CmdPal plus the Dock | PowerToys settings > Command Palette exists |
| **Developer Mode on** | an unsigned local package can be deployed | `Get-ItemProperty "HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock"\\.AllowDevelopmentWithoutDevLicense` |
| **.NET 10 SDK** | `TargetFramework=net10.0-windows10.0.26100.0` | `dotnet --list-sdks` prints a 10.x |
| Visual Studio with **WinUI application development** | MSIX single-project tooling | `vswhere -latest -requires Microsoft.VisualStudio.Workload.WindowsAppSDK` |

Install them:

```powershell
winget install --id Microsoft.DotNet.SDK.10 -e
winget install --id Microsoft.VisualStudio.2022.Community -e `
  --override "--quiet --add Microsoft.VisualStudio.Workload.ManagedDesktop --add Microsoft.VisualStudio.Workload.WindowsAppSDK --includeRecommended"
# Developer Mode
Start-Process ms-settings:developersettings
```

Developer Mode can also be set from an elevated shell:

```powershell
New-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock" `
  -Name AllowDevelopmentWithoutDevLicense -PropertyType DWORD -Value 1 -Force
```

## 2. Build

```powershell
cd <repo>\extensions\powertoys-dock
dotnet build DaedalusDock\DaedalusDock.csproj -c Debug -p:Platform=x64
```

**A successful build** prints:

```
Build succeeded.
    0 Warning(s)
    0 Error(s)
```

and leaves, under `DaedalusDock\bin\x64\Debug\net10.0-windows10.0.26100.0\`:

- `DaedalusDock.exe`
- `Microsoft.CommandPalette.Extensions.dll` and `Microsoft.CommandPalette.Extensions.Toolkit.dll`
- `Microsoft.CommandPalette.Extensions.winmd`
- `Shmuelie.WinRTServer*.dll`

Those four are the tell: if the toolkit DLL and the winmd are missing, the
package will deploy and be discovered, then fail to activate.

Warnings worth stopping for:

| Warning | Means |
|---|---|
| `CS0234 ... CommandPalette does not exist` | the package did not restore; run `dotnet restore` and read its error |
| `IL2081`, `IL2026` | trimming removed a type CsWinRT needs; they are suppressed as errors only for `IL2081`. Report anything else |
| `MSB3073 ... cswinrt.exe` | this is the Linux-only failure; on Windows it must not appear |

## 3. Deploy

**Building is not deploying.** A plain build does not update the registered
package, which is the single most common reason "my changes do nothing".

From Visual Studio: **Build > Deploy**, with the `DaedalusDock` project
selected and `DaedalusDock (Package)` as the launch profile (that is what
`Properties\launchSettings.json` provides; the `commandName` is `MsixPackage`
and `doNotLaunchApp` is true, so deploying does not try to run the exe).

From the command line, the same thing:

```powershell
# register the package built by the last build
dotnet build DaedalusDock\DaedalusDock.csproj -c Debug -p:Platform=x64 -t:Deploy

# or, for a signed package (release):
dotnet publish DaedalusDock\DaedalusDock.csproj -c Release -p:Platform=x64 `
  -p:PackageCertificateKeyFile=<your.pfx> -p:PackageCertificatePassword=<pw>
Add-AppxPackage -Path .\DaedalusDock\AppPackages\DaedalusDock_0.1.0.0_x64_Test\DaedalusDock_0.1.0.0_x64.msix
```

For an unsigned local deploy, Visual Studio makes a self-signed certificate from
the manifest's `Publisher="CN=DaedalusDock"` and installs it. If you deploy with
`-t:Deploy` instead, Developer Mode is what allows the unsigned package.

## 4. What a successful Deploy looks like

Four checks, in order. Each one failing points at a different layer.

```powershell
# 1. the package is registered
Get-AppxPackage -Name "Daedalus.PowerToysDock" | Format-List Name, Version, Status
#    Status must be Ok. Anything else is a deployment failure, not a code one.

# 2. the host can see the app extension
Get-AppxPackage -Name "Daedalus.PowerToysDock" | Select-Object -ExpandProperty InstallLocation
#    then: the folder holds DaedalusDock.exe, AppxManifest.xml and the Assets

# 3. Command Palette re-instantiates it
#    Open Command Palette, run "Reload" (the one subtitled
#    "Reload Command Palette Extension"), then search "Daedalus".
#    You should see the extension and its "Daedalus settings" command.

# 4. the band exists in the Dock
#    Right-click the Dock > Edit Dock > "+" in any region > the Daedalus band.
#    Its subtitle should read "Reading..." then "N running - M waiting".
```

Then set it up: Command Palette > "Daedalus settings" > **Server URL** and
**Bearer token**, and the band fills in within one poll (3 s).

If the band shows "Set the Daedalus server URL", the settings did not save. If it
shows "Bearer token rejected", the token is stale — `data/config.json` or the
server's boot log has the current one.

## 5. Verifying it actually works

The extension logs to its own folder:

```powershell
Get-Content "$env:LOCALAPPDATA\Packages\Daedalus.PowerToysDock_*\LocalCache\Local\*.log" -Tail 40
```

And the settings file it writes:

```powershell
Get-Content "$env:LOCALAPPDATA\Daedalus\powertoys-dock.json"
```

A working extension shows that file with your `ServerUrl` and a `Token`.

## 6. Troubleshooting, by symptom

| Symptom | Cause | Fix |
|---|---|---|
| Command Palette never lists "Daedalus" | `uap3:AppExtension Name` is not `com.microsoft.commandpalette`, or the package is not deployed | check `Package.appxmanifest`, re-Deploy, run Reload |
| listed, but activating does nothing | the three CLSIDs disagree, or `EntryPoint` was replaced with `Windows.FullTrustApplication` | all three GUIDs must be `6b2f3c14-9d7e-4a51-8c0e-2f1f0a5d3b77`; keep `$targetentrypoint$` |
| listed, band missing | `GetDockBands()` returned null, or a band item's command has no `Id` | band item commands must carry a non-empty `Id` |
| band shows the title but no number | the poll throws | check the log for `HarnessException` / `HttpRequestException` |
| deploy fails on signing | `Publisher` in the manifest does not match the certificate subject | make them identical, or deploy unsigned in Developer Mode |
| deploy succeeds, then "package is not signed" | Developer Mode off | turn it on (step 1) |
| `error MSB3073 ... cswinrt.exe` on Windows | the CsWinRT package is missing from the restore | `dotnet restore` and read the error; it must resolve 2.3.1 |

## 7. What to send back

The whole build log, not a summary:

```powershell
dotnet build DaedalusDock\DaedalusDock.csproj -c Debug -p:Platform=x64 *>&1 | Tee-Object build.log
```

and, if it builds but does not appear, the output of step 4's first two commands.
The error codes name the layer; with those two files I can tell a manifest
mistake from a code one without another round trip.

## 8. Uninstall / reinstall

```powershell
Remove-AppxPackage (Get-AppxPackage -Name "Daedalus.PowerToysDock").PackageFullName
```

A re-Deploy of the same version number does update the files, but Command Palette
keeps the old instance alive: run **Reload** after every Deploy, and bump
`Identity Version` if it refuses to register.
