# Woven-light design source

A snapshot of the canvas "Shareloom redesign" (20 artboards). The app is a port of it.

- Canvas slug: `d9ec4747-1fd7-4254-af95-9102a5a44a54`
- Version: `1793693598-f55a`
- Public blob URL pattern: `https://d9ec4747-1fd7-4254-af95-9102a5a44a54.frame.claudeusercontent.com/_blob/<id>`

## What's here

- `html/*.dc.html`: the 20 artboards. Build each screen from its file.
- `stylesheet.css`: the canvas's stylesheet, byte for byte.
- `DIGEST.md`: a hand-written digest of the artboards.
- The hero art is in `src/assets/art/`, not here.

The `/_blob/<id>` stylesheet and image links in `html/` are the canvas's own paths. In this repo they
are `stylesheet.css` and `src/assets/art/`.

## The rule

Changes go canvas → re-snapshot → port. Don't edit these files by hand, and don't port a change the
canvas doesn't have yet.

The spec beats the HTML, and the HTML beats `DIGEST.md`. Sections 9 and 10 of
`docs/superpowers/specs/2026-11-03-give-what-you-choose-design.md` list where the app deliberately
differs from the canvas.
