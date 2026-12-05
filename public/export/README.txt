Timberlane Meeting Search: JSON export
https://timberlanemeetingsearch.com

Transcripts of Timberlane Regional School District public meetings (School Board,
Budget Committee, joint meetings, public hearings, Deliberative Sessions), free to
use, link to, and republish.

FILES

  /export/meetings.json
      Index of every meeting: id, title, date (YYYY-MM-DD), type, vimeo_url,
      transcript_url, segment and word counts. Also lists meetings that have no
      captions (without_captions) and the date range covered.

  /export/meetings/<id>.json
      One meeting's full transcript. Each segment has:
        start      seconds from the start of the video
        timestamp  the same, as h:mm:ss or m:ss
        url        Vimeo link that opens the video at that moment
        text       what was said

UPDATES
  New meetings are added twice a week (Wednesday and Friday mornings, US Eastern).
  Meeting ids are the Vimeo video ids and never change. Check meetings.json for new
  entries; "version" changes only if the format changes in a way that could break
  existing code.

ACCESS
  Plain static files with CORS enabled (Access-Control-Allow-Origin: *), so you can
  fetch them from a browser or a server. No key or sign-up.

ABOUT THE TEXT
  Transcripts come from the captions on the TRSD.TV Vimeo channel, mostly Vimeo's
  automatic captions. They contain errors, especially with names, and they don't
  identify speakers. The only edits are corrected spellings of names and a few local
  terms, listed in full at https://timberlanemeetingsearch.com/corrections.tsv.
  The video is the official record.

Timberlane Meeting Search is an independent community project, run separately from
Timberlane Regional School District and TRSD.TV.
