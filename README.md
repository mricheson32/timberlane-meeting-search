# Timberlane Meeting Search

An independent, searchable archive of Timberlane Regional School District meeting transcripts: School Board, Budget Committee, joint meetings, public hearings, and Deliberative Sessions. Live at https://timberlanemeetingsearch.com.

- Transcripts come from Vimeo's automatic captions on the TRSD.TV channel.
- `corrections.tsv` lists every edit: misspelled names only. Everything else matches the captions.
- Each search result links to that moment in the original video, the official record.

## How it works

| Path | What it holds |
|---|---|
| `captions/` | Original caption files (`<video id>.<language>.vtt`) and `index.tsv`, the list of meetings |
| `corrections.tsv` | Name corrections, one per line: misheard text, tab, correct text |
| `pipeline/build.py` | Builds `public/data.json` from the captions and corrections |
| `pipeline/update.sh` | Twice-weekly job (Wednesdays and Fridays, 6:30 AM): finds new meetings, downloads captions, rebuilds, pushes |
| `pipeline/install-mac.command` | One-time setup of that job on a Mac |
| `public/` | The website Cloudflare serves |

To fix a name: add a line to `corrections.tsv`, run `python3 pipeline/build.py`, and push.
