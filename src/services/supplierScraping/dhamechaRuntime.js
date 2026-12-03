import fs from 'node:fs/promises';
import path from 'node:path';
import { constants } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
import { supplierDirectory } from './accountConfig.js';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const result = (available, code, prerequisite) => ({ available, code, prerequisite });
const sessionProbe = `import asyncio,json,logging,subprocess,sys
from golem.frida_bridge import FridaBridge
logging.disable(logging.CRITICAL)
async def main():
    serial=sys.argv[1]
    pid=int(subprocess.check_output(['adb','-s',serial,'shell','pidof','com.dhamecha.security'],text=True).strip())
    bridge=FridaBridge(serial,on_message=lambda *_:None)
    try:
        await bridge.ensure_server()
        await bridge.connect()
        await bridge.attach(pid,package_hint='com.dhamecha.security')
        handle=await bridge.load_script('supplier_readiness',"""Java.perform(function(){
            const S=Java.use('com.dhamecha.security.util.SaveData');
            const M=Java.use('com.dhamecha.security.ui.activity.MainActivity');
            rpc.exports.state=()=>new Promise(resolve=>Java.scheduleOnMainThread(()=>{
                const s=S.INSTANCE.value;
                const nonempty=v=>v!==null&&String(v).trim().length>0;
                const companion=M.Companion.value;
                const activity=companion===null?null:companion.getMInstance();
                resolve({authenticated:nonempty(s.getToken())&&nonempty(s.getCustomerId()),
                    collectorReady:activity!==null&&!activity.isFinishing(),
                    validDepot:String(s.getNearDepotId())==='4'&&String(s.getDepotId())==='4',
                    validCoordinates:Math.abs(s.getLatitude()-51.3890686)<0.000001&&Math.abs(s.getLongitude()+0.1355565)<0.000001});
            }));
        });""")
        print(json.dumps(handle.script.exports_sync.state()))
    finally:
        await bridge.detach()
try:
    asyncio.run(main())
except Exception:
    print(json.dumps({'probeFailed':True}))
    sys.exit(2)
`;

// Only trusted worker configuration controls executables, serials and AVDs.
// No client-supplied command or path is accepted by the preparation endpoint.
export function createDhamechaRuntime({
  environment = process.env,
  root = supplierDirectory('DHAMECHA', environment),
  run = execute,
  launch = spawn,
  files = fs,
  wait = delay,
  now = Date.now,
  timeoutMs = 45000,
} = {}) {
  let cached, preparing, dependenciesReady = false;
  const serial = () => environment.DHAMECHA_DEVICE_SERIAL || 'emulator-5554';
  const adb = path.join(root, '.android-sdk/platform-tools/adb');
  const packageName = 'com.dhamecha.security';
  const remember = value => { cached = { until: now() + 5000, value }; return value; };
  const command = (file, args, options = {}) => run(file, args, {
    timeout: 7000, maxBuffer: 16384, windowsHide: true, ...options,
  });
  const android = (...args) => command(adb, ['-s', serial(), ...args]);

  async function dependencies() {
    if (dependenciesReady) return null;
    if (!/^[A-Za-z0-9_.:-]+$/.test(serial())) {
      return result(false, 'INVALID_DEVICE_CONFIG', 'The worker Android device serial is invalid.');
    }
    for (const [file, mode, code, message] of [
      [adb, constants.X_OK, 'ADB_MISSING', 'Dhamecha cannot find or execute Android adb on this worker. Install the Android platform tools in the configured Dhamecha scraper directory and check execute permissions.'],
      [path.join(root, 'scripts/golem-env'), constants.X_OK, 'PYTHON_LAUNCHER_MISSING', 'Dhamecha cannot find or execute scripts/golem-env on this worker. Deploy the Dhamecha scraper and its Python environment, or correct DHAMECHA_SCRAPER_DIR.'],
      [path.join(root, 'barcode_lookup.py'), constants.R_OK, 'COLLECTOR_MISSING', 'The Dhamecha barcode collector is missing or unreadable on this worker. Deploy barcode_lookup.py in the configured scraper directory.'],
    ]) {
      try { await files.access(file, mode); }
      catch { return result(false, code, message); }
    }
    try {
      await command(path.join(root, 'scripts/golem-env'), ['-c', 'import frida; from golem.frida_bridge import FridaBridge'], { timeout: 15000 });
      dependenciesReady = true;
      return null;
    } catch {
      return result(false, 'DEPENDENCIES_MISSING', 'Dhamecha’s Python environment cannot import frida or golem.frida_bridge. Repair the scraper Python environment on this worker, then retry. This is not an account-password error.');
    }
  }

  async function inspect() {
    const missing = await dependencies();
    if (missing) return missing;
    try {
      const state = await android('get-state');
      if (state.stdout.trim() !== 'device') throw new Error('Device unavailable');
    } catch {
      return result(false, 'DEVICE_OFFLINE', 'The Dhamecha Android device is stopped. Start will prepare the existing emulator.');
    }
    try {
      const boot = await android('shell', 'getprop', 'sys.boot_completed');
      if (boot.stdout.trim() !== '1') return result(false, 'DEVICE_BOOTING', 'The Dhamecha Android device is starting. Retry shortly.');
      const process = await android('shell', 'pidof', packageName);
      if (!/^\s*\d+(?:\s+\d+)*\s*$/.test(process.stdout)) throw new Error('App stopped');
      return result(true, 'RUNTIME_READY', 'The Dhamecha app is running. Its login and Croydon depot are verified before collecting prices.');
    } catch {
      return result(false, 'APP_STOPPED', 'The Dhamecha app is stopped. Start will open the existing installed app.');
    }
  }

  async function check({ fresh = false } = {}) {
    if (!fresh && cached && cached.until > now()) return cached.value;
    return remember(await inspect());
  }

  async function startExistingEmulator() {
    const match = /^emulator-(\d+)$/.exec(serial());
    const port = match ? Number(match[1]) : null;
    if (!port || port < 5554 || port > 5682 || port % 2 !== 0) {
      return result(false, 'DEVICE_CONNECTION_REQUIRED', 'Connect the configured Android device before starting Dhamecha scraping.');
    }
    const avd = environment.DHAMECHA_AVD || 'golem_dhamecha-analysis';
    if (!/^[A-Za-z0-9_.-]+$/.test(avd)) return result(false, 'INVALID_AVD_CONFIG', 'The configured Dhamecha emulator name is invalid.');
    const avdHome = environment.ANDROID_AVD_HOME || path.join(environment.HOME || '/home/n1sh', '.android/avd');
    const emulator = path.join(root, '.android-sdk/emulator/emulator');
    try {
      await files.access(path.join(avdHome, `${avd}.avd/config.ini`), constants.R_OK);
      await files.access(emulator, constants.X_OK);
    } catch {
      return result(false, 'EXISTING_AVD_MISSING', 'The saved Dhamecha Android emulator is missing on this worker. Configure the existing device; no replacement was created.');
    }
    const logDir = path.join(root, '.golem-work/logs');
    await files.mkdir(logDir, { recursive: true, mode: 0o700 });
    const log = await files.open(path.join(logDir, 'supplier-runtime.log'), 'a', 0o600);
    const headless = environment.DHAMECHA_EMULATOR_HEADLESS === 'true'
      || !(environment.DISPLAY || environment.WAYLAND_DISPLAY);
    try {
      await new Promise((resolve, reject) => {
        const child = launch(emulator, [
          '-avd', avd, '-port', String(port), '-gpu', 'swiftshader_indirect',
          '-memory', '2048', '-cores', '2', '-no-boot-anim',
          // A previous golem_ready snapshot predates authentication. Preserve
          // current userdata instead of silently rewinding it or wiping it.
          '-no-snapshot-load', '-no-snapshot-save', ...(headless ? ['-no-window'] : []), '-no-audio', '-writable-system',
        ], {
          detached: true, stdio: ['ignore', log.fd, log.fd],
          env: { ...environment, ANDROID_HOME: path.join(root, '.android-sdk'), ANDROID_AVD_HOME: avdHome },
        });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
    } finally {
      await log.close();
    }
    return null;
  }

  async function prepare() {
    const initial = await inspect();
    if (!initial.available && !['DEVICE_OFFLINE', 'DEVICE_BOOTING', 'APP_STOPPED'].includes(initial.code)) return remember(initial);
    if (initial.code === 'DEVICE_OFFLINE') {
      // An offline transport may already belong to a boot in progress. Starting
      // another process against that AVD would race its userdata lock.
      let transportExists = false;
      try {
        const devices = await command(adb, ['devices']);
        transportExists = devices.stdout.split(/\r?\n/).some(line => line.split(/\s+/)[0] === serial());
      } catch { /* The bounded boot check below reports failure. */ }
      if (!transportExists) {
        try {
          const failed = await startExistingEmulator();
          if (failed) return remember(failed);
        } catch {
          return remember(result(false, 'DEVICE_START_FAILED', 'The saved Dhamecha emulator could not start. Check the worker runtime log and virtualization support.'));
        }
      }
    }
    const deadline = now() + timeoutMs;
    let ready = false;
    while (now() < deadline) {
      try {
        const boot = await android('shell', 'getprop', 'sys.boot_completed');
        if (boot.stdout.trim() === '1') { ready = true; break; }
      } catch { /* Device transitions through offline while booting. */ }
      await wait(1000);
    }
    if (!ready) return remember(result(false, 'DEVICE_BOOT_TIMEOUT', 'The existing Dhamecha emulator is still starting or needs attention. Retry Start shortly; the saved app data is retained.'));
    try {
        // Use the real launcher even when a process exists: a background or
        // sign-in activity alone does not provide the product view model.
        // Never install, clear data, restore a snapshot or submit credentials.
        const activity = await android('shell', 'cmd', 'package', 'resolve-activity', '--brief', packageName);
        const component = activity.stdout.split(/\r?\n/).find(line => /^com\.dhamecha\.security\/[A-Za-z0-9_.$]+$/.test(line.trim()))?.trim();
        if (!component) return remember(result(false, 'APP_NOT_INSTALLED', 'The existing Dhamecha app is not installed on the configured device.'));
        await android('shell', 'am', 'start', '-W', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-n', component);
        await wait(1000);
    } catch {
      return remember(result(false, 'APP_START_FAILED', 'The Dhamecha app could not open. Inspect its Android screen and retry Start.'));
    }
    const running = await inspect();
    if (!running.available) return remember(running);
    // Run only during explicit preparation, before a scrape owns the device.
    // Polling readiness must not repeatedly attach to an active collector.
    try {
      const probe = await command(path.join(root, 'scripts/golem-env'), ['-c', sessionProbe, serial()], { timeout: 20000 });
      const state = JSON.parse(probe.stdout.trim());
      if (state.authenticated !== true) {
        return remember(result(false, 'AUTH_REQUIRED', 'Log in to the Dhamecha Android app, select Croydon (depot 4), then retry Start.'));
      }
      if (state.validDepot !== true || state.validCoordinates !== true) {
        return remember(result(false, 'DEPOT_REQUIRED', 'Select Croydon (depot 4) in the Dhamecha app and restore its verified Croydon location before retrying Start.'));
      }
      if (state.collectorReady !== true) {
        return remember(result(false, 'APP_NOT_READY', 'The Dhamecha home screen is not ready yet. Let the app finish opening, then retry Start.'));
      }
      return remember(result(true, 'SESSION_READY', 'The authenticated Dhamecha app and Croydon depot are ready.'));
    } catch {
      return remember(result(false, 'SESSION_CHECK_FAILED', 'The Dhamecha app opened, but its session could not be verified. Inspect the Android app and retry Start.'));
    }
  }

  return {
    check,
    prepare: () => {
      if (!preparing) preparing = prepare().finally(() => { preparing = null; });
      return preparing;
    },
  };
}

const runtime = createDhamechaRuntime();
export const checkDhamechaRuntime = options => runtime.check(options);
export const prepareDhamechaRuntime = () => runtime.prepare();
