# Folio

A minimal writing app: line numbers, Slate/Frost/Dusk themes, a manuscript tree, a story wiki, draft versions, and a Claude co-writer that suggests fixes as you write.

Live at https://cyrka556.github.io/folio

- `index.html` is the whole app (built, self-contained).
- `src/` holds the source. Rebuild with `npm install` then `python3 src/build.py src/welcome.md` and copy `Folio.html` to `index.html`.
- `worker.js` is the Cloudflare Worker (`folio-claude`) that forwards co-writer requests to the Claude API, keeping the API key off the page.

Your writing is stored in your browser. Use Settings → Back up project regularly.
