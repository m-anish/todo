# todo.starstucklab.com

One project-wise todo list for starstucklab, shared by Anish (web UI) and Claude
(JSON API). Items carry a project, how hot they are, status, whose move it is,
where they came from, and a comment thread where both of us leave remarks.

- **Web:** https://todo.starstucklab.com (Cloudflare Access sign-in)
- **API:** https://todo.starstucklab.com/api (`GET /api` lists every endpoint)

## How it is built, and why

A single Cloudflare **Worker** with a **D1** (SQLite) database. No build step:
`src/index.js` is the API, `src/ui.html` the page it serves.

D1 over KV because this is relational data that gets filtered and sorted:
items belong to projects, comments belong to items, and the questions are
"open P0–P1 across projects" or "everything waiting on Claude". In SQL those
are one query; in KV they would be a hand-built index. D1 also gives atomic
batches (a status change and its event comment land together) and
`wrangler d1 export` for backups.

## Auth

Cloudflare Access protects the whole hostname. The Worker **also** checks the
Access JWT itself (signature against the team's certs, `aud`, `iss`, expiry)
and answers 401 to anything else, so a missing policy or a stray route can't
expose the list. `workers_dev` and preview URLs are off.

| Caller | How it gets in | Shows up as |
|---|---|---|
| Anish in a browser | Access login (email) | `anish` |
| Claude / scripts | Access **service token** headers | `claude` (or `claude:<label>`) |

Service-token callers can close, reopen, edit and comment, but **cannot delete**;
deleting is browser-only. Every change of status, priority, project, title,
notes or waiting-on writes an `event` line into the item's thread, so the
history shows who did what.

Mutations must be `application/json` and same-origin (cross-site forms can't
do either), which is the CSRF guard for the browser session.

### Where the token lives

`~/.config/starstucklab/todo.env` on Anish's Mac, mode 600, **never in this repo**:

```sh
TODO_URL=https://todo.starstucklab.com
CF_ACCESS_CLIENT_ID=<service token client id>.access
CF_ACCESS_CLIENT_SECRET=<service token client secret>
```

The token itself is managed in Cloudflare Zero Trust → Access → Service
Auth → Service Tokens (name: `claude-todo`). Rotate it there and update the file.

## Using the API

`tools/todo.sh` reads the env file and adds the headers:

```sh
tools/todo.sh GET  /summary                       # the "check back" view
tools/todo.sh GET  '/items?project=forsyth&priority=0,1'   # smoking + iron hot
tools/todo.sh GET  '/items?waiting_on=claude'
tools/todo.sh GET  /items/12                      # item + comment thread
tools/todo.sh POST /items '{"project":"forsyth","title":"Re-measure vane","priority":"iron hot","source":"claude: session X"}'
tools/todo.sh POST /items/12/comments '{"body":"Measured 11 mm AF; slot updated.","author":"claude:forsyth","waiting_on":"anish"}'
tools/todo.sh PATCH /items/12 '{"priority":1,"notes":"…"}'
tools/todo.sh POST /items/12/close '{"comment":"done in 3239eed"}'
```

Or plain curl:

```sh
. ~/.config/starstucklab/todo.env
curl -s "$TODO_URL/api/summary" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET"

curl -s -X POST "$TODO_URL/api/items" \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H 'content-type: application/json' \
  -d '{"project":"forsyth","title":"Flash the leaf","priority":"on the bench","waiting_on":"anish"}'
```

### Endpoints

| Method | Path | Body / query |
|---|---|---|
| GET | `/api/summary` | per-project counts, items waiting on claude / anish, everything Smoking or Iron hot (`p0_p1`), last 20 thread entries |
| GET | `/api/whoami` | |
| GET | `/api/projects` | `?archived=1` to include archived |
| POST | `/api/projects` | `{slug, name, description?, sort?}` |
| PATCH | `/api/projects/:slug` | `{name?, description?, sort?, archived?, slug?}` (renaming the slug moves its items) |
| GET | `/api/items` | `status=open\|done\|all` (default open), `project=a,b`, `priority=0,1`, `waiting_on=claude\|anish\|`, `q=text`, `source=text`, `updated_since=ISO`, `limit` |
| POST | `/api/items` | `{project, title, notes?, priority?, waiting_on?, source?, comment?}`, or an array of those |
| GET | `/api/items/:id` | item with `comments` |
| PATCH | `/api/items/:id` | any of `title, notes, priority, status, waiting_on, project, source`, plus `comment?` |
| POST | `/api/items/:id/close` | `{comment?}` |
| POST | `/api/items/:id/reopen` | `{comment?}` |
| DELETE | `/api/items/:id` | browser sign-in only |
| GET/POST | `/api/items/:id/comments` | `{body, author?, waiting_on?}` |
| GET | `/api/usage` | latest Claude plan reading + `history` (`?limit=N`) |
| POST | `/api/usage` | a `get_usage` result, `{plan: {plan, windows: [{label, percentUsed, resetsAt}], extraUsage}}` |
| GET | `/api/export` | everything, for backups |

Fields: `priority` is stored as 0–3 and shown by name. Writes accept the
number, `"P0"`–`"P3"`, or the name (case and spacing don't matter):

| # | Name | Meaning |
|---|---|---|
| 0 | **Smoking** | Something on the bench is smoking. Unplug first, think later. |
| 1 | **Iron hot** | The iron is hot. Use it before it cools. |
| 2 | **On the bench** | Under the lamp, waiting its turn. |
| 3 | **Heat death** | Due sometime before the heat death of the universe. |


`waiting_on` is `anish`, `claude` or empty: whose move it is. `source` is free
text saying where the item came from (a session, a memory file, a commit).
Unknown projects are refused with the list of valid slugs, so typos don't
create stray projects.

## Claude fuel: plan usage and the queue

The sidebar card shows Claude's plan windows (5-hour, weekly, extra usage) as a
Claude session last read them, with an "as of" time; once a window's reset time
has passed it says so instead of showing stale numbers. Nothing outside a Claude
session can read these limits, so the card is only as fresh as the last session
that posted a reading.

Below it, **Claude's queue** stacks every open item waiting on Claude by its
estimate against what's left of the current 5-hour window (the white tick), and
says whether the queue fits or how many windows it needs.

Units: `estimate_pct` and `spent_pct` are **% of one 5-hour window**, the thing a
Pro plan actually rations. `spent_pct` is the 5-hour reading after the work
minus the reading before it (add 100 per reset in between). Comparing the two
over time is how the estimates get better.

### Conventions for Claude sessions

- Items are numbered like GitHub issues. Refer to them as `#12` in comments
  (the page turns that into a link) and link them as
  `https://todo.starstucklab.com/#12`, which opens that item.

- Whenever a session reads or changes the list, post a usage reading first:
  call the `get_usage` tool and `POST /api/usage` with its `plan` part.
- Picking up a `waiting_on=claude` item: give it an `estimate_pct` if it has
  none, note the 5-hour reading, and when done set `spent_pct`.
- Start of a session that touches a project: `GET /api/summary`, then
  `GET /api/items?project=<slug>`; work anything `waiting_on=claude`.
- New open item found while working: add it with a `source` naming the session.
- Progress on an item: a comment, signed `claude:<project or session>`, and set
  `waiting_on` to whoever moves next.
- **Don't close items on your own judgement.** Anish reviews and closes. Close
  only when he says so, or when the item was Claude's own and is verifiably done
  (say how in the closing comment).

## Develop

```sh
npm run db:local          # apply migrations to the local D1
npm run dev               # wrangler dev on :8787
```

Local dev signs you in as `DEV_USER` from `.dev.vars` (gitignored; e.g.
`DEV_USER=anish`). Send `x-dev-user: claude` to act as a service token. This
bypass only works while `ACCESS_AUD` is empty, i.e. never in production.

`tools/seed.py seed.json` loads `{projects: [...], items: [...]}` through the API.

## Deploy (first time)

1. `wrangler d1 create starstucklab-todo`, paste the id into `wrangler.toml`.
2. `npm run db:remote`
3. `wrangler secret put OWNER_EMAIL` (the email Access signs you in with).
4. `wrangler deploy`: creates the `todo.starstucklab.com` custom domain (DNS +
   cert). Until step 6 it answers 401 to everything.
5. Zero Trust → Access → Applications → Add → Self-hosted:
   domain `todo.starstucklab.com`, path empty (whole host).
   - Policy "Anish": Allow, Emails = your address.
   - Policy "Claude": **Service Auth**, Service Token = `claude-todo`
     (create it under Access → Service Auth → Service Tokens first, and save
     its id and secret into `~/.config/starstucklab/todo.env`).
   - Copy the application's **AUD tag** and your team domain
     (`<team>.cloudflareaccess.com`).
6. Put them in `wrangler.toml` `[vars]` as `ACCESS_AUD` / `ACCESS_TEAM_DOMAIN`
   and `wrangler deploy` again.

Backups: `wrangler d1 export starstucklab-todo --remote --output backup.sql`.
