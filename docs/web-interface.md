# Web interface

At `/ui/` (`/` redirects there), on the same REST API and DICOMweb as any other client. Built with
React, [shadcn/ui](https://ui.shadcn.com/) (Radix primitives, Tailwind) and lucide icons; the
viewer is [Cornerstone3D](https://www.cornerstonejs.org/) 5.28.0, its video viewport included.

- **Layout**: a rail down the left side to go places (Studies, Patients, Statistics,
  Transfers for a role with `remote`, Server for an administrator, Settings), a bar along the top
  for the tools (the search, light or dark, a warning when the server doesn't answer), the page
  in between.
- **On a phone**: below 768 pixels the rail lies along the bottom and the study list shows two
  lines a study (who and what, when and how), each with its checkbox; an *Order* button stands in
  for the column headings, and a tap shows the study or the patient over the whole page, closed
  with its cross. Wide tables (another archive's studies, the history, the connections, the roles)
  become cards, dialogs scroll when they are taller than the screen, and notices come at the top.
  A page scrolls whole there, its heading and filters with it, instead of its list alone.
  Below 1280 pixels the list keeps the whole width, and the chosen study or patient opens as a
  sheet over its right side; from 1280 pixels on it sits beside the list.
- **The viewer on a phone**: upright, whose study it is stands at the top and the tools under the
  images: *Series*, *Scroll*, *Window* and the measurement each with its menu, *Views* and
  *Tools* (pan, zoom, magnifier, turn, play, key image). On its side they are one line. The series
  list slides over the images and closes once a series is chosen or with a tap beside it. Two
  viewports go one over the other when the screen is upright, and ⋯ on a viewport opens its menus
  (its plane, its window, remove). A viewport too small for all its texts keeps what the image is
  and where it stands.
- **Touch**: one finger runs the chosen tool; two fingers pinch to zoom and drag to pan. A drag
  across the viewport takes the window through the image's whole range, whatever the size
  of the screen. With a finger
  there is no wheel, so a touch screen starts on the Scroll tool: a drag up or down goes
  through the images. In a 3D view one finger turns it and two zoom. *More*, *Touch gestures*
  lists them. Buttons, menus and fields are larger under a finger, and key names are left out.
- **Studies**: a worklist and, beside it, the chosen study. One row of filters over the table:
  a filter box (`/`), the date, the modality (every DICOM imaging modality), the label (once a
  study has one: the studies with any of those picked), and under More
  filters the sex and the age at the study (0–17, 18–39, 40–64, 65+), each with how many
  studies it holds; The counts follow the other filters: with CT chosen, the sexes count the CT studies.
  More filters stays open while one of them is used. The date opens
  a small panel: today, yesterday, this week, this month and this year, each with its studies
  (clicked again, it lets go), and From
  and To fields, typed (in the browser's day, month, year order, or year first) or picked on a
  small calendar under each (the days with studies dotted). Sortable columns (date first, then patient, study,
  modality, series, images); a study's labels show beside its description. A click on a row
  shows the study in the pane: the patient, its labels, its series as thumbnails (a click opens one), the patient's
  other studies (prior or later), its details, and the actions: open, download (ZIP), and under
  ⋯ copy the Study UID, the patient's studies, download everything of the patient, delete the
  study or the patient. A double click or Enter opens it; ↑ ↓
  move through the list. With no study chosen, on a screen of 1280 pixels or more, the pane
  sums up what the list holds, for the
  dates and filters chosen (patients, studies, series, images, studies by modality, the
  last received). The footer, the same under every paged list, says how much of the list is shown (1–50
  of 1,234 studies), takes 25, 50 (the default), 100 or 200 rows a page, and goes to the
  first, previous, next or last page, a numbered one, or one typed in; ↑ ↓ go on to the next or previous page. The server filters, sorts, counts and pages the list
  (`/ui/api/studies`), so the browser only ever holds one page, however large the archive. Checkboxes download, send, label or delete several
  studies at once (one ZIP from `/tools/create-archive`, one job to another archive), and open
  two of one patient side by side (*Compare*).
- **Patients**: the same list of patients, sorted by name, number of studies or last study from
  the column headings, and beside it the chosen patient's record: their totals and a timeline of
  their studies, two of which open side by side.
- **Statistics**: what the archive is made of, over every study or those a date, a modality, a
  label, a sex or an age choose. Its totals (patients, studies, series, images, bytes stored);
  the patients by sex and the storage by modality, as rings; the studies by modality and by the
  scanner's manufacturer, as bars; the ages at the study, the study years and the images received
  each month, as columns. What the files do not record is counted as such. The server counts it
  all (`/ui/api/statistics`).
- **Labels**: free words on a study to group and find it again (a teaching file, a cohort, a
  follow-up), 1 to 64 letters, digits, `-` and `_`, as the [REST API](rest-api.md) keeps them.
  A role with `write` puts one on from the pane's Add label (the labels in use are offered, or
  a new one typed) or on every study ticked, and takes one off with its ×; anyone who may read
  sees them.
- **Server** (an administrator, or anyone without a login): how the server is doing, asked
  again every two seconds. Its figures (studies, images, bytes stored, deletions in the
  [trash](trash.md), [file checks](integrity.md)); the DIMSE associations open now, each with
  its calling and called AE titles, its address, how long it has been open and what it has
  stored, queried or retrieved so far; the moves from remote archives, running and the last
  five over; the quarantine (files and bytes, when `PACS_QUARANTINE` is set); and the last
  hundred warnings and errors the server logged, each with its time, where it came from, its
  message and its fields (`/ui/api/server`).
- **Transfers** (a role with `remote`): studies that come from other DICOM archives and go to
  them, in three tabs.
  *Bring studies in* searches one of the other archives, tested with a C-ECHO as it is chosen
  (how long it took, or why it failed): patient name and ID (matched from their start), accession
  number, a span of dates, a modality, or the studies of today, the last 7 or the last 30 days in
  one click. The studies already in this archive are marked. Those ticked are brought in, one job
  per patient (with its Patient ID, which an archive that retrieves in Patient Root only needs),
  into this archive or, for an administrator, into a project, de-identified on the way in; an
  account limited to projects brings them into one of its own only. A search belongs to the
  archive it was asked of: choosing another one does not search it.
  *History* lists what was brought in, sent and written back, running or among the latest 100
  over, newest first, a page at a time: when it started, the archive, the project it goes into,
  the studies, the state, the images moved, failed and left, and how long it took. Asked again
  every two seconds while one runs, and the tab counts those running; a running one can be stopped
  (C-CANCEL), and what it moved by then stays; one that failed or stopped can be tried again, into
  the project it was for.
  *Connections* lists the other archives, scanners and workstations, each with its AE title,
  address, whether studies may be sent to it, and whether it answers now (a C-ECHO, with the
  reason when it fails). An administrator (anyone without a login) connects one, changes and
  removes those added there, which the server uses at once with no restart; those of
  `PACS_DIMSE_REMOTES` are shown with a lock and changed in the settings ([DIMSE](dimse.md)).
  Beside them, this server's own AE title, host and port, for the other side to register.
  Studies are sent from the study list, one from its menu or those ticked together (*Send to*),
  as a job; the archive must take studies, and when it does not the answer says so.
- **Lists refresh themselves**: the study list, its counts and its summary are asked again
  every 20 seconds and when the window comes back into focus, so studies that arrive show up
  without a reload.
- **Search**: two, with two jobs. The top bar's (`Ctrl K`, `⌘K` on a Mac) finds a patient or a
  study anywhere in the archive and shows it on the page already open: on the studies, the
  patient's studies or the study itself; on the patients, the patient's record. Each list has
  its own box (`/`) that filters that list as words are typed and never leaves the page.
- **Patients**: laid out as the studies are. A list (latest study first, by name or by number
  of studies, a page at a time from `/ui/api/patients`, each with its modalities and images)
  filtered in the server by words of the name or Patient ID, sex, age (today's), and by their
  studies: modality, date and label, the patients with one study that has all of these; each
  choice says how many patients it would leave. A patient found still shows all of their studies.
  And, in the pane beside it, the chosen patient's record: who they are, their totals
  (studies, series, images, first study, modalities), and a timeline of their studies, newest
  first, each with its series as thumbnails. Tick two studies to compare them: the viewer shows
  each one's largest series side by side, scrolling together. Download everything of the
  patient, or delete them; for a role with `modify`, under ⋯, correct their name, ID, birth
  date or sex, or merge them into another patient found by name or ID, each with an Undo in
  the message that follows ([Modifying and merging patients](patients.md)).
- **Signing in**: when the server asks for a [login](login.md), the interface opens on a
  sign-in page. The session survives a reload and lasts while it is used; the button with the
  user's initials, at the right of the top bar, shows the login and the role, leads to the
  account and signs out. What a role may not do is not offered: no upload without the right
  to write, no deletion without the right to delete. Downloads go through a
  [download token](login.md#links-a-browser-follows-itself).
- **Settings**: at the foot of the rail (along the bottom on a narrow screen), in tabs. *Users*, for an administrator: the list,
  adding one, changing a role, the studies they see ([every one, or only some
  projects'](login.md#rights-per-project)), setting a new password, deactivating, activating and removing.
  *Roles and permissions*: one column a role, one row a permission; who manages users ticks
  what each role permits, adds roles, renames and removes them, and everyone else sees the
  table read-only. *Tools*, for an administrator: the [programs that connect without a
  person](login.md#tools), adding one (its secret is shown once), changing its role, the studies it sees and
  removing it. *Window
  presets*: one's own (a name, the modality it is for or every one, a width and a level), added, changed, put in order and removed,
  which only their owner sees; and the server's defaults, which everyone sees first and who
  manages users keeps (anyone, without a login, when they are the only list). A new server's
  defaults are soft tissue, liver, lung, bone and brain, for a CT. They are listed by modality. *Your account*:
  the login, the role, changing the password, signing out. *About this server*: its version
  and the addresses a viewer or a script connects to. Without a login only the window presets
  and the last of these are there.
- **Light or dark**: one button on the rail, remembered in the browser; the system setting until it is used. The viewer is always dark.
- **Series previews**: a series' middle image, asked for as plain pixels; of an image stored in a
  way the server does not decode (JPEG, JPEG Lossless, JPEG 2000, HTJ2K, RLE) the browser takes
  the frame as stored and decodes it, as the viewer does. One that cannot be read says "No
  preview".
- **Upload**: a dialog with a drop zone, or files and folders dropped anywhere; each file goes
  to `POST /instances` and is counted as new, already stored or skipped.
- **Viewer**: full screen and dark, laid out like a reading workstation. A toolbar of labelled
  tools: window/level with the presets that fit the image on screen (keys 1 to 9 for the first nine):
  its own window; unless it is a CT, whose values are Hounsfield units, the other windows its file
  gives, by their names, and three worked out from the values on screen, as an MR's or a
  radiograph's have no fixed scale (*Auto*, from the 1st to the 99th percentile, *Auto, high
  contrast*, from the 5th to the 95th, and *Full range*); then the server's defaults and one's
  own that are for its modality or for every one. *Save current window* keeps the window shown,
  for that modality unless told otherwise, as one's own, or as a default without a login. Beside it, invert, scroll (a drag through the images; the wheel always does), pan, zoom, a magnifying glass (held over a spot, 1.5 to 8 times with the wheel), measurements
  in one button that takes up the last one chosen, its menu holding them all (length, angle,
  Cobb angle, bidirectional, elliptical and rectangle ROI, pixel value, an arrow with a label
  asked as it is drawn, each with its key) and
  the removal of the selected ones or all, rotate
  and flip, Add view (the active series in the next plane, sagittal then coronal, or the next
  series), Views (up to 2 × 3, 3 planes, scrolling the viewports together: Sync), reference
  lines (with two viewports or more, where the active one's image cuts the others of the same
  frame of reference; on by default, `G` or Lines turns them off), cine, DICOM
  tags, export (PNG of the view, or the DICOM file), full screen. Each viewport has a plane menu
  (as acquired, axial, sagittal, coronal, 3D) and can be removed. A 3D view renders the
  series' volume (CT: bone, muscle and bone, vessels, lung, skin, MIP; MR: default, angio, T2
  brain, MIP); drag to turn it, the wheel or a right drag zooms. On the left, the patient's studies (current, priors and later
  ones) and their series: a click shows one in the active viewport, a drag shows it in any.
  Each viewport has its own text, orientation letters, a centimetre scale, its position in
  the series along the top, and a preset menu. MPR shows the series as a volume, axial,
  sagittal and coronal with crosshairs, and a full-thickness coronal MIP; each view takes a
  thin slice or a MIP slab of 5, 10 or 20 mm. Frames come over WADO-RS as stored and are
  decoded in the browser (JPEG-LS, JPEG, JPEG 2000, HTJ2K, JPEG XL): at most 24 at once, the
  one on screen first and the others outward from it, and one a busy server refuses (429, 503)
  is asked for again. MPR, other planes and 3D need WebGL; the rest
  also renders without it ("Software rendering" under Views, turned on by itself when a
  browser's WebGL draws blank). Keys follow the names: W window, P pan, Z zoom, M magnifier,
  L length, A angle, C Cobb, B bidirectional, E ellipse, ⇧E rectangle, D pixel value (density),
  ⇧A arrow, K key image, R rotate (⇧R left), H and V flip, I invert, 0 reset, N new view, X 3 planes, S sync; `?`
  lists them all.
- **Hanging protocols**: a study opens as the best protocol that fits it lays it out: the
  current study beside its latest prior (the prior's most similar series, scrolling linked),
  two views for CR, DX, MG and RF, the largest series, every series, or MPR. The toolbar lists
  the ones that fit, with previous and next (`,` `.`). "Save this layout as a protocol" keeps
  the arrangement by kind of series (current or prior, modality, description), not by UID, so
  it serves every matching study. Saved protocols are kept by the server, in the index, so
  every browser and everyone using the server shares them; they come first when they fit.
  Opening one series (a thumbnail) shows that series alone.
- **Key images**: K (or Key) marks the image shown as a key image, and K again takes a mark
  off until it is saved; a star says so in the corner. The Key images panel lists the study's,
  each shown with a click, and Save (a role with `write`) makes the new ones a Key Object
  Selection of the study, with what they show if it is typed: the standard object other PACS
  and viewers read as key images ([REST API](rest-api.md)). Those of the study's Key Object
  Selections, from pacs-rs or not, are read when it opens; its key image series opens the
  panel. A saved key image is taken off by deleting its series. Arrows are kept with the
  measurements, not in the Key Object Selection: as such they are the viewer's own.
- **Videos**: a series in an MPEG-2, H.264 or HEVC transfer syntax (an endoscopy, an
  ultrasound clip) opens in a video viewport, told by the transfer syntax its search answer
  gives ([DICOMweb](dicomweb.md#video)); its thumbnail is a video icon. A bar under it plays and
  pauses (Space or Cine), steps a frame (← →), scrubs, shows the time and the frame, sets the
  speed and loops or sweeps (forth, then back). It starts as the file's Cine module says
  (PS3.3 C.7.6.5): the frames between Start Trim and Stop Trim, sweeping when Preferred
  Playback Sequencing is 1; the time is the stream's own. Going back in a sweep is a frame at a
  time, as fast as the browser seeks. A browser that does not decode the coding (MPEG-2 in
  every browser, HEVC in most, H.264 in Playwright's Chromium) shows why instead; so does a
  video the server does not render. Cine of images follows the same module: the rate
  recommended for display, else the Frame Time Vector or Frame Time, else the Cine Rate, else
  15 frames a second, sweeping when the file asks.
- **What is not shown**: structured reports, waveforms (ECG, hemodynamic, electrophysiology,
  respiratory), audio and presentation states are listed among the series with what each is
  and a link to download the file, and never hung; a study of nothing else opens on a viewport
  that says so.
- **PDF documents**: a report, a scanned request or any PDF joins a study from its ⋯ menu,
  Attach PDF… (a role with `write`): the server makes it an Encapsulated PDF instance of the
  study, in a series of its own titled by the file's name ([REST API](rest-api.md)). A file
  that is not a PDF is refused before it is sent. The study's pane lists its documents apart
  from its image series, and in the viewer they show in the series list with a page icon; a
  click opens one in the browser's own PDF viewer, with a Download button. Documents,
  segmentations, reports and key image notes are never hung in a viewport, whatever the
  protocol.
- **Segmentations**: a DICOM Segmentation (SEG) or RT Structure Set (RTSTRUCT) series of the
  study shows in the series list with a shapes icon; a click lays it over the series it was
  drawn on, which comes into the active viewport if no viewport shows it. A SEG's segments are
  filled in their own colors with a solid edge; an RTSTRUCT's regions are drawn as contours,
  whole on their own slice and, in the other planes of MPR, as the lines where the plane cuts
  them. Each follows zoom, pan, rotation and flips, and stack viewports draw them without
  WebGL too. Segments takes them to a panel: each segmentation and each of its segments or
  regions shown or hidden, a fill from 0 to 100 % (the edges stay), × to take one away. A SEG
  is read as its own geometry places it, even where its rows run the other way from its
  images'. Not yet: a SEG stored compressed (said so when one is opened), one drawn on a
  series of another study, and overlapping segments, where the higher number is the one shown.
- **Measurements are kept**: each one is saved with its study as soon as it is drawn, changed
  or removed, and is there again when the study is opened, in any browser. A click or a tap on one,
  or anywhere inside a rectangle or an ellipse, selects it; one on nothing lets go of the
  selection. On a touch screen a measurement is drawn by dragging: a tap starts none. Delete (the key, the button, or on a touch or narrow screen the bar that
  comes up under the image) removes it; Clear removes them all. Both can
  be undone. Escape drops a measurement being drawn, then deselects, then goes back to the
  tool the viewer starts with; it never leaves the viewer, which the arrow at the top left
  does.

The shared protocols are at `/ui/api/protocols`: `GET` lists them (most recently saved first),
`PUT /ui/api/protocols/{id}` keeps one (a JSON object whose `id` is the path's, at most 64 KiB;
at most 1000 protocols), `DELETE` removes one. They are the interface's own documents, stored as
received in the index's `ui_protocols` table.

The window presets are at `/ui/api/window-presets`: `GET` gives `{"defaults": [...], "mine":
[...]}`, each `{"id", "label", "modality", "width", "center"}`, the modality a code such as `CT`,
null for every one. Under `/defaults` and `/mine`, `POST` adds
one (`{"label", "modality", "width", "center"}`: a name of 1 to 64 characters, once in its list for
each modality whatever its case; every modality when it is left out; a width of 1 or more), `PUT /{id}` changes one, `DELETE /{id}` removes one and
`PUT /order` (`{"ids": [...]}`, each of the list once) puts the list in order; at most 50 a
list. Anyone signed in keeps their own; the defaults need the `users` permission. They are
kept in the index's `ui_window_presets` table.

The study list is at `/ui/api/studies`: `q` (words, each found in the patient's name or ID,
the accession number, the description, the referring physician or the date), `from` and `to`
(`YYYYMMDD`, included), `modality` and `sex` (comma-separated; `O` for other), `age` (the age at the study, ranges of
years: `0-17,65-`), `patient` (a
public ID), `sort` (`patient`, `description`, `modality`, `date`, `series`, `images`,
`received`), `order` (`asc`, `desc`), `offset`, `limit` (at most 1000) and `summary=true` (the
whole list's totals and its last received studies). It answers `{"Total", "Studies",
"Summary"?}`; `/ui/api/studies/facets` takes the same filters and gives the choices of each with their
counts, each counted with the others on and itself off.
`/ui/api/statistics` takes them too and says what those studies are made of: `Patients`,
`Studies`, `Series`, `Instances`, `Bytes`; `Sexes` (patients), `Ages`, `Years` and
`Manufacturers` (studies) as `[value, count]` pairs, the value empty for what is not recorded;
`Modalities` (`Studies`, `Instances` and `Bytes` of each) and `Received` (`Instances` and `Bytes`
by month, `YYYY-MM` in UTC). `/ui/api/studies/known?uid=` (Study Instance UIDs, comma-separated,
at most 100) answers those of them that are here.
`/ui/api/patients` lists patients the same way (`q`; `from`, `to`, `modality` and `label`: those
with one study that has them all; `sex`; `age`, today's; `sort`: `name`, `last` or `studies`;
`order`, `offset`, `limit`), and `/ui/api/patients/facets` gives the choices of each filter with
how many patients they would leave. The list gives each patient with its study and image counts, modalities and first and last
study dates.

The jobs are at `/ui/api/jobs` (`offset`, `limit`: 50 unless said, at most 1000), newest first:
`{"Total", "Running", "Jobs"}`, each job as `/jobs/{id}` gives it with `StartedMs` and the
`Project` a retrieval goes into. `/ui/api/connection` gives this server's `AETitle`, its DIMSE
`Port` (null when it does not listen) and whether that port speaks `TLS`. Both need the `remote`
permission.

The measurements are at `/ui/api/annotations/{StudyInstanceUID}`: `GET` returns the study's list
(a JSON array, empty when it has none), `PUT` replaces it (an array of objects, at most 1 MiB; an
empty one removes it), for a study the server has. They are Cornerstone3D annotations, stored as
received in the `ui_annotations` table; deleting the study deletes them.

Without the [login](login.md), whoever reaches it can delete, and change the shared protocols and
the measurements. `PACS_UI=false` turns it off, protocols and measurements included.
