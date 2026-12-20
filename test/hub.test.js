// Unit tests for Repo Radar v2.0 Discovery, Clustering, Dual-Axis Scoring, and handhelds.wtf mapping.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate SQLite to a temp directory before importing db-dependent modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-radar-test-'));
process.env.DATA_DIR = tmpDir;

const { normalizeUrl, extractGithubRepo, extractLinks, parseFeedXml } = await import('../src/adapters/utils.js');
const { discordMessageToSignal } = await import('../src/adapters/index.js');
const { scoreClusterHeuristic } = await import('../src/scorer.js');
const { ingestSignals, getCluster, listClusters, setClusterStatus, clusterStats } = await import('../src/clustering.js');
const { buildCatalogInsertRow, buildSupabaseAuthHeaders } = await import('../src/wtfSync.js');
const { pollBluesky, clearBlueskySessionCache } = await import('../src/adapters/bluesky.js');
const { pollReddit } = await import('../src/adapters/reddit.js');
const {
  db,
  setSetting,
  migrateBrokenDefaultSources,
  GBATEMP_LEGACY_URL,
  GBATEMP_GOOGLE_NEWS_RSS,
} = await import('../src/db.js');

test.after(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('adapter utils normalize URLs, strip tracking params, and parse GitHub repos', () => {
  assert.equal(
    normalizeUrl('http://www.GitHub.com/Azahar-Emu/Azahar/releases/tag/v2120?utm_source=reddit&ref=home'),
    'https://github.com/azahar-emu/azahar',
  );
  assert.equal(
    extractGithubRepo('Check out https://github.com/MustardOS/internal.git!'),
    'mustardos/internal',
  );
  assert.equal(extractGithubRepo('https://github.com/topics/retro-handheld'), null);

  const links = extractLinks('New release at https://github.com/K11MCH1/AdrenoToolsDrivers?utm_medium=social and https://handhelds.wtf/drivers/');
  assert.deepEqual(links, [
    'https://github.com/k11mch1/adrenotoolsdrivers',
    'https://handhelds.wtf/drivers',
  ]);
});

test('parseFeedXml parses RSS 2.0 and Atom entries without external XML dependencies', () => {
  const rss = `<?xml version="1.0"?><rss><channel>
    <item>
      <title><![CDATA[muOS Pixie Release &amp; Notes]]></title>
      <link>https://muos.dev/release/pixie</link>
      <guid>muos-pixie</guid>
      <description><![CDATA[<p>Check <a href="https://github.com/MustardOS/internal">GitHub</a> for details.</p>]]></description>
      <pubDate>Fri, 19 Dec 2026 10:00:00 GMT</pubDate>
    </item>
  </channel></rss>`;
  const rssItems = parseFeedXml(rss);
  assert.equal(rssItems.length, 1);
  assert.equal(rssItems[0].title, 'muOS Pixie Release & Notes');
  assert.equal(rssItems[0].link, 'https://muos.dev/release/pixie');
  assert.match(rssItems[0].body, /Check GitHub for details/);

  const atom = `<?xml version="1.0"?><feed>
    <entry>
      <id>yt:video:12345</id>
      <title>Retroid Pocket 6 First Look</title>
      <link rel="alternate" href="https://www.youtube.com/watch?v=12345"/>
      <author><name>Retro Handhelds</name></author>
      <published>2026-12-19T12:00:00Z</published>
      <media:description>Full specs and emulator test.</media:description>
    </entry>
  </feed>`;
  const atomItems = parseFeedXml(atom);
  assert.equal(atomItems.length, 1);
  assert.equal(atomItems[0].author, 'Retro Handhelds');
  assert.equal(atomItems[0].link, 'https://www.youtube.com/watch?v=12345');
});

test('discordMessageToSignal extracts GitHub repos and announcement metadata', () => {
  const sig = discordMessageToSignal({
    id: '999',
    guildId: '111',
    channelId: '222',
    channel: { name: 'cfw-announcements' },
    author: { username: 'rocknix-bot' },
    content: 'ROCKNIX 20261219 is live! Grab it at https://github.com/ROCKNIX/distribution/releases',
    createdTimestamp: Date.parse('2026-12-19T14:00:00Z'),
    embeds: [],
  });
  assert.equal(sig.source_type, 'discord_channel');
  assert.equal(sig.github_repo, 'rocknix/distribution');
  assert.equal(sig.canonical_url, 'https://github.com/rocknix/distribution');
});

test('cross-source signals pointing to the same GitHub repo merge into one enriched cluster with boosted scores', async () => {
  const res = await ingestSignals([
    {
      external_id: 'gh:5001:repo',
      source_type: 'github',
      canonical_url: 'https://github.com/example/eden-emu',
      github_repo: 'example/eden-emu',
      title: 'example/eden-emu',
      body: 'Open source Switch emulator for Android with Mesa Turnip support',
      url: 'https://github.com/example/eden-emu',
      metrics: { stars: 420, latest_release_tag: 'v0.2.0' },
      published_at: '2026-12-19T10:00:00Z',
    },
    {
      external_id: 'reddit:abc123',
      source_type: 'reddit',
      canonical_url: 'https://github.com/example/eden-emu',
      github_repo: 'example/eden-emu',
      title: 'Eden Emulator v0.2.0 official launch brings massive Switch breakthrough on Odin 2',
      body: 'Tested with Turnip drivers on Android, huge FPS gains!',
      url: 'https://reddit.com/r/EmulationOnAndroid/comments/abc123',
      metrics: { subreddit: 'EmulationOnAndroid', score: 310, comments: 88 },
      published_at: '2026-12-19T11:00:00Z',
    },
    {
      external_id: 'bsky:at://did/post/1',
      source_type: 'bluesky',
      canonical_url: 'https://github.com/example/eden-emu',
      github_repo: 'example/eden-emu',
      title: 'Eden v0.2.0 just dropped on GitHub!',
      body: 'Link: https://github.com/example/eden-emu',
      url: 'https://bsky.app/profile/dev/post/1',
      metrics: { likes: 45 },
      published_at: '2026-12-19T11:30:00Z',
    },
  ]);

  assert.equal(res.signals_inserted, 3);
  assert.equal(res.touched_cluster_ids.length, 1);

  const cluster = getCluster(res.touched_cluster_ids[0]);
  assert.equal(cluster.signal_count, 3);
  assert.equal(cluster.target_table, 'emulators');
  assert.equal(cluster.priority, 'high');
  assert.equal(cluster.route, 'both');
  assert.ok(cluster.catalog_score >= 85, `Expected catalog_score >= 85, got ${cluster.catalog_score}`);
  assert.ok(cluster.story_score >= 85, `Expected story_score >= 85, got ${cluster.story_score}`);
  assert.equal(cluster.signals.length, 3);

  // Verify schema-accurate handhelds.wtf Insert row generation
  const insertRow = buildCatalogInsertRow(cluster);
  assert.equal(insertRow.slug, 'eden-emu');
  assert.equal(insertRow.github_url, 'https://github.com/example/eden-emu');
  assert.equal(insertRow.version, 'v0.2.0');
  assert.equal(insertRow.is_active, true);
  assert.ok(insertRow.supported_platforms.includes('Android'));
});

test('non-GitHub leak buzz across Reddit and RSS clusters via 72h rolling title similarity', async () => {
  const res = await ingestSignals([
    {
      external_id: 'reddit:leak1',
      source_type: 'reddit',
      canonical_url: 'https://reddit.com/r/SBCGaming/comments/leak1',
      github_repo: null,
      title: 'Anbernic RG557 OLED handheld leaked specs and pricing details',
      body: 'Dimensity chip leaked specs and launch price.',
      url: 'https://reddit.com/r/SBCGaming/comments/leak1',
      metrics: { score: 260 },
      published_at: '2026-12-19T09:00:00Z',
    },
    {
      external_id: 'rss:1:leak1',
      source_type: 'rss',
      canonical_url: 'https://gbatemp.net/threads/anbernic-rg557-leaked',
      github_repo: null,
      title: 'Anbernic RG557 OLED handheld leaked specs and pricing revealed',
      body: 'New leak confirms pricing and specs for the upcoming Anbernic RG557.',
      url: 'https://gbatemp.net/threads/anbernic-rg557-leaked',
      metrics: { feed: 'GBAtemp' },
      published_at: '2026-12-19T09:30:00Z',
    },
  ]);

  assert.equal(res.signals_inserted, 2);
  assert.equal(res.touched_cluster_ids.length, 1);
  const c = getCluster(res.touched_cluster_ids[0]);
  assert.equal(c.target_table, 'devices');
  assert.ok(c.story_score >= 70, `Expected high story_score, got ${c.story_score}`);
  assert.equal(c.source_types.length, 2);

  // Verify idempotent re-ingestion does not duplicate signals
  const dup = await ingestSignals([
    {
      external_id: 'reddit:leak1',
      source_type: 'reddit',
      canonical_url: 'https://reddit.com/r/SBCGaming/comments/leak1',
      title: 'Anbernic RG557 OLED handheld leaked specs and pricing details',
    },
  ]);
  assert.equal(dup.signals_inserted, 0);
});

test('heuristic scorer classifies GPU drivers, ports/recomps, and rejects noisy questions', () => {
  const driverScore = scoreClusterHeuristic(
    { title: 'Mesa Turnip Adreno Driver v25.0.0', github_repo: 'k11mch1/adrenotoolsdrivers', canonical_url: 'https://github.com/k11mch1/adrenotoolsdrivers' },
    [{ source_type: 'github', title: 'Mesa Turnip Adreno Driver', body: 'Custom Vulkan GPU driver for Adreno 7xx', metrics: { stars: 900 } }],
  );
  assert.equal(driverScore.target_table, 'gpu_drivers');
  assert.ok(driverScore.catalog_score >= 75);

  const recompScore = scoreClusterHeuristic(
    { title: 'StarFox64Recomp', github_repo: 'harbourmasters/starfox64recomp', canonical_url: 'https://github.com/harbourmasters/starfox64recomp' },
    [{ source_type: 'github', title: 'StarFox64Recomp', body: 'Static N64 recompilation port for Linux and Windows', metrics: { stars: 350 } }],
  );
  assert.equal(recompScore.target_table, 'ports_mods');
  assert.equal(recompScore.enriched_payload.port_type, 'recomp');

  const noisyQuestion = scoreClusterHeuristic(
    { title: 'Help me! What should I buy for shipping time under $50?', canonical_url: 'https://reddit.com/r/SBCGaming/comments/q1' },
    [{ source_type: 'reddit', title: 'Help me! What should I buy?', body: 'Beginner question, recommend me a device', metrics: { score: 4 } }],
  );
  assert.equal(noisyQuestion.target_table, 'story_only');
  assert.ok(noisyQuestion.catalog_score < 30);
  assert.ok(noisyQuestion.story_score < 30);
  assert.equal(noisyQuestion.route, 'none');
});

test('cluster triage status transitions and stats counts work cleanly', () => {
  const before = clusterStats();
  assert.ok(before.catalog_staged >= 1);
  assert.ok(before.story_staged >= 1);

  const { items } = listClusters({ view: 'stories', status: 'staged' });
  assert.ok(items.length >= 1);
  const claimed = setClusterStatus(items[0].id, 'claimed_story', 'test');
  assert.equal(claimed.status, 'claimed_story');

  const after = clusterStats();
  assert.equal(after.claimed_stories, before.claimed_stories + 1);
});

test('pollBluesky authenticates searchPosts via free App Password and reports clear error when unconfigured', async () => {
  clearBlueskySessionCache();
  setSetting('bsky_identifier', '');
  setSetting('bsky_app_password', '');

  await assert.rejects(
    () => pollBluesky(
      { config: { query: 'portmaster', limit: 10 } },
      { fetchImpl: async () => new Response('Forbidden', { status: 403 }) },
    ),
    /App Password in Settings/i,
  );

  setSetting('bsky_identifier', '@tester.bsky.social');
  setSetting('bsky_app_password', 'abcd-efgh-ijkl-mnop');
  const seenCalls = [];
  const fakeFetch = async (url, opts = {}) => {
    seenCalls.push({ url, auth: opts.headers?.Authorization || null });
    if (url.includes('com.atproto.server.createSession')) {
      return Response.json({ accessJwt: 'jwt-test-123' });
    }
    if (url.includes('app.bsky.feed.searchPosts')) {
      return Response.json({
        posts: [
          {
            uri: 'at://did:plc:123/app.bsky.feed.post/abc',
            likeCount: 12,
            repostCount: 3,
            author: { handle: 'dev.bsky.social' },
            record: { text: 'New PortMaster build https://github.com/PortsMaster/PortMaster-GUI', createdAt: '2026-12-20T10:00:00Z' },
          },
        ],
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const first = await pollBluesky({ config: { query: 'portmaster', limit: 10, min_likes: 3 } }, { fetchImpl: fakeFetch });
  assert.equal(first.length, 1);
  assert.equal(first[0].github_repo, 'portsmaster/portmaster-gui');
  assert.equal(seenCalls.length, 2);
  assert.equal(seenCalls[1].auth, 'Bearer jwt-test-123');

  // Second search reuses cached JWT without another createSession call
  await pollBluesky({ config: { query: 'muos', limit: 10 } }, { fetchImpl: fakeFetch });
  assert.equal(seenCalls.length, 3);
  setSetting('bsky_identifier', '');
  setSetting('bsky_app_password', '');
  clearBlueskySessionCache();
});

test('pollReddit uses Arctic Shift primary and falls back to Google News RSS on outage', async () => {
  const arcticItems = await pollReddit(
    { config: { subreddit: 'SBCGaming', limit: 10, min_score: 20 } },
    {
      skipDelay: true,
      fetchImpl: async (url) => {
        assert.ok(url.startsWith('https://arctic-shift.photon-reddit.com/api/posts/search'));
        return Response.json({
          data: [
            {
              id: 'fresh1',
              title: 'New muOS release for RG35XX',
              selftext: 'Download at https://github.com/MustardOS/internal',
              author: 'dev1',
              permalink: '/r/SBCGaming/comments/fresh1/new_muos/',
              is_self: true,
              score: 1, // brand-new post archived before score sync should still pass
              created_utc: 1766220000,
            },
            {
              id: 'low2',
              title: 'Low-voted question',
              selftext: 'what should I buy',
              author: 'user2',
              permalink: '/r/SBCGaming/comments/low2/q/',
              is_self: true,
              score: 4, // synced score below min_score=20 is filtered
              created_utc: 1766210000,
            },
            {
              id: 'sticky3',
              title: 'Weekly thread',
              stickied: true,
              score: 500,
            },
          ],
        });
      },
    },
  );
  assert.equal(arcticItems.length, 1);
  assert.equal(arcticItems[0].external_id, 'reddit:fresh1');
  assert.equal(arcticItems[0].github_repo, 'mustardos/internal');
  assert.equal(arcticItems[0].metrics.via, 'arctic_shift');

  // Fallback to Google News RSS if Arctic Shift returns 503
  const fallbackItems = await pollReddit(
    { config: { subreddit: 'portmaster', limit: 10 } },
    {
      skipDelay: true,
      fetchImpl: async (url) => {
        if (url.includes('arctic-shift.photon-reddit.com')) {
          return new Response('Service Unavailable', { status: 503 });
        }
        assert.ok(url.includes('news.google.com/rss/search'));
        return new Response(`<?xml version="1.0"?><rss><channel><item>
          <title>Balatro PortMaster guide - Reddit</title>
          <link>https://www.reddit.com/r/portmaster/comments/abc123/balatro/</link>
          <pubDate>Sun, 20 Dec 2026 12:00:00 GMT</pubDate>
        </item></channel></rss>`, { status: 200 });
      },
    },
  );
  assert.equal(fallbackItems.length, 1);
  assert.equal(fallbackItems[0].title, 'Balatro PortMaster guide');
  assert.equal(fallbackItems[0].metrics.via, 'google_news_rss');
});

test('migrateBrokenDefaultSources upgrades legacy GBAtemp RSS URL and clears last_error', () => {
  const ins = db.prepare("INSERT INTO sources(type, name, config_json, enabled, last_error) VALUES('rss', 'Legacy GBAtemp', ?, 1, 'RSS fetch failed (403)')")
    .run(JSON.stringify({ url: GBATEMP_LEGACY_URL, category: 'community', max_items: 20 }));
  const migrated = migrateBrokenDefaultSources(db);
  assert.ok(migrated >= 1);
  const row = db.prepare('SELECT config_json, last_error FROM sources WHERE id = ?').get(Number(ins.lastInsertRowid));
  assert.equal(JSON.parse(row.config_json).url, GBATEMP_GOOGLE_NEWS_RSS);
  assert.equal(row.last_error, null);
});

test('buildSupabaseAuthHeaders sends apikey-only for sb_secret_ keys, Bearer for legacy JWTs, and rejects publishable keys', () => {
  const secretHeaders = buildSupabaseAuthHeaders('sb_secret_abc123');
  assert.equal(secretHeaders.apikey, 'sb_secret_abc123');
  assert.equal('Authorization' in secretHeaders, false);

  const legacyHeaders = buildSupabaseAuthHeaders('eyJhbGciOiJIUzI1NiJ9.payload.sig');
  assert.equal(legacyHeaders.apikey, 'eyJhbGciOiJIUzI1NiJ9.payload.sig');
  assert.equal(legacyHeaders.Authorization, 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig');

  assert.throws(
    () => buildSupabaseAuthHeaders('sb_publishable_publickey'),
    /Secret key \(sb_secret_\.\.\.\) or legacy service_role JWT/i,
  );
});
