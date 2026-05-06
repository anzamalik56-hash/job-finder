#!/usr/bin/env node

/**
 * export-prospects.mjs — Export data/prospects.md to Excel
 *
 * Usage:
 *   node export-prospects.mjs               # writes output/prospects.xlsx
 *   node export-prospects.mjs --out my.xlsx # custom output path
 */

import { readFileSync, mkdirSync, existsSync } from 'fs';
import * as XLSX from 'xlsx';

const PROSPECTS_PATH = 'data/prospects.md';

// ── Parse markdown table ─────────────────────────────────────────────

function parseMarkdownTable(text) {
  const lines = text.split('\n');
  const rows = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) continue;
    // Skip separator row (|---|---|...)
    if (/^\|[-| :]+\|$/.test(trimmed)) continue;

    const cells = trimmed
      .slice(1, -1)           // strip leading and trailing |
      .split('|')
      .map(c => c.trim());

    rows.push(cells);
  }

  return rows;
}

// Clean up cell values for Excel
function cleanCell(value) {
  if (!value || value === '—') return '';

  // Convert emoji icons to plain text
  const emojiMap = { '✅': 'Yes', '❌': 'No', '⚠️': 'Check' };
  for (const [emoji, text] of Object.entries(emojiMap)) {
    if (value === emoji) return text;
  }

  // Extract URL from markdown link: [link](url) → url
  const linkMatch = value.match(/^\[.*?\]\((https?:\/\/[^)]+)\)$/);
  if (linkMatch) return linkMatch[1];

  return value;
}

// ── Main ─────────────────────────────────────────────────────────────

function main() {
  const args = process.argv.slice(2);
  const outFlag = args.indexOf('--out');
  const timestamp = new Date().toISOString().slice(0, 16).replace('T', '_').replace(':', '-');
  const outPath = outFlag !== -1 ? args[outFlag + 1] : `output/prospects_${timestamp}.xlsx`;

  if (!existsSync(PROSPECTS_PATH)) {
    console.error(`Error: ${PROSPECTS_PATH} not found. Run "npm run prospects" first.`);
    process.exit(1);
  }

  const text = readFileSync(PROSPECTS_PATH, 'utf-8');
  const rows = parseMarkdownTable(text);

  if (rows.length < 2) {
    console.error('No data rows found in prospects.md.');
    process.exit(1);
  }

  const [header, ...dataRows] = rows;

  // Build sheet data: header row + data rows (cleaned)
  const sheetData = [
    header,
    ...dataRows.map(row => row.map(cleanCell)),
  ];

  // Create workbook
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(sheetData);

  // Column widths (approximate, in characters)
  ws['!cols'] = [
    { wch: 4  },  // #
    { wch: 8  },  // Posted
    { wch: 22 },  // Company
    { wch: 42 },  // Role
    { wch: 10 },  // Remote
    { wch: 10 },  // Auth-Free
    { wch: 28 },  // Stack
    { wch: 14 },  // Salary
    { wch: 11 },  // Source
    { wch: 55 },  // URL
    { wch: 12 },  // Status
  ];

  // Freeze the header row
  ws['!freeze'] = { xSplit: 0, ySplit: 1 };

  XLSX.utils.book_append_sheet(wb, ws, 'Prospects');

  mkdirSync('output', { recursive: true });
  XLSX.writeFile(wb, outPath);

  console.log(`\n✓ Exported ${dataRows.length} prospects → ${outPath}`);
}

main();
