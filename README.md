# Choir Practice

A small karaoke-style app (inspired by Melody Mania / UltraStar) for rehearsing your voice part in a choir piece.

## Use it
Open **https://jverhoef86.github.io/choir-practice/** on a PC or an Android phone.

- **Install it as an app:** in Chrome/Edge on a PC, click the install icon in the address bar (or menu → *Install Choir Practice*). On Android, use Chrome's menu → *Add to Home screen* / *Install app*.
- After the first visit it also works offline (the PDF viewer needs one online visit to download).
- Your songs are stored on each device separately (in the browser), and nothing is uploaded.
- On a phone, turn it sideways while singing. If an Android phone has several microphones attached (USB interface or USB mics), each singer can pick one, or the left/right input of a stereo interface.

## Run it locally (for development)
Double-click `start.bat` (needs Node.js), or run `node server.js` and open http://localhost:8321.
The microphone only works on `localhost`/https, so don't open `index.html` directly.
The offline cache is switched off on localhost. When you publish changes, bump `VERSION` in `sw.js`.

## What it does
- **Library**: add songs with a notes file (MusicXML `.musicxml/.xml/.mxl` or MIDI), the PDF score and an optional recording. Everything is stored in the browser (IndexedDB) and nothing is uploaded.
- **Voices**: each part (S/A/T/B, divisi, or any number of parts) becomes a voice you can pick. Piano-style choir scores with 2 staves × 2 voices are split into Soprano/Alto/Tenor/Bass.
- **Singers**: several singers at once, each with a name, colour, voice part and microphone (or the left/right channel of a stereo interface).
- **Singing**: notes scroll by as bars with lyrics underneath, your pitch is drawn live, hit notes fill up, phrases get "Perfect!/Great!/Good" feedback, and you get a score out of 10 000 (9 000 for the notes, 1 000 line bonus). Pitch is compared regardless of octave.
- **Rehearsal tools**: tempo 40–130% (live), loop a measure range, one measure of count-in, a mixer per voice ("only my part" / "without my part"), the other voices drawn faintly, and the PDF next to the notes.
- **Results**: score, level, % of the notes on pitch, and the weakest measures with a button to loop them. High scores are kept per song.

## PDF only?
A PDF is just an image of the score, so it has to be converted once: MuseScore Studio (*File → Import PDF*, then export MusicXML), or Audiveris (offline). CPDL often has MusicXML/MIDI files already.

## Limitations
Repeats/voltas aren't expanded. A recording is synced with one offset and a constant tempo (set the BPM override to match it), so it won't follow rubato.
