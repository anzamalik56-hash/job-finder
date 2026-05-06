# Intagleo Prospect Scanner — Sales Team Setup Guide

This tool finds companies actively hiring remote tech talent — your warm leads for staff augmentation outreach. You talk to it in plain English through Claude Code.

---

## One-Time Setup (5 minutes)

### Step 1 — Install Node.js
Download and install from: https://nodejs.org (click the "LTS" button)

Run the installer, click Next through everything. That's it.

### Step 2 — Install dependencies
Open **Command Prompt** (search "cmd" in Start menu), paste this and press Enter:

```
cd C:\Users\[YourName]\Intagleo_job_finder\career-ops && npm install
```

Replace `[YourName]` with your Windows username.

### Step 3 — Install Claude Code
Download from: https://claude.ai/download

Install it like any normal Windows app.

### Step 4 — Open the project
1. Open Claude Code
2. Click **Open Folder**
3. Navigate to `C:\Users\[YourName]\Intagleo_job_finder`
4. Click **Select Folder**

You're set up. You only ever do this once.

---

## Daily Use

### Finding Leads

Just type what you want in plain English:

> "Find me remote Python developer jobs"

> "Scan for DevOps engineers posted this week"

> "Any new leads today?"

Or use the shortcut:

```
/prospects scan
```

### Searching for a Specific Role

```
/prospects scan React Developer
```

```
/prospects scan QA Engineer
```

> "Find companies hiring iOS developers"

### Seeing Your Prospects

```
/prospects show
```

> "Show me everything we have"

> "Show me only the New ones"

### Exporting to Excel

```
/prospects export
```

> "Export to Excel"

A new timestamped Excel file is created each time — you'll never overwrite an old one.

### Updating a Lead's Status

```
/prospects update #5 Outreached
```

> "Mark number 12 as Meeting"

> "Set prospect 7 to Won"

**Status options:** `New` → `Reviewing` → `Outreached` → `Responded` → `Meeting` → `Won` / `Lost` / `Skip`

### Pipeline Summary

```
/prospects status
```

> "How many leads do we have?"

> "Give me a breakdown of the pipeline"

---

## Tips

- **Run a scan every morning** — job postings go stale fast. The tool automatically skips anything you've already seen.
- **Update statuses as you go** — this keeps the shared list accurate so the team doesn't double up on outreach.
- **Be specific when searching** — "Find senior Golang backend engineers" gets better results than "find engineers".
- **Export before sharing** — always export to a fresh Excel file before sending to management or the wider team.

---

## Common Questions

**Q: Do I need to be technical to use this?**
No. Just type what you want. Claude figures out the rest.

**Q: Will it find the same jobs twice?**
No. The system tracks everything it's already shown you. Each scan only brings in new postings.

**Q: How recent are the jobs?**
By default, jobs from the last 14 days. You can ask for a shorter window: "Find React jobs from the last 3 days."

**Q: Can I search for multiple roles at once?**
Yes. "Find Python and Go backend jobs" or `/prospects scan Python Developer,Go Developer`

**Q: Where is the Excel file saved?**
In the `career-ops/output/` folder. Claude will tell you the exact filename after export.

---

## Contact

If something breaks or you need a new feature added, contact the technical team.
