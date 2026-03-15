#!/usr/bin/env node

/**
 * MCP Ecosystem Watcher
 * Checks GitHub releases and Anthropic changelog for changes.
 * Sends email via SMTP2GO when something new is found.
 * Designed to run as a daily Fly.io cron machine.
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

// ── Config from environment ───────────────────────────────────────────────────
const CONFIG = {
  smtp: {
    host:     process.env.SMTP_HOST     || 'mail.smtp2go.com',
    port:     parseInt(process.env.SMTP_PORT || '2525'),
    user:     process.env.SMTP_USER,
    pass:     process.env.SMTP_PASS,
    from:     process.env.NOTIFY_FROM   || process.env.SMTP_USER,
    to:       process.env.NOTIFY_TO,
  },
  stateFile: process.env.STATE_FILE || '/data/state.json',
  repos: (process.env.WATCH_REPOS || [
    'modelcontextprotocol/specification',
    'modelcontextprotocol/typescript-sdk',
    'modelcontextprotocol/python-sdk',
    'modelcontextprotocol/servers',
    'anthropics/anthropic-quickstarts',
    'anthropics/claude-code',
  ].join(',')).split(',').map(r => r.trim()).filter(Boolean),
  githubToken: process.env.GITHUB_TOKEN || null,
  dryRun: process.env.DRY_RUN === '1',
};

// ── Utilities ─────────────────────────────────────────────────────────────────
function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function fetch(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const opts = {
      headers: {
        'User-Agent': 'mcp-watcher/1.0',
        'Accept': 'application/vnd.github.v3+json',
        ...headers
      }
    };
    if (CONFIG.githubToken) {
      opts.headers['Authorization'] = `Bearer ${CONFIG.githubToken}`;
    }
    https.get(url, opts, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          // Follow redirects
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            return fetch(res.headers.location, headers).then(resolve).catch(reject);
          }
          resolve({ status: res.statusCode, body: data, headers: res.headers });
        } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function loadState() {
  try {
    if (fs.existsSync(CONFIG.stateFile)) {
      return JSON.parse(fs.readFileSync(CONFIG.stateFile, 'utf8'));
    }
  } catch (e) {
    log(`Warning: could not load state file: ${e.message}`);
  }
  return { repos: {}, changelog: null };
}

function saveState(state) {
  try {
    const dir = path.dirname(CONFIG.stateFile);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(CONFIG.stateFile, JSON.stringify(state, null, 2));
  } catch (e) {
    log(`Warning: could not save state file: ${e.message}`);
  }
}

// ── GitHub release checker ────────────────────────────────────────────────────
async function checkRepo(repo) {
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  try {
    const res = await fetch(url);
    if (res.status === 404) {
      // Repo has no releases — fall back to latest commit on default branch
      const tagsUrl = `https://api.github.com/repos/${repo}/tags`;
      const tagsRes = await fetch(tagsUrl);
      if (tagsRes.status !== 200) return null;
      const tags = JSON.parse(tagsRes.body);
      if (!tags.length) return null;
      return {
        type: 'tag',
        name: tags[0].name,
        sha: tags[0].commit?.sha?.slice(0, 7) || '',
        url: `https://github.com/${repo}/releases`,
        published: null,
        body: '',
      };
    }
    if (res.status !== 200) {
      log(`GitHub API ${res.status} for ${repo}`);
      return null;
    }
    const release = JSON.parse(res.body);
    return {
      type: 'release',
      name: release.tag_name,
      title: release.name,
      url: release.html_url,
      published: release.published_at,
      body: (release.body || '').slice(0, 800),
      prerelease: release.prerelease,
    };
  } catch (e) {
    log(`Error checking ${repo}: ${e.message}`);
    return null;
  }
}

// ── Anthropic changelog scraper ───────────────────────────────────────────────
async function checkAnthropicChangelog() {
  const url = 'https://docs.anthropic.com/en/release-notes/overview';
  try {
    const res = await fetch(url, { 'Accept': 'text/html' });
    if (res.status !== 200) return null;

    // Extract the first date-stamped entry — crude but effective
    const dateMatch = res.body.match(/<h[23][^>]*>\s*((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+\d{4})/i);
    if (!dateMatch) return null;
    return dateMatch[1].trim();
  } catch (e) {
    log(`Error checking Anthropic changelog: ${e.message}`);
    return null;
  }
}

// ── Email sender ──────────────────────────────────────────────────────────────
async function sendEmail(subject, htmlBody) {
  if (CONFIG.dryRun) {
    log(`DRY RUN — would send email: ${subject}`);
    log(htmlBody);
    return true;
  }

  if (!CONFIG.smtp.user || !CONFIG.smtp.pass || !CONFIG.smtp.to) {
    log('Email not configured — skipping send');
    return false;
  }

  // Use SMTP2GO API (simpler than raw SMTP from Node)
  const payload = JSON.stringify({
    api_key: CONFIG.smtp.pass,
    to: [CONFIG.smtp.to],
    sender: CONFIG.smtp.from,
    subject,
    html_body: htmlBody,
  });

  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.smtp2go.com',
      path: '/v3/email/send',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      }
    }, res => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const result = JSON.parse(data);
          if (result.data?.succeeded) {
            log(`Email sent: ${subject}`);
            resolve(true);
          } else {
            log(`Email failed: ${JSON.stringify(result)}`);
            resolve(false);
          }
        } catch (e) {
          log(`Email response parse error: ${e.message}`);
          resolve(false);
        }
      });
    });
    req.on('error', e => {
      log(`Email request error: ${e.message}`);
      resolve(false);
    });
    req.write(payload);
    req.end();
  });
}

function buildEmailHtml(updates) {
  const rows = updates.map(u => {
    const repoLink = u.repo
      ? `<a href="https://github.com/${u.repo}" style="color:#2E75B6">${u.repo}</a>`
      : '<span style="color:#7F6000">Anthropic Changelog</span>';
    const detail = u.url
      ? `<a href="${u.url}" style="color:#C00000">${u.version}</a>`
      : u.version;
    const notes = u.body
      ? `<p style="font-size:12px;color:#595959;margin:4px 0 0 0">${u.body.replace(/\n/g, '<br>').slice(0, 400)}${u.body.length > 400 ? '…' : ''}</p>`
      : '';
    return `
      <tr style="border-bottom:1px solid #E8E4DC">
        <td style="padding:12px 8px;vertical-align:top">${repoLink}</td>
        <td style="padding:12px 8px;vertical-align:top;font-weight:bold">${detail}</td>
        <td style="padding:12px 8px;vertical-align:top;color:#595959">${u.published || u.type || ''}</td>
      </tr>
      ${notes ? `<tr><td colspan="3" style="padding:0 8px 12px 8px">${notes}</td></tr>` : ''}
    `;
  }).join('');

  return `
  <!DOCTYPE html>
  <html>
  <body style="font-family:Arial,sans-serif;max-width:700px;margin:0 auto;padding:20px">
    <div style="background:#1F3864;color:white;padding:16px 20px;border-radius:4px 4px 0 0">
      <h2 style="margin:0;font-size:18px">⚠️ MCP Ecosystem Update</h2>
      <p style="margin:4px 0 0 0;font-size:13px;color:#AABBCC">${new Date().toUTCString()}</p>
    </div>
    <div style="border:1px solid #E8E4DC;border-top:none;padding:16px;background:#F8F6F1">
      <p style="margin:0 0 16px 0">The following changes were detected since the last check:</p>
      <table style="width:100%;border-collapse:collapse;background:white">
        <thead>
          <tr style="background:#1F3864;color:white">
            <th style="padding:10px 8px;text-align:left;font-size:13px">Repository / Source</th>
            <th style="padding:10px 8px;text-align:left;font-size:13px">Version / Change</th>
            <th style="padding:10px 8px;text-align:left;font-size:13px">Published</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div style="padding:12px;background:#E8E4DC;border-radius:0 0 4px 4px;font-size:11px;color:#595959">
      MCP Watcher running on Fly.io · State stored in /data/state.json
    </div>
  </body>
  </html>
  `;
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  log('MCP Watcher starting');
  log(`Watching ${CONFIG.repos.length} repos`);

  const state = loadState();
  const updates = [];

  // Check GitHub repos
  for (const repo of CONFIG.repos) {
    log(`Checking ${repo}...`);
    const latest = await checkRepo(repo);
    if (!latest) continue;

    const lastSeen = state.repos[repo];
    if (lastSeen !== latest.name) {
      log(`  NEW: ${repo} → ${latest.name} (was: ${lastSeen || 'never seen'})`);
      updates.push({
        repo,
        version: latest.name,
        url: latest.url,
        published: latest.published ? latest.published.slice(0, 10) : '',
        body: latest.body,
        type: latest.type,
      });
      state.repos[repo] = latest.name;
    } else {
      log(`  OK: ${repo} @ ${latest.name}`);
    }

    // Small delay to be polite to GitHub API
    await new Promise(r => setTimeout(r, 500));
  }

  // Check Anthropic changelog
  log('Checking Anthropic changelog...');
  const changelogDate = await checkAnthropicChangelog();
  if (changelogDate && changelogDate !== state.changelog) {
    log(`  NEW: Anthropic changelog updated → ${changelogDate} (was: ${state.changelog || 'never seen'})`);
    updates.push({
      repo: null,
      version: `New entry: ${changelogDate}`,
      url: 'https://docs.anthropic.com/en/release-notes/overview',
      published: changelogDate,
      body: 'Check the Anthropic release notes for details.',
      type: 'changelog',
    });
    state.changelog = changelogDate;
  } else {
    log(`  OK: Anthropic changelog @ ${changelogDate || 'unknown'}`);
  }

  if (updates.length === 0) {
    log('No updates found. Done.');
    saveState(state);
    return;
  }

  log(`Found ${updates.length} update(s) — sending email`);
  const subject = `MCP Watcher: ${updates.length} update${updates.length > 1 ? 's' : ''} detected`;
  const html = buildEmailHtml(updates);
  const sent = await sendEmail(subject, html);

  if (sent || CONFIG.dryRun) {
    // Only save state if email sent successfully (so we retry next time if email fails)
    saveState(state);
  }

  log('Done.');
}

main().catch(e => {
  console.error('Fatal error:', e);
  process.exit(1);
});
