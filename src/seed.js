// Starter keyword set for retro handhelds and emulation. Each entry is a GitHub
// repository-search fragment ([query, label]); edit them freely in the dashboard.
// Plain words match repo name, description and topics. Supported qualifiers include
// topic:x, in:readme, language:x, user:x and OR between terms.
export const SEED_KEYWORDS = [
  // Custom firmware and handheld operating systems
  ['muos', 'Firmware'],
  ['knulli', 'Firmware'],
  ['rocknix', 'Firmware'],
  ['arkos handheld', 'Firmware'],
  ['minui OR nextui', 'Firmware'],
  ['spruceos', 'Firmware'],
  ['crossmix trimui', 'Firmware'],
  ['amberelec', 'Firmware'],
  ['batocera', 'Firmware'],
  ['onionui OR "onion os"', 'Firmware'],
  ['gammaos', 'Firmware'],

  // Devices and vendors
  ['anbernic', 'Devices'],
  ['retroid pocket', 'Devices'],
  ['ayn odin OR ayn thor', 'Devices'],
  ['miyoo', 'Devices'],
  ['trimui', 'Devices'],
  ['powkiddy', 'Devices'],
  ['rg35xx OR rg40xx OR rg34xx', 'Devices'],
  ['topic:retro-handheld', 'Devices'],

  // Frontends and launchers
  ['emulationstation', 'Frontends'],
  ['pegasus-frontend OR "pegasus frontend"', 'Frontends'],
  ['daijisho', 'Frontends'],
  ['topic:libretro-core', 'Frontends'],

  // Android emulation
  ['winlator', 'Android'],
  ['switch emulator android', 'Android'],
  ['ps2 emulator android', 'Android'],
  ['3ds emulator', 'Android'],
  ['vita3k', 'Emulators'],
  ['shadps4', 'Emulators'],
  ['obtainium', 'Android'],

  // Handheld PCs
  ['decky plugin', 'Handheld PC'],
  ['handheld companion', 'Handheld PC'],
  ['steamos handheld', 'Handheld PC'],
];
