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

  // Android emulation & GPU drivers
  ['winlator', 'Android'],
  ['switch emulator android', 'Android'],
  ['ps2 emulator android', 'Android'],
  ['3ds emulator', 'Android'],
  ['vita3k', 'Emulators'],
  ['shadps4', 'Emulators'],
  ['obtainium', 'Android'],
  ['turnip adreno', 'Drivers'],

  // Ports, recomps & decomps
  ['portmaster', 'Ports'],
  ['recomp n64 OR decomp handheld', 'Ports'],

  // Handheld PCs
  ['decky plugin', 'Handheld PC'],
  ['handheld companion', 'Handheld PC'],
  ['steamos handheld', 'Handheld PC'],
];

// Starter pluggable multi-source feeds covering all 6 discovery channels.
// Each entry: { type, name, enabled, config }
export const SEED_SOURCES = [
  // Channel 1: Structured Catalogs (PortMaster official ports.json)
  {
    type: 'github_catalog',
    name: 'PortMaster Official Catalog (ports.json)',
    enabled: true,
    config: {
      kind: 'portmaster',
      url: 'https://raw.githubusercontent.com/PortsMaster/PortMaster-Info/main/ports.json',
      max_items: 40,
    },
  },
  // Channel 2: Reddit communities
  {
    type: 'reddit',
    name: 'r/SBCGaming (Hot + Rising)',
    enabled: true,
    config: { subreddit: 'SBCGaming', sort: 'hot', limit: 25, min_score: 25 },
  },
  {
    type: 'reddit',
    name: 'r/EmulationOnAndroid',
    enabled: true,
    config: { subreddit: 'EmulationOnAndroid', sort: 'hot', limit: 25, min_score: 20 },
  },
  {
    type: 'reddit',
    name: 'r/Handhelds',
    enabled: true,
    config: { subreddit: 'Handhelds', sort: 'hot', limit: 20, min_score: 15 },
  },
  {
    type: 'reddit',
    name: 'r/portmaster',
    enabled: true,
    config: { subreddit: 'portmaster', sort: 'new', limit: 20, min_score: 5 },
  },
  {
    type: 'reddit',
    name: 'r/RetroHandhelds',
    enabled: true,
    config: { subreddit: 'RetroHandhelds', sort: 'hot', limit: 20, min_score: 10 },
  },
  // Channel 3: Community Hubs & RSS (GBAtemp, Emulator Blogs, Itch.io)
  {
    type: 'rss',
    name: 'GBAtemp News & Homebrew',
    enabled: true,
    config: {
      url: 'https://news.google.com/rss/search?q=site:gbatemp.net+when:3d&hl=en-US&gl=US&ceid=US:en',
      category: 'community',
      max_items: 20,
    },
  },
  {
    type: 'rss',
    name: 'Dolphin Emulator Blog',
    enabled: true,
    config: { url: 'https://dolphin-emu.org/blog/feeds/', category: 'emulator_blog', max_items: 10 },
  },
  {
    type: 'rss',
    name: 'Libretro / RetroArch Blog',
    enabled: true,
    config: { url: 'https://www.libretro.com/index.php/feed/', category: 'emulator_blog', max_items: 10 },
  },
  {
    type: 'rss',
    name: 'Itch.io New Homebrew & Retro Releases',
    enabled: true,
    config: { url: 'https://itch.io/games/newest/tag-homebrew.xml', category: 'itch', max_items: 20 },
  },
  // Channel 4a: Bluesky public search
  {
    type: 'bluesky',
    name: 'Bluesky: Retro Handhelds & PortMaster',
    enabled: true,
    config: { query: 'retro handheld OR sbcgaming OR portmaster', limit: 25, min_likes: 3 },
  },
  {
    type: 'bluesky',
    name: 'Bluesky: Emulation & Turnip Drivers',
    enabled: true,
    config: { query: 'emulator android OR winlator OR mesa turnip OR muos OR rocknix', limit: 25, min_likes: 3 },
  },
  // Channel 4b: Mastodon public tag timelines
  {
    type: 'mastodon',
    name: 'Mastodon: #emulation (fosstodon.org)',
    enabled: true,
    config: { instance: 'https://fosstodon.org', tag: 'emulation', limit: 20 },
  },
  {
    type: 'mastodon',
    name: 'Mastodon: #retrohandheld (mastodon.gamedev.place)',
    enabled: true,
    config: { instance: 'https://mastodon.gamedev.place', tag: 'retrohandheld', limit: 20 },
  },
  // Channel 5: X / Twitter (requires X Bearer Token or RSS Bridge URL in Settings)
  {
    type: 'x',
    name: 'X / Twitter: Retro Handheld & Emulator Watch',
    enabled: false,
    config: {
      query: '(retro handheld OR anbernic OR retroid OR ayn OR muos OR rocknix OR winlator OR portmaster) -is:retweet',
      handles: [],
      limit: 20,
    },
  },
];
