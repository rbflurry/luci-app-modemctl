# luci-app-modemctl

A LuCI app that brings the cellular features of GL.iNet's stock firmware to **vanilla OpenWrt**
on the **GL.iNet GL-X3000 (Spitz AX)** and its **Quectel RM520N-GL** 5G modem.

It adds a **Modem** menu to LuCI with four pages:

| Page | What it does |
| --- | --- |
| **Text Messages** | Read, reply to, send and delete SMS. Shows character and message-part counts while you type. |
| **SIM Slots** | Shows both SIMs (operator, ICCID, IMSI) and switches the active slot. Each slot has its own APN and TTL / hop-limit setting. |
| **Band Locking** | Picks the allowed and preferred network mode and which 3G / LTE / 5G NR bands are enabled. Shows the bands in use now (including carrier aggregation) and live per-carrier signal. |
| **Cell Info** | Shows the carriers in use and tower details (eNB / gNB ID, sector, cell ID, TAC, PCI) with a CellMapper link, plus neighbour cells and a full network scan of every nearby LTE and 5G cell. |

## Screenshots

| Text Messages | SIM Slots |
| --- | --- |
| ![Text Messages](docs/screenshots/sms.png) | ![SIM Slots](docs/screenshots/sim.png) |
| **Band Locking** | **Cell Info** |
| ![Band Locking](docs/screenshots/bands.png) | ![Cell Info](docs/screenshots/cells.png) |

Phone numbers, SIM identifiers and tower IDs are masked in these screenshots.

Everything goes through **ModemManager** (`mmcli`), so it works with a standard
`proto 'modemmanager'` cellular interface and does not compete with ModemManager for the modem.

## Firmware

This app is built and tested on **[vjt/openwrt-glinet-x3000](https://github.com/vjt/openwrt-glinet-x3000)**,
an OpenWrt 25.12 build for the GL-X3000. Flash one of its
[pre-built releases](https://github.com/vjt/openwrt-glinet-x3000/releases) (the `...-squashfs-sysupgrade.bin`)
and this app works as-is. That image already has what this app relies on:

- the kernel and PCIe fixes that make the RM520N-GL work on the mainline MHI driver;
- ModemManager with the `wwan` cellular interface (`proto 'modemmanager'`);
- [quectel-5g-tools](https://github.com/vjt/quectel-5g-tools), the Quectel AT helpers (`5g-info`, the `quectel`
  Lua library, `5g-led-bars`), plus a ModemManager patch that leaves the modem's USB AT ports free for them.

**Other OpenWrt 25.12 builds** for the X3000 might work, but you'll have to add the pieces of that firmware yourself:

- **For the modem to appear at all:** its kernel patch adding the RM520N-GL's PCI ID, `pcie_port_pm=off`, and the
  `/etc/hotplug.d/wwan/10-mhi-runtime-pm` script. See its
  [x3000/README.md](https://github.com/vjt/openwrt-glinet-x3000/blob/openwrt-25.12/x3000/README.md) for what each fix does.
- **For tower info, per-carrier signal and the full scan:** `quectel-5g-tools`, and the ModemManager `ignore-tty`
  patch so ModemManager doesn't take `/dev/ttyUSB2`.

Without the Quectel tools, SMS, SIM slots and band locking still work. Cell Info and the signal readings fall back to
ModemManager, and the scan is unavailable.

GL.iNet's own firmware (OpenWrt 21.02 with `opkg`) is not supported.

## Requirements

- OpenWrt 25.12 with LuCI (`apk` package manager); older releases are untested.
- `modemmanager` with the modem on a `proto 'modemmanager'` interface (`luci-proto-modemmanager`).
- `rpcd-mod-ucode` (installed with LuCI on current releases).
- Optional: [quectel-5g-tools](https://github.com/vjt/quectel-5g-tools) (see above). When installed, Cell Info and
  Band Locking read the serving cell, carrier aggregation and per-carrier signal from the modem's AT port, which is
  more accurate than what ModemManager reports over MBIM.

Tested with a GL-X3000 (RM520N-GL, firmware `RM520NGLAAR01A07M4G`, MBIM over PCIe) on AT&T and
T-Mobile SIMs. Other ModemManager-supported modems should work for SMS, SIM slots and band locking;
Cell Info's band detection and the scan are Quectel-specific.

## Install

### Option 1: download the package (recommended)

On the router:

```sh
wget -O /tmp/luci-app-modemctl.apk https://github.com/rbflurry/luci-app-modemctl/releases/latest/download/luci-app-modemctl.apk
apk add --allow-untrusted /tmp/luci-app-modemctl.apk
```

`--allow-untrusted` is needed because the package isn't signed with OpenWrt's key. The package is
architecture-independent and built for **OpenWrt 25.12**, which uses the `apk` package manager.

Installing restarts `rpcd`, which signs you out of LuCI. Sign in again and open **Modem**.

- **Upgrade:** run the same two commands. Your settings in `/etc/config/modemctl` are kept.
- **Remove:** `apk del luci-app-modemctl`. This also removes the TTL / hop-limit rule it created.

### Option 2: copy the files from Windows (no package)

From Windows 10 or 11 (uses the built-in `ssh` and `tar`), in this folder:

```powershell
.\install.ps1 -Router root@192.168.1.1
```

The script uses a single SSH session. Key-based login is easiest; with a password, `ssh` asks for it.
It copies the files and keeps an existing `/etc/config/modemctl`. It also sets file permissions,
enables the service and restarts `rpcd`, which signs you out of LuCI, so sign in again afterwards.

Then reload LuCI and open **Modem**. If a page looks unchanged after an update, press **Ctrl+F5**
on it: LuCI requests view files with an unchanged version string, so browsers can keep the old copy.

### Option 3: build the package yourself

Copy this folder to `feeds/luci/applications/luci-app-modemctl` in an OpenWrt buildroot or SDK, then:

```sh
./scripts/feeds update -i luci
./scripts/feeds install luci-app-modemctl
make menuconfig    # LuCI -> Applications -> luci-app-modemctl
make package/luci-app-modemctl/compile
```

## Making a release

The GitHub Actions workflow in `.github/workflows/build.yml` builds the package with the official
OpenWrt SDK.

- **Release:** push a tag starting with `v` to build and publish:

  ```sh
  git tag v1.1.0
  git push origin v1.1.0
  ```

  The tag sets the package version (`v1.1.0` becomes `1.1.0-r1`). The workflow then creates a GitHub
  release with `luci-app-modemctl.apk` (a fixed name, for the `latest/download` link above), the versioned
  file, and `sha256sums`.
- **Test build:** to build without releasing, run the workflow from the **Actions** tab (*Run workflow*).
  You can choose another OpenWrt release there, such as `SNAPSHOT`. The package is attached to the run as
  an artifact.

## Using it

### Text Messages

- **Inbox:** shows messages stored on the modem and SIM, newest first, and refreshes every 30 seconds.
- **Reply:** fills in the sender's number in the compose box.
- **Note:** sending and receiving only work if your plan includes SMS. Many data-only and home-internet
  plans don't. If a send "succeeds" but never arrives, or nothing is ever received, check the plan first.

### SIM Slots

- **Switching** shows a confirmation, then runs in the background: it takes the cellular interface down,
  switches the slot through ModemManager, waits for the modem to come back, applies that slot's APN and
  TTL settings, and brings the interface back up. Expect 20–90 seconds without cellular data. The log is
  shown on the page and saved in `/tmp/modemctl-sim-switch.log`.
- **After the switch:** if the modem came back usable but ModemManager without its band list (the reprobe can
  race the modem restarting), the switch restarts ModemManager so band locking keeps working. With
  quectel-5g-tools installed and a lock saved, `5g-cell-lock` re-applies the band and cell locks about
  `lock_boot_wait` (150 s) later: a switch drops the cell lock. The locks belong to the modem, not to a SIM:
  see Band Locking.
- **Operator names:** many SIMs don't carry a provider name, and ModemManager only fully reads the active
  slot. The page shows the network operator for the active SIM, and remembers it per ICCID so the inactive
  slot shows the operator it had when it was last active.
- **Per-slot settings:**
  - **APN:** set on the cellular interface when switching to that slot. Leave empty to keep the current APN.
  - **TTL / hop limit:** rewrites the IPv4 TTL and IPv6 hop limit of packets leaving through the cellular
    interface. 65 makes forwarded traffic look like it came from the phone itself. The rule is written to
    `/usr/share/nftables.d/chain-pre/mangle_postrouting/10-modemctl-ttl.nft` and applies only to the device
    set under **Advanced** (default `wwan*`). It follows whichever slot is active, including after a reboot.
  - The page lists the TTL rules active in the firewall and warns about any other TTL rules on the router.

### Band Locking

- **Network mode:** choose the allowed and preferred mode, then tick the bands to allow.
  **Enable all bands** removes the lock.
- **Bands in use now:** shows the primary and secondary carriers. Their checkboxes are outlined, so you can
  see what a lock would remove.
- **Re-registering:** applying a lock makes the modem re-register, and the connection may drop for a few seconds.
- **With quectel-5g-tools 1.11.0 or later** (older ones are ignored here): bands go through its `5g-lock --lte-bands= --nr-bands=`, so
  the lock is kept in `/etc/config/quectel` and restored at every boot together with its cell lock. 3G bands
  are left as they are. A selection that leaves out the band of a locked cell is refused, and so is a network
  mode without 4G while an LTE cell lock is set. Without the tools, bands are set with mmcli directly.
- **Two SIMs:** the band and cell locks belong to the modem, not to a SIM. Band lists stay in the modem across
  a SIM switch, with or without quectel-5g-tools, so a SIM on another operator needs its bands in the list.
  From quectel-5g-tools 1.12.0 a cell lock is applied only on the operator it was verified on
  (`quectel.modem.cell_lock_operator`, shown on the page); older versions apply it to any SIM, and roll it
  back when it leaves that SIM without service. The page warns when a cell lock was rolled back.
- **Non-standalone 5G:** the NR carrier rides on the operator's LTE anchor: unticking that LTE band stops 5G
  even with the NR band ticked.

### Cell Info

- **Carriers in use:** band, channel, frequency, bandwidth and signal for each carrier.
- **Tower:** eNB ID and sector for LTE, gNB ID and local cell ID for 5G NR, plus cell ID, TAC and PCI.
  **Open CellMapper** opens the map for your carrier and network type. **Copy ID** copies the tower ID; paste it
  into CellMapper's *Search → Tower Search*.
- **gNB ID:** worked out assuming a 24-bit gNB ID. If CellMapper shows different IDs for your carrier, change
  `gnb_bits` (22–32) in `/etc/config/modemctl`.
- **Full scan:** runs Quectel's `AT+QSCAN` over every LTE and 5G NR band (1–3 minutes) and lists each cell
  found, with a "bands seen" summary. While it runs, the `5g-led-bars` and `5g-watchdog` services (if present)
  are paused so they don't use the AT port at the same time, and the data connection may drop.

## Configuration

`/etc/config/modemctl`:

```
config main 'main'
	option gnb_bits '24'          # bits of the 5G cell ID that form the gNB ID
	option ttl_device 'wwan*'     # device the TTL / hop-limit rule applies to

config slot 'slot1'
	option apn ''                 # empty: leave the APN unchanged
	option ttl_enabled '0'
	option ttl '65'
	option hl '65'

config slot 'slot2'
	option apn ''
	option ttl_enabled '0'
	option ttl '65'
	option hl '65'
```

State kept by the app:

| File | Contents |
| --- | --- |
| `/etc/modemctl/operators.json` | Last operator seen per SIM (by ICCID) |
| `/etc/modemctl/active_slot` | Last active slot, used to apply TTL settings at boot before ModemManager is up |

## ubus API

The backend is the ubus object `modemctl` (an rpcd ucode plugin). Example calls:

```sh
ubus call modemctl status
ubus call modemctl sms_list
ubus call modemctl sms_send '{"number":"+15551234567","text":"hi"}'
ubus call modemctl sms_delete '{"path":"/org/freedesktop/ModemManager1/SMS/0"}'
ubus call modemctl sim_switch '{"slot":1}'
ubus call modemctl bands_set '{"allowed":"4g|5g","preferred":"5g","bands":"eutran-2|eutran-66|ngran-41"}'
ubus call modemctl bands_set '{"bands":"any"}'
ubus call modemctl cell_info
ubus call modemctl scan_start
ubus call modemctl scan_result
ubus call modemctl ttl_status
```

Access is controlled by the `luci-app-modemctl` ACL: reading needs the read grant; sending, deleting, switching,
locking and scanning need the write grant.

## Repository layout

| Path | Purpose |
| --- | --- |
| `root/usr/share/rpcd/ucode/modemctl.uc` | Backend (ubus object `modemctl`) |
| `root/usr/libexec/modemctl/sim-switch.sh` | Background SIM switch |
| `root/usr/libexec/modemctl/scan.sh`, `qscan.lua` | Background full network scan |
| `root/etc/init.d/modemctl` | Writes the TTL / hop-limit firewall rule for the active slot |
| `root/etc/config/modemctl` | Default configuration |
| `root/etc/uci-defaults/90-luci-app-modemctl` | Migrates older configs to the current layout |
| `root/usr/share/rpcd/acl.d/luci-app-modemctl.json` | ACL |
| `root/usr/share/luci/menu.d/luci-app-modemctl.json` | Menu entries |
| `root/usr/share/ucitrack/luci-app-modemctl.json` | Reloads the service when LuCI applies config changes |
| `htdocs/luci-static/resources/view/modemctl/*.js` | The four LuCI pages |
| `install.ps1` | Install from Windows over SSH without building |
| `Makefile` | OpenWrt package definition |
| `.github/workflows/build.yml` | Builds the package and publishes releases |

## Known limitations

- ModemManager can't put both `'` and `"` in one SMS (its argument parser has no escaping); in that case `"` is
  sent as `”`.
- Over MBIM, ModemManager's own signal and cell readings are often missing or nonsense (for example an "LTE"
  reading while on 5G SA). The pages use the Quectel AT tools' readings when they're installed.
- The full scan's extra columns are shown raw, since the `AT+QSCAN` output format varies between firmware versions.
- Band labels for some 5G channels are ambiguous because band ranges overlap (for example n41, n38 and n7). The most
  likely US band is shown, marked with `*`; hover for the alternatives.

## Credits

The firmware this runs on, and the Quectel AT tools it uses, are by [vjt](https://github.com/vjt):
[openwrt-glinet-x3000](https://github.com/vjt/openwrt-glinet-x3000) and
[quectel-5g-tools](https://github.com/vjt/quectel-5g-tools).

## License

Apache-2.0
