#!/usr/bin/env node

/**
 * scan-prospects.mjs — Intagleo Staff Augmentation Prospect Scanner
 *
 * Scans public job boards for remote tech roles, filters for staff-aug
 * compatibility (remote + no work-auth restrictions), and aggregates
 * results into data/prospects.md for the sales team.
 *
 * Zero LLM cost — pure HTTP + JSON.
 *
 * Usage:
 *   node scan-prospects.mjs                    # full scan
 *   node scan-prospects.mjs --dry-run          # preview without writing files
 *   node scan-prospects.mjs --source remoteok  # single source only
 *   node scan-prospects.mjs --max-age 7        # override max_age_days from config
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import yaml from 'js-yaml';
import { config as dotenvConfig } from 'dotenv';
dotenvConfig();

// ── Constants ────────────────────────────────────────────────────────

const CONFIG_PATH    = 'config/intagleo.yml';
const PROSPECTS_PATH = 'data/prospects.md';
const HISTORY_PATH   = 'data/prospect-history.tsv';
const PORTALS_PATH   = 'portals.yml';
const FETCH_TIMEOUT  = 12_000;
const CONCURRENCY    = 8;

const TABLE_HEADER = `| # | Posted | Company | Role | Remote | Auth-Free | Stack | Salary | Source | URL | Status |
|---|--------|---------|------|--------|-----------|-------|--------|--------|-----|--------|`;

// ── Config ───────────────────────────────────────────────────────────

function loadConfig() {
  if (!existsSync(CONFIG_PATH)) {
    console.error(`\nError: ${CONFIG_PATH} not found.`);
    console.error('Copy config/intagleo.yml and fill in your settings.\n');
    process.exit(1);
  }
  return yaml.load(readFileSync(CONFIG_PATH, 'utf-8'));
}

// ── Fetch helpers ────────────────────────────────────────────────────

async function fetchJson(url, headers = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'IntagleoProspector/1.0 (contact: hi@intagleo.com)', ...headers },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

// ── Date helpers ─────────────────────────────────────────────────────

function parseDate(val) {
  if (!val) return null;
  // Unix timestamp in seconds
  if (typeof val === 'number' && val < 1e12) return new Date(val * 1000);
  // Unix timestamp in milliseconds
  if (typeof val === 'number') return new Date(val);
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d;
}

function formatDateShort(date) {
  if (!date) return '—';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function isWithinDays(date, days) {
  if (!date || !days) return true;
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - days);
  return date >= cutoff;
}

// ── Text analysis ────────────────────────────────────────────────────

function detectAuthFree(text, disqualifiers) {
  if (!text || !text.trim()) return null; // null = unknown, description unavailable
  const lower = text.toLowerCase();
  for (const phrase of disqualifiers) {
    if (lower.includes(phrase.toLowerCase())) return false;
  }
  return true;
}

function detectRemote(title = '', location = '', description = '', confirmKws = []) {
  const combined = `${title} ${location} ${description}`.toLowerCase();

  const geoRestrictors = [
    'usa only', 'us only', 'united states only', 'uk only', 'canada only',
    'must be in the us', 'must be located in', 'must reside in', 'must be based in',
  ];
  if (geoRestrictors.some(r => combined.includes(r))) return 'restricted';

  const hasSignal = confirmKws.some(k => combined.includes(k.toLowerCase()));
  if (!hasSignal) return 'unknown';

  // Stronger signal: remote appears in the location field itself
  const locLower = location.toLowerCase();
  if (confirmKws.some(k => locLower.includes(k.toLowerCase()))) return 'confirmed';
  return 'likely';
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractStack(text, keywords) {
  if (!text) return [];
  const lower = text.toLowerCase();
  const found = [];
  for (const kw of keywords) {
    // Use word-boundary-aware match; fall back to simple includes for symbols like C++, C#
    const escaped = escapeRegex(kw.toLowerCase());
    const isSymbol = /[^a-z0-9 ]/.test(kw);
    const matched = isSymbol
      ? lower.includes(kw.toLowerCase())
      : new RegExp(`(?<![a-zA-Z0-9])${escaped}(?![a-zA-Z0-9])`, 'i').test(lower);
    if (matched) found.push(kw);
  }
  return found.slice(0, 4);
}

function formatSalary(min, max, currency = 'USD') {
  if (!min && !max) return '—';
  const sym = { USD: '$', EUR: '€', GBP: '£' }[currency] || '$';
  const fmt = n => n >= 1000 ? `${Math.round(n / 1000)}K` : String(n);
  if (min && max) return `${sym}${fmt(min)}-${fmt(max)}`;
  if (min) return `${sym}${fmt(min)}+`;
  return `${sym}${fmt(max)}`;
}

// ── Normalized job factory ────────────────────────────────────────────

function job(company, role, postedAt, remote, authFree, stack, salary, source, url) {
  return { company, role, postedAt, remote, authFree, stack, salary, source, url };
}

// ── Source: RemoteOK ─────────────────────────────────────────────────

async function fetchRemoteOK(cfg) {
  const json = await fetchJson('https://remoteok.com/api');
  const items = Array.isArray(json) ? json.slice(1) : []; // skip notice element
  return items
    .filter(j => j.position && j.url)
    .map(j => {
      const desc = `${j.description || ''} ${(j.tags || []).join(' ')}`;
      return job(
        j.company || '—',
        j.position,
        parseDate(j.epoch),
        'confirmed', // RemoteOK is remote-only by definition
        detectAuthFree(desc, cfg.auth_disqualifiers),
        extractStack(desc, cfg.stack_keywords),
        formatSalary(j.salary_min, j.salary_max),
        'RemoteOK',
        j.url,
      );
    });
}

// ── Source: Remotive ─────────────────────────────────────────────────

async function fetchRemotive(cfg) {
  const categories = cfg.sources?.remotive?.categories || ['software-dev'];
  const all = [];

  for (const cat of categories) {
    try {
      const json = await fetchJson(`https://remotive.com/api/remote-jobs?limit=100&category=${cat}`);
      for (const j of json.jobs || []) {
        if (!j.url) continue;
        const loc = j.candidate_required_location || '';
        const restrictors = ['usa only', 'us only', 'united states', 'uk only', 'europe only', 'canada only'];
        const remote = restrictors.some(r => loc.toLowerCase().includes(r)) ? 'restricted' : 'confirmed';
        const desc = j.description || '';
        all.push(job(
          j.company_name || '—',
          j.title || '',
          parseDate(j.publication_date),
          remote,
          detectAuthFree(desc, cfg.auth_disqualifiers),
          extractStack(`${(j.tags || []).join(' ')} ${desc}`, cfg.stack_keywords),
          j.salary || '—',
          'Remotive',
          j.url,
        ));
      }
    } catch (err) {
      console.error(`  Remotive/${cat}: ${err.message}`);
    }
  }
  return all;
}

// ── Source: Arbeitnow ────────────────────────────────────────────────

async function fetchArbeitnow(cfg) {
  const pages = cfg.sources?.arbeitnow?.pages || 2;
  const all = [];

  for (let p = 1; p <= pages; p++) {
    try {
      const json = await fetchJson(`https://www.arbeitnow.com/api/job-board-api?page=${p}&remote=true`);
      for (const j of json.data || []) {
        if (!j.url || !j.remote) continue;
        const desc = j.description || '';
        // visa_sponsored: true = explicitly open to international → always auth-free
        // visa_sponsored: false = no sponsorship but may still be open to contractors → check desc
        const authFree = j.visa_sponsored === true ? true : detectAuthFree(desc, cfg.auth_disqualifiers);
        all.push(job(
          j.company_name || '—',
          j.title || '',
          parseDate(j.created_at),
          'confirmed',
          authFree,
          extractStack(`${(j.tags || []).join(' ')} ${desc}`, cfg.stack_keywords),
          '—',
          'Arbeitnow',
          j.url,
        ));
      }
    } catch (err) {
      console.error(`  Arbeitnow/page${p}: ${err.message}`);
      break;
    }
  }
  return all;
}

// ── Source: Jobicy ───────────────────────────────────────────────────

async function fetchJobicy(cfg) {
  try {
    const json = await fetchJson('https://jobicy.com/api/v2/remote-jobs?count=50');
    const geoRestrictors = ['usa only', 'us only', 'united states', 'uk only', 'europe only', 'canada only', 'australia only'];
    return (json.jobs || [])
      .filter(j => j.url)
      .map(j => {
        const geo = (j.jobGeo || '').toLowerCase();
        const remote = geoRestrictors.some(r => geo.includes(r)) ? 'restricted' : 'confirmed';
        const desc = j.jobDescription || j.jobExcerpt || '';
        return job(
          j.companyName || '—',
          j.jobTitle || '',
          parseDate(j.pubDate),
          remote,
          detectAuthFree(desc, cfg.auth_disqualifiers),
          extractStack(desc, cfg.stack_keywords),
          j.annualSalaryMin ? formatSalary(j.annualSalaryMin, j.annualSalaryMax, j.salaryCurrency || 'USD') : '—',
          'Jobicy',
          j.url,
        );
      });
  } catch (err) {
    console.error(`  Jobicy: ${err.message}`);
    return [];
  }
}

// ── Source: Wellfound ─────────────────────────────────────────────────

async function fetchWellfound(cfg) {
  const token = process.env.WELLFOUND_API_TOKEN;
  if (!token) { console.error('  Wellfound: WELLFOUND_API_TOKEN not set in .env — skipping'); return []; }

  const wfCfg = cfg.sources?.wellfound || {};
  const pages = wfCfg.pages || 2;
  const all = [];

  for (let page = 1; page <= pages; page++) {
    try {
      const params = new URLSearchParams({
        remote:   'true',
        page:     String(page),
        per_page: '50',
      });
      const json = await fetchJson(
        `https://api.wellfound.com/v1/jobs?${params}`,
        { Authorization: `Bearer ${token}` },
      );

      for (const j of json.jobs || json.data || []) {
        const url = j.job_url || j.apply_url || j.url;
        if (!url) continue;
        const desc    = j.description || j.job_description || '';
        const company = j.startup?.name || j.company?.name || j.company_name || '—';
        const role    = j.title || j.job_title || '';
        const skills  = (j.skills || j.tags || []).join(' ');
        const sal     = j.compensation || j.salary || j.salary_range || '';

        all.push(job(
          company,
          role,
          parseDate(j.created_at || j.posted_at),
          'confirmed', // remote=true filter is confirmed remote
          detectAuthFree(desc, cfg.auth_disqualifiers),
          extractStack(`${skills} ${desc}`, cfg.stack_keywords),
          sal || '—',
          'Wellfound',
          url,
        ));
      }
    } catch (err) {
      console.error(`  Wellfound/page${page}: ${err.message}`);
      break;
    }
  }
  return all;
}

// ── Source: ATS portals (Greenhouse / Ashby / Lever) ─────────────────

function detectAtsApi(company) {
  if (company.api?.includes('greenhouse')) return { type: 'greenhouse', url: company.api };
  const url = company.careers_url || '';
  const ashby = url.match(/jobs\.ashbyhq\.com\/([^/?#]+)/);
  if (ashby) return { type: 'ashby', url: `https://api.ashbyhq.com/posting-api/job-board/${ashby[1]}` };
  const lever = url.match(/jobs\.lever\.co\/([^/?#]+)/);
  if (lever) return { type: 'lever', url: `https://api.lever.co/v0/postings/${lever[1]}` };
  const ghEu = url.match(/job-boards(?:\.eu)?\.greenhouse\.io\/([^/?#]+)/);
  if (ghEu && !company.api) return { type: 'greenhouse', url: `https://boards-api.greenhouse.io/v1/boards/${ghEu[1]}/jobs` };
  return null;
}

async function fetchAtsPortals(cfg) {
  if (!existsSync(PORTALS_PATH)) return [];
  const portals = yaml.load(readFileSync(PORTALS_PATH, 'utf-8'));
  const companies = (portals.tracked_companies || []).filter(c => c.enabled !== false);
  const remoteKws = cfg.remote?.confirm_keywords || [];
  const all = [];

  const tasks = companies.map(company => async () => {
    const api = detectAtsApi(company);
    if (!api) return;
    try {
      const json = await fetchJson(api.url);
      let raw = [];
      if (api.type === 'greenhouse') raw = (json.jobs || []).map(j => ({ role: j.title, loc: j.location?.name || '', url: j.absolute_url, date: null }));
      else if (api.type === 'ashby')   raw = (json.jobs || []).map(j => ({ role: j.title, loc: j.location || '', url: j.jobUrl, date: null }));
      else if (api.type === 'lever' && Array.isArray(json))
        raw = json.map(j => ({ role: j.text, loc: j.categories?.location || '', url: j.hostedUrl, date: j.createdAt }));

      for (const r of raw) {
        if (!r.url || !r.role) continue;
        const remote = detectRemote(r.role, r.loc, '', remoteKws);
        if (remote === 'restricted' || remote === 'unknown') continue;
        all.push(job(
          company.name,
          r.role,
          parseDate(r.date),
          remote,
          null,  // description unavailable in listing endpoint — mark as ⚠️
          [],
          '—',
          api.type.charAt(0).toUpperCase() + api.type.slice(1),
          r.url,
        ));
      }
    } catch { /* silently skip failed companies */ }
  });

  let i = 0;
  const next = async () => { while (i < tasks.length) await tasks[i++](); };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, next));
  return all;
}

// ── Source: JSearch (LinkedIn / Indeed / Glassdoor via RapidAPI) ──────

function getJSearchDatePosted(days) {
  if (!days || days >= 30) return 'month';
  if (days >= 7) return 'week';
  if (days >= 3) return '3days';
  return 'today';
}

async function fetchJSearch(cfg) {
  const key = process.env.JSEARCH_API_KEY;
  if (!key) { console.error('  JSearch: JSEARCH_API_KEY not set in .env — skipping'); return []; }

  const jsCfg  = cfg.sources?.jsearch || {};
  const queries = jsCfg.queries || ['Software Engineer remote'];
  const pages   = jsCfg.pages_per_query || 2;
  const datePosted = getJSearchDatePosted(cfg.max_age_days);
  const all = [];

  for (const q of queries) {
    for (let page = 1; page <= pages; page++) {
      try {
        const params = new URLSearchParams({
          query: q,
          page: String(page),
          num_pages: '1',
          date_posted: datePosted,
          remote_jobs_only: 'true',
        });
        const json = await fetchJson(
          `https://jsearch.p.rapidapi.com/search?${params}`,
          { 'X-RapidAPI-Key': key, 'X-RapidAPI-Host': 'jsearch.p.rapidapi.com' },
        );
        for (const j of json.data || []) {
          if (!j.job_apply_link) continue;
          const desc = j.job_description || '';
          const salMin = j.job_min_salary;
          const salMax = j.job_max_salary;
          const cur    = j.job_salary_currency || 'USD';
          all.push(job(
            j.employer_name || '—',
            j.job_title || '',
            parseDate(j.job_posted_at_datetime_utc),
            j.job_is_remote ? 'confirmed' : 'likely',
            detectAuthFree(desc, cfg.auth_disqualifiers),
            extractStack(desc, cfg.stack_keywords),
            salMin || salMax ? formatSalary(salMin, salMax, cur) : '—',
            `JSearch/${j.job_publisher || 'Web'}`,
            j.job_apply_link,
          ));
        }
      } catch (err) {
        console.error(`  JSearch [${q}] p${page}: ${err.message}`);
        break;
      }
    }
  }
  return all;
}

// ── Source: Adzuna (Indeed + others) ─────────────────────────────────

async function fetchAdzuna(cfg) {
  const appId  = process.env.ADZUNA_APP_ID;
  const appKey = process.env.ADZUNA_APP_KEY;
  if (!appId || !appKey) { console.error('  Adzuna: ADZUNA_APP_ID / ADZUNA_APP_KEY not set in .env — skipping'); return []; }

  const azCfg    = cfg.sources?.adzuna || {};
  const countries = azCfg.countries || ['us'];
  const queries  = azCfg.queries || ['Software Engineer'];
  const maxAge   = cfg.max_age_days || 30;
  const all = [];

  for (const country of countries) {
    for (const q of queries) {
      try {
        const params = new URLSearchParams({
          app_id: appId,
          app_key: appKey,
          results_per_page: '50',
          what: q,
          where: 'remote',
          max_days_old: String(maxAge),
          'content-type': 'application/json',
        });
        const json = await fetchJson(
          `https://api.adzuna.com/v1/api/jobs/${country}/search/1?${params}`,
        );
        for (const j of (json.results || [])) {
          if (!j.redirect_url) continue;
          const desc = j.description || '';
          const loc  = j.location?.display_name || '';
          all.push(job(
            j.company?.display_name || '—',
            j.title || '',
            parseDate(j.created),
            detectRemote(j.title, loc, desc, cfg.remote?.confirm_keywords || []),
            detectAuthFree(desc, cfg.auth_disqualifiers),
            extractStack(desc, cfg.stack_keywords),
            j.salary_min || j.salary_max ? formatSalary(j.salary_min, j.salary_max) : '—',
            `Adzuna/${country.toUpperCase()}`,
            j.redirect_url,
          ));
        }
      } catch (err) {
        console.error(`  Adzuna [${country}/${q}]: ${err.message}`);
      }
    }
  }
  return all;
}

// ── Filters ──────────────────────────────────────────────────────────

function applyFilters(jobs, cfg) {
  const pos = (cfg.role_filters?.positive || []).map(k => k.toLowerCase().trim());
  const neg = (cfg.role_filters?.negative || []).map(k => k.toLowerCase().trim());
  const maxAge = cfg.max_age_days || 0;
  const remoteReq = cfg.remote?.required !== false;

  return jobs.filter(j => {
    if (!j.url || !j.role) return false;
    const t = j.role.toLowerCase();

    // Role filters
    if (pos.length && !pos.some(k => t.includes(k))) return false;
    if (neg.some(k => t.includes(k))) return false;

    // Freshness
    if (j.postedAt && !isWithinDays(j.postedAt, maxAge)) return false;

    // Remote
    if (remoteReq && (j.remote === 'restricted' || j.remote === 'unknown')) return false;

    // Auth — only exclude when we're confident it's disqualified
    if (j.authFree === false) return false;

    return true;
  });
}

// ── Dedup ─────────────────────────────────────────────────────────────

function loadSeenUrls() {
  const seen = new Set();
  if (existsSync(HISTORY_PATH)) {
    for (const line of readFileSync(HISTORY_PATH, 'utf-8').split('\n').slice(1)) {
      const url = line.split('\t')[0]?.trim();
      if (url) seen.add(url);
    }
  }
  if (existsSync(PROSPECTS_PATH)) {
    const text = readFileSync(PROSPECTS_PATH, 'utf-8');
    for (const m of text.matchAll(/\[link\]\((https?:\/\/[^)]+)\)/g)) seen.add(m[1]);
  }
  return seen;
}

function deduplicate(jobs, seen) {
  const intraRun = new Set();
  return jobs.filter(j => {
    const key = j.url || `${j.company.toLowerCase()}::${j.role.toLowerCase()}`;
    if (seen.has(j.url) || intraRun.has(key)) return false;
    seen.add(j.url);
    intraRun.add(key);
    return true;
  });
}

// ── Output ────────────────────────────────────────────────────────────

const REMOTE_ICON   = { confirmed: '✅', likely: '⚠️', restricted: '❌', unknown: '—' };
const AUTH_ICON     = { true: '✅', false: '❌', null: '⚠️' };

function remoteIcon(r)   { return REMOTE_ICON[r] || '—'; }
function authIcon(a)     { return AUTH_ICON[String(a)] || '⚠️'; }

function getNextId(content) {
  const matches = [...(content || '').matchAll(/^\|\s*(\d+)\s*\|/gm)];
  if (!matches.length) return 1;
  return Math.max(...matches.map(m => parseInt(m[1], 10))) + 1;
}

function formatRow(j, id) {
  const stack   = j.stack.length ? j.stack.join(', ') : '—';
  const salary  = (j.salary && j.salary !== '') ? j.salary : '—';
  return `| ${id} | ${formatDateShort(j.postedAt)} | ${j.company} | ${j.role} | ${remoteIcon(j.remote)} | ${authIcon(j.authFree)} | ${stack} | ${salary} | ${j.source} | [link](${j.url}) | New |`;
}

function writeProspects(newJobs, date) {
  let existing = existsSync(PROSPECTS_PATH) ? readFileSync(PROSPECTS_PATH, 'utf-8') : '';
  let nextId = getNextId(existing);
  const newRows = newJobs.map(j => formatRow(j, nextId++)).join('\n');

  if (!existing) {
    writeFileSync(PROSPECTS_PATH, [
      '# Intagleo Prospect List',
      '',
      '> **Remote:** ✅ Confirmed remote  /  ⚠️ Likely remote (check JD)  /  ❌ Restricted  /  — Unknown',
      '> **Auth-Free:** ✅ No restrictions found in JD  /  ❌ Restrictions found — skip  /  ⚠️ JD not checked — verify before outreach',
      '> **Status:** Update as you work each lead → `New` · `Reviewing` · `Outreached` · `Responded` · `Meeting` · `Won` · `Lost` · `Skip`',
      '',
      `_Last updated: ${date} · ${newJobs.length} prospects added_`,
      '',
      TABLE_HEADER,
      newRows,
      '',
    ].join('\n'), 'utf-8');
    return;
  }

  // Update the "last updated" line
  if (existing.includes('_Last updated:')) {
    existing = existing.replace(/_Last updated:.+_/, `_Last updated: ${date} · ${newJobs.length} new prospects added_`);
  }

  // Prepend new rows right after the separator line so newest appears first
  const sepIdx = existing.indexOf('|---|');
  if (sepIdx !== -1) {
    const afterSep = existing.indexOf('\n', sepIdx) + 1;
    existing = existing.slice(0, afterSep) + newRows + '\n' + existing.slice(afterSep);
  } else {
    existing += `\n${TABLE_HEADER}\n${newRows}\n`;
  }

  writeFileSync(PROSPECTS_PATH, existing, 'utf-8');
}

function appendHistory(jobs, date) {
  if (!existsSync(HISTORY_PATH)) {
    writeFileSync(HISTORY_PATH, 'url\tseen_at\tsource\tcompany\trole\n', 'utf-8');
  }
  appendFileSync(HISTORY_PATH,
    jobs.map(j => `${j.url}\t${date}\t${j.source}\t${j.company}\t${j.role}`).join('\n') + '\n',
    'utf-8'
  );
}

// ── Main ──────────────────────────────────────────────────────────────

async function main() {
  const args      = process.argv.slice(2);
  const dryRun    = args.includes('--dry-run');
  const srcFlag   = args.indexOf('--source');
  const onlySrc   = srcFlag !== -1 ? args[srcFlag + 1]?.toLowerCase() : null;
  const ageFlag   = args.indexOf('--max-age');
  const maxAge    = ageFlag !== -1 ? parseInt(args[ageFlag + 1], 10) : null;
  const kwFlag    = args.indexOf('--keyword');
  const keywords  = kwFlag !== -1 ? args[kwFlag + 1]?.split(',').map(k => k.trim()).filter(Boolean) : null;

  mkdirSync('data', { recursive: true });

  const cfg  = loadConfig();
  if (maxAge !== null) cfg.max_age_days = maxAge;
  // --keyword overrides the positive role filter entirely for this run
  if (keywords?.length) {
    cfg.role_filters.positive = keywords;
    cfg.role_filters.negative = cfg.role_filters.negative.filter(n =>
      !keywords.some(k => k.toLowerCase().includes(n.toLowerCase()))
    );
  }
  const date = new Date().toISOString().slice(0, 10);
  const label = keywords ? `[${keywords.join(', ')}]` : '';

  console.log(`\nIntagleo Prospect Scanner — ${date} ${label}`);
  console.log('━'.repeat(48));
  if (dryRun) console.log('(dry run — no files will be written)\n');

  // ── Fetch ──────────────────────────────────────────────────────────

  // --keyword also overrides jsearch/adzuna query lists for targeted scans
  if (keywords?.length) {
    const remoteQueries = keywords.map(k => `${k} remote`);
    if (cfg.sources?.jsearch)  cfg.sources.jsearch.queries  = remoteQueries;
    if (cfg.sources?.adzuna)   cfg.sources.adzuna.queries   = keywords;
  }

  const sources = [
    { key: 'remoteok',  label: 'RemoteOK',  fn: fetchRemoteOK  },
    { key: 'remotive',  label: 'Remotive',  fn: fetchRemotive  },
    { key: 'arbeitnow', label: 'Arbeitnow', fn: fetchArbeitnow },
    { key: 'jobicy',    label: 'Jobicy',    fn: fetchJobicy    },
    { key: 'wellfound', label: 'Wellfound', fn: fetchWellfound },
    { key: 'jsearch',   label: 'JSearch',   fn: fetchJSearch   },
    { key: 'adzuna',    label: 'Adzuna',    fn: fetchAdzuna    },
  ];

  const allJobs = [];
  const counts  = {};

  for (const src of sources) {
    if (onlySrc && src.key !== onlySrc) continue;
    if (cfg.sources?.[src.key]?.enabled === false) continue;
    process.stdout.write(`  Fetching ${src.label.padEnd(12)}`);
    try {
      const jobs = await src.fn(cfg);
      counts[src.label] = jobs.length;
      allJobs.push(...jobs);
      console.log(`${jobs.length} jobs`);
    } catch (err) {
      counts[src.label] = 0;
      console.log(`failed — ${err.message}`);
    }
  }

  // ATS portals
  if (!onlySrc || onlySrc === 'ats') {
    if (cfg.sources?.ats_portals?.enabled !== false) {
      process.stdout.write(`  Fetching ${'ATS portals'.padEnd(12)}`);
      try {
        const atsJobs = await fetchAtsPortals(cfg);
        counts['ATS'] = atsJobs.length;
        allJobs.push(...atsJobs);
        console.log(`${atsJobs.length} jobs`);
      } catch (err) {
        console.log(`failed — ${err.message}`);
      }
    }
  }

  // ── Filter + dedup ─────────────────────────────────────────────────

  const filtered  = applyFilters(allJobs, cfg);
  const seen      = loadSeenUrls();
  const newJobs   = deduplicate(filtered, seen);

  // ── Write ──────────────────────────────────────────────────────────

  if (!dryRun && newJobs.length > 0) {
    writeProspects(newJobs, date);
    appendHistory(newJobs, date);
  }

  // ── Summary ────────────────────────────────────────────────────────

  console.log('\n' + '━'.repeat(48));
  console.log('Raw fetched per source:');
  for (const [src, n] of Object.entries(counts)) {
    console.log(`  ${src.padEnd(14)} ${n}`);
  }
  console.log('  ' + '─'.repeat(24));
  console.log(`  Total fetched   ${allJobs.length}`);
  console.log(`  After filters   ${filtered.length}`);
  console.log(`  New (deduped)   ${newJobs.length}`);

  if (dryRun && newJobs.length > 0) {
    console.log('\nPreview — would be added:');
    for (const j of newJobs.slice(0, 15)) {
      const auth = j.authFree === true ? '✅' : j.authFree === false ? '❌' : '⚠️';
      console.log(`  [${j.source.padEnd(10)}] ${j.company.padEnd(20)} | ${j.role.substring(0, 40).padEnd(40)} | remote:${remoteIcon(j.remote)} auth:${auth}`);
    }
    if (newJobs.length > 15) console.log(`  ... and ${newJobs.length - 15} more`);
    console.log('\n(run without --dry-run to save)');
  } else if (newJobs.length > 0) {
    console.log(`\n✓ Saved to ${PROSPECTS_PATH}`);
    console.log('  Share with sales team. Update the Status column as leads are worked.');
  } else {
    console.log('\n→ No new prospects found.');
    console.log('  Try: expanding role_filters, increasing max_age_days, or running tomorrow.');
  }
}

main().catch(err => {
  console.error('\nFatal:', err.message);
  process.exit(1);
});
