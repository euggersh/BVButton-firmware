// The reflash page: a release's four parts written over USB at their offsets, as tools/flash_release.ps1
// does with esptool, with esptool-js (Web Serial). Nothing is erased: the settings and the App Check
// token (NVS, 0x9000) stay. The OTA data is written afresh, so the button starts the app just written.
import { ESPLoader, Transport } from "./vendor/esptool-js-0.7.1/bundle.js";
import { md5hex } from "./md5.js";

const PARTS = [
  ["bootloader.bin", 0x0],
  ["partition-table.bin", 0x8000],
  ["ota_data_initial.bin", 0xf000],
  ["bv_button.bin", 0x20000],
];
const CHIP = "ESP32-S3";
const BAUD = 460800;

const $ = (id) => document.getElementById(id);
const versionSelect = $("version");
const installButton = $("install");

function status(text, kind = "") {
  $("status").textContent = text;
  $("status").className = kind || "dim";
}

function log(text) {
  $("log").textContent += text + "\n";
  $("log").scrollTop = $("log").scrollHeight;
}

function progress(fraction) {
  $("progress").style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
}

const terminal = { clean() {}, writeLine: log, write: log };

async function loadVersions() {
  const r = await fetch("versions.json", { cache: "no-cache" });
  if (!r.ok) throw new Error(`versions.json: HTTP ${r.status}`);
  const { versions } = await r.json();
  versionSelect.innerHTML = "";
  versions.forEach((v, i) => {
    const option = document.createElement("option");
    option.value = v.version;
    option.textContent = `${v.version}${i === 0 ? " (latest)" : ""}, ${v.date}`;
    versionSelect.append(option);
  });
}

async function download(version) {
  const files = [];
  for (const [name, address] of PARTS) {
    const r = await fetch(`versions/${version}/${name}`, { cache: "no-cache" });
    if (!r.ok) throw new Error(`couldn't download ${name} of ${version} (HTTP ${r.status})`);
    files.push({ name, address, data: new Uint8Array(await r.arrayBuffer()) });
  }
  return files;
}

async function install() {
  const version = versionSelect.value;
  installButton.disabled = versionSelect.disabled = true;
  $("log").textContent = "";
  progress(0);
  let transport = null;
  try {
    // Downloaded before connecting: a failed download doesn't leave the button waiting in its bootloader
    status(`Downloading ${version}...`);
    const files = await download(version);
    const total = files.reduce((n, f) => n + f.data.length, 0);

    status("Pick the button's port in the browser's list.");
    // Only the button's USB chip in the browser's list (WCH: the CH343 on the Waveshare board), and
    // Espressif's own USB for boards that use the ESP32-S3's: a power meter or another serial
    // device on the same computer isn't offered
    const port = await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x1a86 }, { usbVendorId: 0x303a }] });
    transport = new Transport(port, false);
    const loader = new ESPLoader({ transport, baudrate: BAUD, terminal });
    status("Connecting to the button...");
    await loader.main();
    const chip = loader.chip.CHIP_NAME;
    if (chip !== CHIP) throw new Error(`that's an ${chip}, not a BV Button (${CHIP})`);

    status(`Installing ${version}...`);
    const before = files.map((_, i) => files.slice(0, i).reduce((n, f) => n + f.data.length, 0));
    await loader.writeFlash({
      fileArray: files.map((f) => ({ data: f.data, address: f.address })),
      flashMode: "keep", // as built: the app's header is covered by its signature
      flashFreq: "keep",
      flashSize: "keep",
      eraseAll: false,
      compress: true,
      calculateMD5Hash: md5hex, // each part read back and compared
      reportProgress: (i, written, size) => progress((before[i] + files[i].data.length * (written / size)) / total),
    });
    progress(1);
    status("Restarting the button...");
    // Our own reset, not loader.after("hard_reset"): esptool-js 0.7.1's only releases RTS, without
    // pulling it first, so the button stayed in the flasher, dark, until reset some other way (a
    // replug doesn't: the battery keeps it powered). RTS pulls EN low; DTR stays released, so GPIO0
    // is high and the button starts the app, not the ROM loader.
    await transport.setDTR(false);
    await transport.setRTS(true);
    await new Promise((r) => setTimeout(r, 100));
    await transport.setRTS(false);
    status(`Installed ${version}. The button is restarting on it.`, "good");
  } catch (e) {
    if (e && e.name === "NotFoundError") {
      status("No port was picked. Is the button plugged in?", "bad");
    } else {
      status(`It didn't work: ${e && e.message ? e.message : e}. Unplug the button, plug it in again, and try once more.`, "bad");
      log(String(e && e.stack ? e.stack : e));
    }
  } finally {
    if (transport) {
      try { await transport.disconnect(); } catch (_) { /* (already gone) */ }
    }
    installButton.disabled = versionSelect.disabled = false;
  }
}

if (!("serial" in navigator)) {
  status("This browser can't reach USB devices. Open this page in Chrome or Edge on a computer.", "bad");
  versionSelect.innerHTML = "<option>Needs Chrome or Edge on a computer</option>";
} else {
  loadVersions()
    .then(() => {
      versionSelect.disabled = installButton.disabled = false;
      installButton.addEventListener("click", install);
    })
    .catch((e) => status(`Couldn't load the versions: ${e.message}`, "bad"));
}
