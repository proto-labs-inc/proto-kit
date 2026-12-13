# Browser annotations in your coding chat

Keep the Proto desktop app open and signed in, with the updated Proto plugin
installed in your coding agent. In your existing chat, ask:

> Read my Proto annotations and implement them.

The plugin reads the active Browser page and discovers pages with pending notes.
If several pages have notes, name the page in your message or let the agent ask
which one to use. The agent checks that the page belongs to its current checkout.
It receives note text, the exact saved URL, an element selector and text, the click
position, Edit or Alternates mode, selected alternate choices, and an element PNG
when one was captured. Old notes and failed captures explicitly have no image.

Edit requests change the selected version, or Original, in place. Alternates
requests create options in the running app for the Browser sidebar. The agent keeps rendered inspection, interaction and captures in the existing
Proto app. It must not open a browser, tab, preview or window in the coding agent
app or a separate browser. It uses only available Proto tools to verify results.
If those tools cannot verify a result or capture required previews, it reports
the missing capability and leaves affected notes pending rather than opening
another browser. The agent then marks only completed notes done. Reading does not
consume notes. Blocked work remains pending. No chat is started or moved into Proto.

The current page and the saved note address are separate. Query and fragment
changes identify a different page for annotations. Some dev servers encode
alternate choices in the URL when reloading; pending notes remain discoverable
under their original saved address.

## Tools and connection

- `get_browser_page`: active Browser URL, title, choices and selected status.
- `list_browser_annotation_pages`: exact URLs with pending notes and active context.
- `read_browser_annotations {url}`: notes, images and authoring instructions.
- `capture_browser_alternate_preview {url, annotationId, projectPath, set, variant}`: Proto selects and captures the current source inside the existing Browser page, saves an immutable app-served PNG, attaches it to the manifest and confirms sidebar loading. Returns a readiness and delivery receipt, never an image for the agent to inspect. Capture Original for a new set.
- `complete_browser_annotations {url, ids}`: complete specified notes, idempotently.

All tools accept an optional `profile` ID. If multiple Proto profiles are registered,
choose explicitly from the reported profile IDs. Never switch to another environment
when the selected profile is unavailable. Local Browser tools work without laptop
linking or a working cloud connection; cloud Proto tools still require normal setup.

The desktop exposes only these annotation capabilities through a bearer-authenticated
loopback connection. Its private descriptors live in `~/.proto/browser-connections/`.
Each profile has a different credential and durable store. Tests or explicitly
isolated environments set `PROTO_BROWSER_CONNECTION_DIR` in both processes to their
own discovery directory. Normal plugin configuration needs no extra MCP server.
The plugin rereads discovery on each call, so desktop restarts need no plugin restart.
A plugin update may require reconnecting tools in the coding agent.

New desktop capabilities require a signed desktop release. Installing plugin source
alone does not add them to an older running desktop app.

Alternate annotations cannot complete with missing or stale Proto capture receipts. Capture failures remain pending with a retry in the sidebar. Proto verifies source identity and delivery; the maker judges visual correctness. This capability requires the updated desktop app and islands plugin, not just the coding-agent plugin.
