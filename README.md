# Flipnote

A flipbook messenger. Draw a short animation page by page on a sticky-note pad, add a caption to any page, play it back with flipping pages, and send it to a friend's mailbox.

## Features

- Five ink colours, fine and bold lines, an eraser, undo and clear
- A faint "ghost" of the previous page to help line up drawings
- Add, copy, delete and reorder pages; adjustable playback speed
- Drafts are kept in the browser automatically
- Received flipbooks play on their own, with options to reply or remix

## Running it

It's a single self-contained file: open `index.html` in a browser, or host it on any static host (for example, GitHub Pages).

## About the mailbox

Sending and the mailbox use the shared database of a Claude artifact (`window.claude.use("db")`). Outside Claude that isn't available, so the page shows a note in the mailbox and turns sending off. Drawing and playback still work. To send flipbooks from a standalone deployment, swap the `connect()` and send functions for your own backend (Firebase, Supabase, etc.). The flipbook data is plain JSON with strokes stored as compact base36 point strings.
