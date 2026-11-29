# Choir Practice

A small karaoke-style app (inspired by Melody Mania / UltraStar) for rehearsing your voice part in a choir piece.

## Use it
Open **https://jverhoef86.github.io/choir-practice/** on a PC or an Android phone.

- **Install it as an app:** in Chrome/Edge on a PC, click the install icon in the address bar (or menu → *Install Choir Practice*). On Android, use Chrome's menu → *Add to Home screen* / *Install app*.
- After the first visit it also works offline (the PDF viewer needs one online visit to download).
- Your songs are stored on each device separately (in the browser). Nothing is uploaded, except a sheet-music file you choose to scan.
- On a phone, turn it sideways while singing. If an Android phone has several microphones attached (USB interface or USB mics), each singer can pick one, or the left/right input of a stereo interface.

## Run it locally (for development)
Double-click `start.bat` (needs Node.js), or run `node server.js` and open http://localhost:8321.
The microphone only works on `localhost`/https, so don't open `index.html` directly.
The offline cache is switched off on localhost. When you publish changes, bump `VERSION` in `sw.js`.

## What it does
- **Library**: add songs with a notes file (MusicXML `.musicxml/.xml/.mxl` or MIDI), the PDF score and an optional recording. Everything is stored in the browser (IndexedDB) and nothing is uploaded.
- **Voices**: each part (S/A/T/B, divisi, or any number of parts) becomes a voice you can pick. Piano-style choir scores with 2 staves × 2 voices are split into Soprano/Alto/Tenor/Bass.
- **Singers**: several singers at once, each with a name, colour, voice part and microphone (or the left/right channel of a stereo interface). *Mic sensitivity* (Normal / High / Very high) sets how quiet singing can be and still count; Very high also lets the browser turn a quiet microphone up.
- **Singing**: notes scroll by as bars with lyrics underneath, your pitch is drawn live, hit notes fill up, phrases get "Perfect!/Great!/Good" feedback, and you get a score out of 10 000 (9 000 for the notes, 1 000 line bonus). Pitch is compared regardless of octave.
- **Rehearsal tools**: tempo 40–130% (live), loop a measure range, one measure of count-in, a mixer per voice ("only my part" / "without my part"), the other voices drawn faintly, and the PDF next to the notes.
- **Results**: score, level, % of the notes on pitch, and the weakest measures with a button to loop them. High scores are kept per song.

## PDF or photo only? Scan it
Add a song with just a PDF or a photo of the sheet music and press **Scan the sheet music for notes**.
The file is sent to the scan server in [`scan-server/`](scan-server) (Audiveris on Google Cloud Run), which reads the
notes, rhythms and lyrics and sends back a MusicXML file. Pages without music (title or text pages) are skipped automatically. It takes about a minute per page, plus a minute or two
to wake the server up. Scanning is never perfect: compare the result with the sheet music. You can download the notes
file, fix it in MuseScore and add it back.

Lyrics: when the PDF was made on a computer (Finale, Sibelius, MuseScore…), the words are in the PDF as real text.
The app then takes the words from the PDF itself (exact) and puts them under the notes the scan found, filling in
and correcting what the scan read from the picture. A scanned paper copy (a PDF of photos) only has the scan's reading.

Complex scores (divisi, solos, piano, staves that change from page to page) often come back with each voice split into
pieces, for example one per page. Use **⊕ Combine** next to a singer to tick all the pieces of your part; each piece
shows which measures it covers.

**Costs:** the server is set up to stay inside Google Cloud's free tier. It stops accepting scans when this month's
scan time reaches 500 minutes (at most about two thirds of the free tier), runs at most one small instance that sleeps when unused,
and a budget alert emails at the first cent of real cost. Before every scan the app shows how much free scan time is
used this month. See [`scan-server/README.md`](scan-server/README.md).

You can also convert files yourself: MuseScore Studio (*File → Import PDF*, then export MusicXML), or Audiveris
(offline). CPDL often has MusicXML/MIDI files already.

## Limitations
When a song has both notes and a recording, the app listens to the recording (in your browser, nothing is uploaded)
and lines the notes up with it, so the notes follow its tempo. The tempo is kept steady and only changes where the
recording clearly changes it (a slow-down, a held note); while you sing, the notes follow the recording's playback
exactly. Repeats with 1st/2nd
endings are played. Because scans often misread repeat signs, the app tries the score with and without its repeats and
keeps whichever matches the recording best. Where the notes and the recording really differ (missing or extra bars,
D.C./D.S. jumps, which aren't followed) the sync can drift there; *Timing & sync* says how much of the song fits well.
