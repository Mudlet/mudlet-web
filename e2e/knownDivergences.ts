// Mudlet spec assertions Mudlet Web deliberately does not satisfy.
//
// Every entry here is a place where matching desktop Mudlet would make this
// client *worse*, not a gap waiting to be closed. They are recorded here rather
// than edited out of the corpus because `src/scripting/lua/specs/` is a verbatim
// mirror of Mudlet's own tests (see its SYNCED.md) — a re-sync must be able to
// overwrite that tree without silently reverting a decision made here.
//
// These are **expected failures**, not skips: busted.spec.ts marks each with
// `test.fail()`, so a run stays green while one keeps failing and turns RED the
// moment one starts passing. That matters — an entry that quietly went stale
// would hide the day Mudlet Web grew the behaviour, or the day upstream rewrote the
// spec to test something else entirely. A guard test also checks every name here
// still matches a live it(), so a rename upstream cannot leave a dead entry
// papering over a real failure.
//
// Adding one is a decision to diverge from Mudlet. Write down *why matching
// would be wrong*, not just what fails — the next person needs to be able to
// disagree with the reasoning, which they cannot do from a symptom.

export interface KnownDivergence {
    /** Full `describe / describe / it` name, exactly as busted reports it. */
    name: string;
    /** Why Mudlet Web does not do this. Shown as the annotation on the expected failure. */
    reason: string;
}

// Specs that need a SECOND profile running beside the one under test, which
// they make by hand: a folder beside getMudletHomeDir(), a saved profile XML
// in its current/ folder, then loadProfile(name) and pumpEvents() while that
// profile runs and closes. Recorded once here because the reason is the same
// for each, whichever subsystem the spec is really about.
const SECOND_PROFILE_FROM_A_FOLDER =
    'The spec builds a second profile on disk — lfs.mkdir() of a folder beside getMudletHomeDir(), a '
    + 'saved profile XML written into its current/ folder — then loadProfile()s it and pumps the event loop '
    + 'while that profile runs and closes. In Mudlet that is fair: a folder holding current/<date>.xml IS a '
    + 'profile, and every profile shares one process and one event loop. Here it meets two walls, and the '
    + 'spec stops at the first. (1) A profile VFS is mounted AT its own directory and cannot reach its '
    + 'siblings — the boundary the "leaves no file or folder of its own behind" and Package "refuses a name '
    + 'that trims down to a step out of the profile" entries already rest on: a profile writing into another '
    + 'profile\'s storage is what the mount exists to prevent, so the mkdir answers "No such file or '
    + 'directory". (2) Even past that, a profile is an app-store record, not a folder (see "lists a profile '
    + 'that is not loaded"), and loadProfile() opens it in a new browser tab: its own page, its own Lua state, '
    + 'its own event loop. Nothing this tab\'s pumpEvents() drives reaches it. Passing would take a script '
    + 'that can write into every other profile, profiles conjured out of folders, and a second profile run '
    + 'inside one page — three things the app never does for a player, built to satisfy a test. ';

// The four teardown specs share one reason; see SECOND_PROFILE_FROM_A_FOLDER.
const TORN_DOWN_REASON =
    SECOND_PROFILE_FROM_A_FOLDER
    + 'These need the second profile only because the self-test profile cannot close or reset itself; what '
    + 'they guard is closeProfile()/resetProfile() queueing the lua_close() of a state whose script is still '
    + 'running a nested event loop. Mudlet Web defers both the same way — closeProfile() of the running '
    + 'profile closes after the calling script returns, and a reset is armed and run later behind a teardown '
    + 'guard (ScriptingEngine.resetProfile) — but a second profile here is another tab, so there is no shared '
    + 'loop for one profile\'s teardown to happen underneath another\'s script.';

export const KNOWN_DIVERGENCES: Record<string, KnownDivergence[]> = {
    AProfileStyleSheetReach: [
        {
            name: 'Application and profile style sheets reach what is inside / reaches a widget by its properties',
            reason:
                'Everything this it() asks of the cascade is implemented (ui/qss/qssCascade.ts over the widget tree '
                + 'in scripting/qssWidgetTree.ts), and every assertion passes but one: '
                + '`QDockWidget[floating="false"] QLabel` reaching the label in a window the spec opened with '
                + 'openUserWindow(name, false, false). On desktop that window is docked on the right (the default '
                + 'docking area) and autoDock=false only stops it docking again once dragged off, so its dock reports '
                + 'floating false. Mudlet Web opens an autoDock=false window floating and locked there '
                + '(WindowManager.open, lockFloating) — its layout has no right-hand dock a script\'s window is put in '
                + 'unasked — and the [floating] property answers what is on screen: true. Reporting "false" for a '
                + 'window the player sees floating would make a sheet written for docked windows restyle a floating '
                + 'one; docking every autoDock=false window would rearrange every existing profile\'s layout. Either '
                + 'is worse than this selector missing.',
        },
    ],
    ConsoleEdges: [
        {
            name: 'Console edges / refuses names it cannot use / a miniconsole or a scroll box named main keeps its name with or without a parent window given',
            reason:
                'Desktop keeps the main console apart from the map of sub-consoles it looks names up in, so a '
                + 'miniconsole or scroll box can be called "main" there (and is then unreachable by most by-name '
                + 'calls, which take "main" to mean the main console). In Mudlet Web "main" is the main console\'s key '
                + 'in every registry a widget lives in — WindowManager\'s elements, overlay hosts and resize '
                + 'observers, the session\'s console map, the parent every overlay names — so a second widget under '
                + 'that name was taken for the main console: it overwrote main\'s element registration and could '
                + 'never be deleted. Giving it its own key would mean renaming the main console\'s key through every '
                + 'one of those, for a name no script can address anyway. createMiniConsole/createScrollBox refuse '
                + '"main" instead (Bridge.lua), with a message, and leave the main console untouched.',
        },
    ],
    Mapper: [
        {
            name: 'Tests saveMap and loadMap / Tests the saveMap argument contract / resolves a relative location against the profile directory',
            reason:
                'The spec asserts saveMap("x.dat") lands in the profile directory AND that io.exists("x.dat") '
                + 'is then false — i.e. that a relative path resolves somewhere the profile is not. That holds in '
                + 'Mudlet because its process working directory is wherever the binary was launched (a build or '
                + 'source tree for a spec run), which is exactly the mistake the spec is guarding against. mudlet '
                + 'has one filesystem and the Lua working directory IS the profile directory, so the relative and '
                + 'absolute paths name the same file and the second assertion cannot hold while the first does. '
                + 'Matching would mean pointing the Lua cwd at the VFS root, which changes where every relative '
                + 'io.*/lfs call in every existing script and package writes — a far worse outcome than a profile-'
                + 'relative default that is, if anything, the friendlier of the two behaviours.',
        },
        {
            name: 'Tests saveMap and loadMap / Tests the saveMap argument contract / resolves a number the same way, Lua having made a name out of it',
            reason:
                'Same divergence as the relative-location spec above, asserted through saveMap(42): the name Lua '
                + 'coerces out of the number is handled identically, so it fails on the same io.exists() check for '
                + 'the same reason.',
        },
        {
            name: 'Tests saveJsonMap and loadJsonMap / Tests the audit of an imported JSON map / reads a custom line with no style or arrow as a plain solid line',
            reason:
                'Everything the spec asks of the IMPORT holds: the line reads back as a solid line with no arrow, '
                + 'and the style and arrow are stored rather than left absent (tests/map/mapLoadAudit.test.ts pins '
                + 'that on the store). What fails is how the spec LOOKS for them — it saves the map as format 19 '
                + 'with saveMap(path, 19) and searches the bytes for the v19 layout (upper-case exit keys, the '
                + 'colour as a list of ints, the style as a string). Mudlet Web writes format 20 only: '
                + 'mudlet-map-binary-reader reads 16-20 but every legacy model\'s write throws, by its author\'s '
                + 'decision, so saveMap accepts the version argument and writes 20 regardless (see the map format '
                + 'version row of docs/settings-divergence.md). Saving for an older Mudlet stays a job for desktop.',
        },
        {
            name: 'Tests closing another profile that opened a map widget / survives the main window being activated again after the close',
            reason:
                SECOND_PROFILE_FROM_A_FOLDER
                + 'What the spec guards is a desktop crash: the main window keeping a pointer to the closed '
                + 'profile\'s command line, to give focus back to when the mapper-script reminder dialog lets go. '
                + 'There is no shared main window here for a closed profile to leave a pointer in — each profile '
                + 'is its own tab, and closing one takes its whole page with it.',
        },
    ],
    GMCP: [
        {
            name: 'Tests that GMCP data decodes as json_to_value decodes it / keeps the previous value when a Lua error is raised while decoding',
            reason:
                'The behaviour is implemented: GMCP is decoded under a protected call (__mudlet_cpcall in '
                + 'Bridge.lua), so an error raised while decoding leaves the previous value and raises no event — '
                + 'tests/scripting/gmcpJsonToValue.test.ts pins it with a decoder that raises. What cannot happen here '
                + 'is the spec\'s way of raising one: a finaliser that throws only once it sees, through '
                + 'debug.getinfo, a C decoder called straight from feedTelnet. On desktop every script entry runs '
                + 'on the one main Lua state, so the GMCP a feedTelnet() call delivers is decoded on the stack of '
                + 'the script that called it. Here each JS→Lua entry runs on a Lua thread of its own (LuaRuntime\'s '
                + 'runChunk), and feedTelnet reaches the decoder through JS, which cannot tell which Lua thread '
                + 'called it — so the decoder\'s stack ends at that entry and feedTelnet is never its caller, the '
                + 'finaliser never raises, and the spec reports "raised" false. Closing it means stitching each '
                + 'entry thread\'s stack onto the thread that called into JS for every debug.getinfo and traceback '
                + 'in the client, tracked through every coroutine resume, which is a change to how every nested '
                + 'callback\'s stack reads rather than to GMCP.',
        },
    ],
    Media: [
        {
            name: 'FFmpeg\'s hardware device types / are named on Linux and Windows, unless already set, so Qt does not try each one when the first sound plays',
            reason:
                'The spec checks that desktop set QT_FFMPEG_DECODING_HW_DEVICE_TYPES and its encoding twin in its own '
                + 'process environment at startup, so Qt Multimedia\'s FFmpeg backend does not probe every hardware '
                + 'decoder when the first sound plays. Nothing here has that backend or that environment: sound is '
                + 'decoded by the browser\'s own media stack, which picks its decoders itself, and a page has no '
                + 'process environment for os.getenv to read (only MUDLET_TEST_MODE is answered, in the busted build). '
                + 'Answering these two names with desktop\'s strings would report a setting that configures nothing.',
        },
    ],
    MXPTags: [
        {
            name: 'Tests the tags MXP handles / Tests what MXP tells the game about the client / answers a VERSION tag with the client name and its version',
            reason:
                'The spec pins the whole answer, CLIENT and all: `<VERSION MXP=1.0 CLIENT=Mudlet '
                + 'VERSION=…>`. This client answers CLIENT=MUDLET-WEB, and that is the one thing in the '
                + 'line it should not borrow. A game reads CLIENT to decide what to send — Discworld and '
                + 'the IRE games branch on it — so the name has to identify the client that will actually '
                + 'render what comes back. This is the same name it gives in TTYPE, in MNES and in GMCP\'s '
                + 'Core.Hello, which is what makes a server\'s logs and its per-client branches agree with '
                + 'each other; answering Mudlet here alone would leave a game told two different things '
                + 'about who it is talking to. Everything else the spec pins about the answer IS matched: '
                + 'the MXP=1.0 protocol version, the unquoted attribute form, the VERSION value, the '
                + 'ESC[1z secure prefix, and the STYLE a game can name and have carried on every answer '
                + 'afterwards (the last spec in this file, which passes). If Mudlet Web ever wants games to '
                + 'treat it as Mudlet proper, that is a decision about every one of those handshakes at '
                + 'once, not about this line.',
        },
    ],
    Miscallaneous: [
        {
            name: 'Tests C++ functions in the Miscallaneous category / Tests the functionality of saveProfile / writes the application-wide settings to Mudlet.ini as well',
            reason:
                'Reads Mudlet.ini beside the profiles folder, above getMudletHomeDir(). Mudlet keeps its '
                + 'application-wide settings in that file; Mudlet Web keeps settings in its app store (in '
                + 'localStorage, outside any profile VFS) and writes no Mudlet.ini at all. Even a written one '
                + 'could not be read here: a profile VFS is mounted AT its own directory and cannot see above it '
                + '(the boundary the "leaves no file or folder of its own behind" entry rests on). What the spec '
                + 'cares about — a setting such as showTabConnectionIndicators surviving a save — holds: '
                + 'setConfig writes it straight to the store, which persists it without a save.',
        },
        {
            name: 'Tests C++ functions in the Miscallaneous category / Tests the functionality of getProfiles / lists a profile that is not loaded',
            reason:
                'The spec mkdir()s a bare folder under the profiles directory and expects getProfiles() to list it. '
                + 'In Mudlet a folder IS a profile, so that is a fair test there. In mudlet a profile is a record in '
                + 'the app store, and its VFS directory is named for the connection id rather than the profile name '
                + '— so a folder someone creates has no name, no address, and nothing to open. Listing it would make '
                + 'getProfiles() report a profile the connection screen does not show and the user cannot open, which '
                + 'inverts what this spec exists to protect (its own comment: such a folder "would be listed as a '
                + 'profile ... by the connection dialog"). Note that getProfiles() DOES list every profile that is '
                + 'not currently open — unloaded profiles are covered; only the folder-without-a-record case is not.',
        },
        {
            name: 'Tests C++ functions in the Miscallaneous category / The Miscallaneous specs clean up after themselves / leaves no file or folder of its own behind',
            reason:
                'The half of this spec that checks the profile itself runs and passes. The other half lists the '
                + 'PARENT of getMudletHomeDir() with lfs.dir(), and a profile VFS is mounted AT its own directory '
                + 'and cannot read above it — the same boundary, for the same reason, as the Package entry below: '
                + 'a profile reaching its siblings is what the mount exists to prevent. This used to pass only by '
                + 'accident: lfs.mkdir() was recursive, so the "lists a profile that is not loaded" spec above '
                + 'quietly created the profiles folder in the in-memory root when it made its scratch folder under '
                + 'it. lfs.mkdir() is now the non-recursive call LuaFileSystem makes (#233), that mkdir fails as '
                + 'it must, and lfs.dir() over the parent answers nil, which the spec\'s `for entry in lfs.dir(...)` '
                + 'calls. There is nothing of a profile\'s own that could be left up there to find.',
        },
        {
            name: 'Tests C++ functions in the Miscallaneous category / Tests the functionality of unzipAsync / survives the profile that asked for it closing before the extraction reports back',
            reason:
                SECOND_PROFILE_FROM_A_FOLDER
                + 'The hazard itself — an extraction reporting back to a profile that has gone — cannot cross '
                + 'profiles here: an unzipAsync() belongs to the runtime of the tab that asked for it, and that '
                + 'tab closing takes the extraction, and anything it would report to, down with it.',
        },
        {
            name: 'Tests C++ functions in the Miscallaneous category / Tests a profile torn down while its script spins the event loop / loads another profile after closeProfile(), then closes',
            reason: TORN_DOWN_REASON,
        },
        {
            name: 'Tests C++ functions in the Miscallaneous category / Tests a profile torn down while its script spins the event loop / loads another profile after resetProfile(), then resets',
            reason: TORN_DOWN_REASON,
        },
        {
            name: 'Tests C++ functions in the Miscallaneous category / Tests a profile torn down while its script spins the event loop / never runs another function for a timer made while its state closed',
            reason:
                TORN_DOWN_REASON
                + ' The hazard this one adds — a __gc finaliser making a timer while lua_close() runs, which then '
                + 'outlives the state it was made in — is guarded here too, within one profile: once LuaRuntime.destroy() '
                + 'has begun, tempTimer() from a finaliser makes no timer, so the timer engine a reset reuses is '
                + 'never handed a callback into the closed state.',
        },
        {
            name: 'Tests C++ functions in the Miscallaneous category / Tests a profile torn down while its script spins the event loop / closes another profile after closeProfile(), then closes',
            reason: TORN_DOWN_REASON,
        },
        {
            name: 'Tests C++ functions in the Miscallaneous category / Tests a profile torn down while its script spins the event loop / closes after resetProfile() then closeProfile()',
            reason: TORN_DOWN_REASON,
        },
        {
            name: 'Tests C++ functions in the Miscallaneous category / Tests a profile torn down while its script spins the event loop / does not reuse an http request id after resetProfile()',
            reason:
                TORN_DOWN_REASON
                + ' What this one adds holds within one profile here: request ids come from a counter kept for '
                + 'the life of the page (HttpService), not of the runtime, so the fresh runtime a resetProfile() '
                + 'builds goes on counting where the old one stopped and a reply still in flight from before the '
                + 'reset never shares an id with a request made after it.',
        },
        {
            name: 'Tests C++ functions in the Miscallaneous category / Tests a profile torn down while its script spins the event loop / puts back the usual escape sequences on resetProfile()',
            reason:
                TORN_DOWN_REASON
                + ' What this one adds holds within one profile here: a reset turns off the delimiters '
                + 'setCustomEscapeDelimiters() set (ScriptingEngine.performReset; '
                + 'tests/scripting/resetCustomEscape.test.ts).',
        },
        ...[
            'keeps the saved variables through resetProfile(), with the values they had',
            'keeps saved lists and nested tables through resetProfile()',
            'keeps a left-out member and a saved table holding a function out through resetProfile()',
        ].map(it => ({
            name: `Tests C++ functions in the Miscallaneous category / Tests a profile torn down while its script spins the event loop / ${it}`,
            reason:
                TORN_DOWN_REASON
                + ' What this one adds holds within one profile here: resetProfile() takes the saved variables '
                + 'out of _G as the reset begins and restores them into the fresh runtime with the values they had '
                + '(ScriptingEngine.performReset; tests/scripting/savedVariableDrift360.test.ts), rather than the '
                + 'values the last debounced profile-data flush happened to capture.',
        })),
    ],
    Networking: [
        {
            name: 'a connection attempt after disconnect() found nothing to disconnect / still reports the attempt failing',
            reason:
                'Needs the refused connection to come back while the spec waits in pumpEvents(). Here a dial is '
                + 'a WebSocket to the telnet proxy, and its open, close and error events are delivered through the '
                + 'browser\'s event loop, which a synchronous busted run is sitting on top of — pumpEvents drives '
                + 'the queues Mudlet Web owns (its timers), not the network, so the attempt neither fails nor '
                + 'connects before the spec gives up. What it guards holds: the flags a Disconnect raises are '
                + 'cleared by the next dial rather than by a disconnection, so the attempt is still reported as '
                + '"Unable to connect" and raises sysDisconnectionEvent — pinned by '
                + 'tests/mud/connectionNotices.test.ts ("still reports an attempt made after a disconnect() that '
                + 'found nothing to end").',
        },
        {
            name: 'MMCP chat with a profile that closes / should hang up its calls when the profile running the server closes',
            reason:
                SECOND_PROFILE_FROM_A_FOLDER
                + 'And past both, the spec needs that profile to auto-start an MMCP chat server and this one to '
                + 'call it — peer-to-peer TCP, listening as well as dialing, which a browser tab can do neither of '
                + '(see the MMCP entry in UNSUPPORTED_AREAS). It is not caught by that entry\'s skip because it '
                + 'is gated on MUDLET_TEST_MODE rather than on the peer fixture, so it runs and fails instead.',
        },
    ],
    Other: [
        {
            name: 'Tests the timer API / Tests the functionality of tempTimer / runs nothing and reports nothing for a timer with no code',
            reason:
                SECOND_PROFILE_FROM_A_FOLDER
                + 'What it pins — a timer whose code is empty runs nothing and reports nothing — is the same here as '
                + 'in this profile; only the second profile it builds to watch that on a fresh console cannot be made.',
        },
        {
            name: 'Tests Other.lua functions / Tests getConfig and setConfig round-trips / round-trips every boolean configuration option',
            reason:
                'Every boolean option round-trips except lazyCaptureGlobals, which setConfig refuses to set true. '
                + 'That is the decision recorded under Trigger below: Mudlet Web always sets matches, multimatches '
                + 'and line up front, which is Mudlet with lazyCaptureGlobals off, so getConfig answers false and '
                + 'a true is refused rather than stored and then not honoured — a script reading the setting back '
                + 'would otherwise be told about a deferral that never happens.',
        },
    ],
    Package: [
        {
            name: 'Tests the functionality of uninstallPackage / frees the compiled scripts of the package\'s trigger, alias, key and button',
            reason:
                'Desktop compiles each item\'s code into a global function named after the item\'s ID (Trigger208, '
                + 'Alias12, Key7, Action3 — TTrigger::compileScript and kin), so an uninstall that forgot to nil them '
                + 'would leak one set per reinstall; the spec first looks those globals up, then checks they are gone. '
                + 'Mudlet Web never puts item code in _G: it compiles an item\'s code from the item itself when it runs, '
                + 'so there is no Trigger<ID> to find before the uninstall, and nothing that could outlive the item '
                + 'after it. Publishing one global per item only so it can be freed again would put thousands of '
                + 'names into every profile\'s _G that a script could collide with or clobber, to reproduce a leak '
                + 'this design cannot have.',
        },
        ...[
            'Tests opening a profile whose script fails as it loads / names the scripts that failed on that profile\'s console, once',
            'Tests opening a profile whose script fails as it loads / names them again after a reset, leaving out those fixed or disabled since',
            'Tests opening a profile whose script fails as it loads / names a package\'s script when a module has the package\'s name too',
            'Tests opening a profile whose script fails as it loads / runs a failing body of a module loaded before the profile\'s scripts only once',
        ].map(name => ({
            name,
            reason:
                SECOND_PROFILE_FROM_A_FOLDER
                + 'The report itself is made here, as desktop words it — the switched-on scripts that failed as the '
                + 'profile loaded or reset are named once on its console (tests/scripting/scriptItemDrift338.test.ts) '
                + '— but for the profile this tab runs; the spec watches it happen on another.',
        })),
        {
            name: 'Tests exporting the profile to a file with saveProfile / says so on the console when the write fails after the call has answered',
            reason:
                'Desktop writes a profile save on a worker thread: saveProfile() answers first, and the spec moves '
                + 'the target folder away before the write lands, then expects the console to report the late '
                + 'failure. Here the XML is built and written before saveProfile() answers, so there is no window '
                + 'between the answer and the write — the spec\'s own setup says so ("the write finished before '
                + 'its folder was moved away") and stops. A failure here is reported synchronously instead, as '
                + 'saveProfile\'s nil and message and the console line the neighbouring specs check. Making the '
                + 'write late just to open that window would make every save slower to land for no gain.',
        },
        {
            name: 'Tests installing an archive whose config.lua will not run / refuses a name that trims down to a step out of the profile',
            reason:
                'The BEHAVIOUR this pins is implemented — an archive called "...mpackage" trims to ".." and is '
                + 'refused, because that name would be the folder holding every profile (see '
                + 'assertPackageNameStaysInProfile). What cannot run here is the spec\'s own instrumentation: it '
                + 'proves nothing was unpacked by listing that folder before and after, with lfs.dir() over the '
                + 'PARENT of getMudletHomeDir(). A profile VFS is mounted AT its own directory and cannot read '
                + 'above it, so lfs.dir() answers nil there and the spec\'s `for entry in lfs.dir(...)` calls it. '
                + 'That boundary is the point of the sandbox rather than an oversight: a profile reaching its '
                + 'siblings is what the mount exists to prevent, and opening it to satisfy a test would hand every '
                + 'script in every profile the run of the others. The refusal itself is covered by a unit test '
                + 'instead (tests/import/packageConfigRename.test.ts), which can assert it directly.',
        },
    ],
    LuaErrorObjects: [
        {
            name: 'Tests reporting errors raised with something other than a string / should report each one with the type of what was raised',
            reason:
                SECOND_PROFILE_FROM_A_FOLDER
                + 'It needs the second profile only to read back an error console with echoing to the main '
                + 'console switched on, which nothing in Lua can do for the profile running the spec. What it '
                + 'guards — an error raised with a table, a boolean, a function or nothing at all is reported '
                + 'with the type of what was raised rather than dropped — is covered in this profile by Other_spec '
                + '"still runs the handlers after one that raises a table, and reports it".',
        },
    ],
    ProfileFocus: [
        'setActiveProfile / tells the profile it leaves and the one it brings forward, and neither when nothing changes',
        'setActiveProfile / switches once when the profile it leaves asks for the same switch again',
    ].map(name => ({
        name,
        reason:
            SECOND_PROFILE_FROM_A_FOLDER
            + 'What the spec guards is sysProfileFocusChangeEvent reaching both profiles of one window as '
            + 'setActiveProfile() moves the front between them. A page cannot bring another browser tab forward, '
            + 'so here setActiveProfile() of the profile this tab runs is answered true with no event, and of a '
            + 'profile open in another tab is answered false with a message while that tab flashes its title '
            + '(ScriptingAPI.setActiveProfile) — there is no second profile in this window for focus to move to.',
    })),
    Regex: [
        {
            name: 'PCRE regex cases with tempRegexTrigger / fixed text a match has to contain / does not take a non-atomic lookbehind for a named group',
            reason:
                'The patterns are (?<*ab)… and (?<*[>]xy)…: a non-atomic positive lookbehind, syntax PCRE2 added in '
                + '10.43. The pcre2-wasm-universal build every trigger, alias and rex pattern compiles with here is '
                + 'PCRE2 10.34, which reads (?< as the start of a named group and refuses the * with "subpattern '
                + 'name expected" — so the triggers never exist, rather than (as the spec guards against on '
                + 'desktop) Mudlet\'s own fixed-text pre-scan mistaking the lookbehind for a group name. Closing '
                + 'it means a newer PCRE2 wasm build: rewriting (?<* to the atomic (?<= would compile, but '
                + 'changes what the pattern matches whenever the lookbehind could backtrack into another '
                + 'alternative, which is the one thing the non-atomic form exists for. Bumping the package also '
                + 'means re-deriving the wasm patch in vite-plugin/pcre2Wasm.ts; this entry turns red the day the '
                + 'bundled engine understands the syntax.',
        },
    ],
    Telnet: (() => {
        // Each of these specs offers a package at a URL nothing serves, checks
        // the offer reached the downloader, and then waits - pumping events for up to three
        // seconds - for the download to fail, so its notice cannot land in a later
        // test. The first two steps pass: the offer reaches the downloader - the
        // raw telnet form, a JSON one numbering its version, and only an offer
        // carrying both a version and a URL, with {"upgrade": false} too when
        // nothing is installed - the "Downloading and installing package" notice
        // is on the main console where getLines() reads it, and a raw telnet
        // offer fills gmcp.Client.GUI as the JSON it stands for. The wait cannot: the download is a fetch, and a fetch settles
        // through the browser's event loop, which the synchronous busted run is
        // sitting on top of. That is the same wall as Networking's HTTP specs
        // (UNSUPPORTED_AREAS below), and the answer is the same: a synchronous XHR
        // just for the test build would test that shim rather than the path a game's
        // offer takes.
        const reason =
            'Needs the package download to finish. It is a fetch, which settles through the browser\'s '
            + 'event loop that a synchronous busted run is sitting on top of - pumpEvents drives the '
            + 'queues mudlet owns, not the network. Everything before the ending is matched here: the '
            + 'offer reaches the downloader (an incomplete one does not), its notice is on the main console, '
            + 'and a raw telnet offer fills gmcp.Client.GUI as JSON would. The failure notice Mudlet posts ("Package download failed from ...") '
            + 'is implemented and is asserted instead by tests/scripting/clientGuiNotices.test.ts.';
        // These serve the package themselves, from a file:// url inside the
        // profile, and need the install to have finished when the offer
        // returns. The file is read straight from the VFS, but the install
        // still settles later: it registers the package only once the VFS
        // flush has landed (ScriptingEngine.handleClientGuiInstall), so a page
        // killed mid-install leaves "not installed" rather than a package on
        // record with its files missing — the f2ce-tools failure that ordering
        // was written for. That flush is IndexedDB, so it resolves through the
        // event loop the busted run is sitting on, as the download above does.
        const servedReason =
            'Needs a Client.GUI install to have finished before the spec looks. Mudlet Web registers a '
            + 'downloaded package only once its files are flushed to the profile VFS, so a page closed mid-install '
            + 'leaves it not installed rather than recorded with its files missing (which is how f2ce-tools lost '
            + 'its bundled databases). That flush is IndexedDB and settles through the browser\'s event loop, which '
            + 'a synchronous busted run is sitting on top of — the same wall as the download entries beside these. '
            + 'Registering before the flush to let a synchronous test see it would bring the half-install back.';
        const served = [
            'Tests the Client.GUI package offer / installs nothing from a Client.GUI download that came back empty',
            'Tests the Client.GUI package offer / installs a Client.GUI package downloaded from a file URL',
            'Tests the Client.GUI package offer / leaves an installed Client.GUI package alone when it is offered at the same version',
            'Tests the Client.GUI package offer / forgets the recorded Client.GUI version once that package is uninstalled',
            'Tests the Client.GUI package offer / upgrades a Client.GUI package after another one was installed',
            'Tests the Client.GUI package offer / announces a Client.GUI package only once it is installed when a save was running',
            'Tests the Client.GUI package offer / records the Client.GUI package that installed, not an offer made while it installed',
            'Tests the Client.GUI package offer / records no version for a Client.GUI download that installed nothing',
            // {"upgrade": false} and true: matched, and asserted instead by
            // tests/scripting/clientGuiUpgrade438.test.ts
            'Tests the Client.GUI package offer / leaves an installed Client.GUI package alone when it is offered at another version with upgrade set to false',
            'Tests the Client.GUI package offer / leaves a Client.GUI package that reinstalled itself alone when it is offered with upgrade set to false',
            'Tests the Client.GUI package offer / leaves an installed Client.GUI package alone when it is offered with upgrade set to the string false',
            'Tests the Client.GUI package offer / upgrades an installed Client.GUI package when it is offered at another version with upgrade set to true',
            // Several offers at once, and offers beside a running save: queued
            // as desktop queues them (ScriptingEngine.startNextGuiInstall), an
            // install held back until the save ends included, and each asserted
            // instead by tests/scripting/clientGuiQueue.test.ts
            'Tests the Client.GUI package offer / installs every Client.GUI package a game offers at once, past one that fails',
            'Tests the Client.GUI package offer / keeps an installed Client.GUI package until its upgrade\'s turn to download comes',
            'Tests the Client.GUI package offer / starts no other Client.GUI download while a save holds back an install',
            'Tests the Client.GUI package offer / upgrades a Client.GUI package once the save running when it was offered ends',
        ].map(name => ({ name, reason: servedReason }));
        return [...served, ...[
            'Tests the Client.GUI package offer / acts on a Client.GUI offer sent as raw telnet rather than JSON (#7704)',
            'Tests the Client.GUI package offer / gives a raw telnet Client.GUI offer to gmcp.Client.GUI as JSON would',
            'Tests the Client.GUI package offer / downloads a Client.GUI package that is not installed when it is offered with upgrade set to false',
            'Tests the Client.GUI package offer / acts on a JSON Client.GUI offer whose version is a number',
            'Tests the Client.GUI package offer / ignores a Client.GUI offer that is missing its version or its URL',
        ].map(name => ({ name, reason }))];
    })(),
    Trigger: (() => {
        // Mudlet leaves `matches`, `multimatches` and `line` out of the globals
        // table until a script reads them (Mudlet/Mudlet's lazyCaptureGlobals,
        // on by default): a metatable on _G builds them on first read, and
        // getmetatable/setmetatable and their debug twins are replaced so that a
        // script handed that metatable switches the deferral off for the
        // session. It exists so that the C++ side does not build Lua tables for
        // the many scripts that never look at them.
        //
        // Mudlet Web sets all three up front on every dispatch, which is Mudlet
        // with the setting switched off — a mode Mudlet supports and keeps under
        // test in the same describe block ("sets matches, multimatches and line
        // up front when switched off", "takes Mudlet's handlers off the globals
        // metatable when switched off", "hands a fire what it is owed when
        // switched off during it" all pass here). Every case in that block that
        // is about what a script SEES — a fire's own tables, empty tables between
        // dispatches, assigning and clearing them, rawset, nested alias and
        // trigger passes, raising scripts, coroutines, setfenv(0), sandboxes,
        // policing metatables, finalisers — passes as well. What is listed here
        // is only the deferral observing itself: rawget() finding the names
        // absent mid-fire, Mudlet's handlers being present on _G's metatable,
        // and the setting's default.
        //
        // Matching it would mean installing handlers on the metatable of _G that
        // every read of a missing global in every package goes through, and
        // wrapping the four metatable accessors to guard them — the machinery
        // Mudlet needed several hundred lines of C++ and this describe block's twenty-odd
        // edge cases to make safe — to save work that here is a handful of
        // table pushes per fire. If profiling ever says those pushes matter,
        // this is the place to revisit, and these entries turn red the day it
        // is done.
        const reason =
            'Observes Mudlet\'s lazy capture globals (the lazyCaptureGlobals setting, on by default there): '
            + 'matches/multimatches/line left out of _G until read, via handlers on _G\'s metatable and '
            + 'guarded getmetatable/setmetatable. mudlet sets them up front on every dispatch, which is Mudlet '
            + 'with that setting off — a mode Mudlet supports and tests in the same block, and those cases pass '
            + 'here, as does every case about what a script sees. Only the deferral observing itself (rawget '
            + 'finding a name absent mid-fire, Mudlet\'s handlers on the metatable, the setting\'s default) '
            + 'fails. Matching it means a metatable on _G that every missing-global read in every package goes '
            + 'through, plus guarded metatable accessors, to save a few table pushes per fire. '
            + 'getConfig("lazyCaptureGlobals") answers false, and setConfig refuses true rather than claim it.';
        const lazy = 'Trigger processing / capture globals a script may never read / ';
        return [
            ...[
                'leaves them out of the globals table until a script reads them',
                'refuses a write through a userdata handed its metatable',
                'a metatable the globals table is given and then changed / still leaves them out when the metatable is only copied',
                'the handlers once the metatable is handed out / come off the globals metatable at the next line',
                'the lazyCaptureGlobals setting / is on by default',
                'the lazyCaptureGlobals setting / leaves them out again once switched back on',
                // Mudlet's own Lua carries a write barrier (MUDLET_LUA_WATCH) the
                // deferral leans on to know an empty `matches` was left alone
                // between dispatches; these read its state off rearmLazyGlobals(),
                // which with the deferral off answers a lone false, as desktop's
                // does with the setting off
                'leaves the checks to the write barrier of Mudlet\'s own Lua',
                'hands a script the empty matches after the collector cleared it from a weak registry',
                'hands a script its captures after the collector cleared __index from a weak globals metatable',
            ].map(name => ({ name: lazy + name, reason })),
            // The same cases as their "(built up front)" twins, which pass, run a
            // second time with the deferral re-armed — and they assert that it
            // is, which with no deferral to arm they cannot
            ...[
                'keeps a regex fire\'s groups in order, unset and empty ones as empty strings',
                'keeps every match of a match-all regex in order',
                'hands a substring, start-of-line or exact-match fire its pattern',
                'hands a colour fire the text of the run',
                'hands a filter child the capture of its parent',
                'hands a multiline fire the groups of each line',
                'hands a multiline filter\'s script its groups, and its children the groups after',
                'keeps its own captures across a nested pass in its script',
            ].map(name => ({
                name: 'Trigger processing / the captures a fire hands its script / ' + name + ' (read on demand)',
                reason,
            })),
            ...[
                'leaves the pinned filters alone when a trigger creates another trigger',
                // the same, through triggers.unfilterableEpoch: how often a line in
                // flight was made to drop its prefiltered candidate list
                'drops a line\'s candidate list for a trigger its own match held open only on a line that fed it',
            ].map(name => ({
                name: 'Trigger processing / triggers ruled out from a copy of their pattern / ' + name,
                reason:
                    'Reads getProfileStats().triggers.rootFilterEpoch or unfilterableEpoch, test-mode-only '
                    + 'counters of how often TriggerUnit invalidated the per-pass copies of its root triggers\' bigram '
                    + 'prefilters, or a line\'s list of candidates they left — the '
                    + 'summaries Mudlet uses to rule a trigger out of a line without running its pattern. mudlet '
                    + 'has no such prefilter (TriggerEngine runs each active pattern), so there are no pinned '
                    + 'copies to invalidate and no epoch to count; reporting one would be a number that measures '
                    + 'nothing. What the spec cares about for scripts — which triggers fire on a line when one '
                    + 'creates another mid-pass — is covered by the "triggers created while a line is being '
                    + 'processed" block, which passes. The sibling prefilter probes in TriggerFlood_spec '
                    + '(prescanWorkers) find the field absent and pend themselves; this one has no such gate '
                    + 'beyond MUDLET_TEST_MODE, which the busted build sets.',
            })),
        ];
    })(),
};

/** The recorded divergence for one it(), or undefined when it is expected to pass. */
export function knownDivergence(spec: string, name: string): KnownDivergence | undefined {
    return KNOWN_DIVERGENCES[spec]?.find(d => d.name === name);
}

/**
 * Whole areas of the corpus that can never run here, as opposed to the
 * individual assertions above.
 *
 * These do not *fail* — the specs detect their own missing fixture and call
 * `pending()`, so they skip. That makes them indistinguishable, from a count,
 * from the skips that are merely unconfigured: "no HTTP fixture server" is a gap
 * in our harness worth closing, while "no peer-to-peer TCP" is a fact about
 * browsers. Recording them here is what tells the two apart, so nobody spends a
 * day trying to light up a section that cannot be lit.
 *
 * `pendingReason` is a substring of the skip message the corpus actually emits
 * today. A guard in busted.spec.ts asserts each one still matches at least one
 * pending test — if upstream rewrites the gate, or Mudlet Web somehow grows the
 * feature, the marker stops matching and the entry gets revisited rather than
 * quietly describing a world that no longer exists.
 *
 * Not listed, because they are implemented rather than absent: the IRC *actions*
 * (openIRC/sendIrc/restartIrc) refuse with Mudlet's own "no client" answers and
 * their specs pass, and the IRC *settings* are ordinary profile data that
 * round-trips. Discord is likewise only half-absent — the API now answers every
 * gated call with Mudlet's "Discord API is not available" denial, which is what
 * the Networking_spec contract block asserts, and that block passes. Only the
 * presence traffic itself, below, is out of reach.
 */
export interface UnsupportedArea {
    /** Human name for the capability. */
    area: string;
    /** Spec whose pending tests this covers. */
    spec: string;
    /** Substring of the pending message that identifies a skip as this area's. */
    pendingReason: string;
    /** Roughly how many tests this accounts for, as of the last review. */
    approxTests: number;
    reason: string;
}

export const UNSUPPORTED_AREAS: UnsupportedArea[] = [
    {
        area: 'Discord Rich Presence (the IPC traffic)',
        spec: 'Discord',
        pendingReason: 'MUDLET_TEST_DISCORD_CAPTURE_FILE is not set',
        approxTests: 49,
        reason:
            'Rich presence is delivered over a local IPC socket to the Discord desktop app — a named pipe on '
            + 'Windows, a unix socket elsewhere. A browser tab can open neither, and no web API substitutes: '
            + 'Discord exposes no browser-reachable endpoint for presence. So the whole spec, which asserts '
            + 'against frames captured from a fake Discord IPC server, has nothing to talk to and never will. '
            + 'What IS reachable is the API contract that sits in front of it, and that part is implemented: '
            + 'every gated function answers (nil, "Discord API is not available"), the same denial Mudlet gives '
            + 'when discord-rpc fails to load, and Networking_spec asserts it.',
    },
    {
        area: 'HTTP requests that wait for their own response',
        spec: 'Networking',
        pendingReason: 'MUDLET_TEST_HTTP_PORT is not set',
        approxTests: 21,
        reason:
            'These skip for a reason that reads as fixable and is not: starting the fixture server does not '
            + 'unblock them. A spec issues a request and then waits for the event reporting it, but the whole '
            + 'busted run is one synchronous call sitting on top of the browser event loop — so the fetch can '
            + 'never settle while the spec waits, and the event never arrives. The pump that stands in for the '
            + 'event loop drives the queues mudlet owns (its timers, its replay scheduler, its unzip); a network '
            + 'round-trip is not one of them. It was tried: a fixture server, mounted same-origin on the dev '
            + 'server so even Set-Cookie would have been readable, changed nothing. Making them run needs a '
            + 'second, synchronous transport (XMLHttpRequest with async=false) — and then the specs would '
            + 'exercise that transport rather than the fetch path every real caller takes, which is not testing '
            + 'mudlet but a shim written to satisfy the tests. What these specs would have checked — the response '
            + 'record on each event, and a nil upload body when a file is given — is covered instead by '
            + 'tests/scripting/httpResponseRecord.test.ts and httpFileUpload.test.ts, against the real path.',
    },
    {
        area: 'MMCP (MudMaster Chat Protocol)',
        spec: 'Networking',
        pendingReason: 'MMCP peer fixture not running',
        approxTests: 44,
        reason:
            'MMCP is peer-to-peer chat between clients over direct TCP: each client both dials others and '
            + 'LISTENS on a port of its own. A browser tab cannot open a raw TCP socket, and certainly cannot '
            + 'accept an inbound connection — the proxy that carries the game connection is a tunnel to one '
            + 'known host, not a way to be dialed. Starting the peer fixture would not help: the specs would '
            + 'stop skipping and start failing. mudlet binds mmcp.* as stubs that report an empty peer list (the '
            + 'true state of a client nobody can reach) and sets mudlet.supports.mmcp = false so feature-testing '
            + 'scripts route around it.',
    },
];

/**
 * Divergences no spec in the corpus exercises, so neither list above can hold
 * them (both are checked against live spec output). Recorded so the decision
 * sits with the others, and so nobody re-files it as a bug.
 */
export interface PlatformDivergence {
    /** The Lua surface that behaves differently. */
    api: string;
    /** What a script sees on each client. */
    behaviour: string;
    /** Why Mudlet Web does not match. */
    reason: string;
    /** Where it was reported. */
    issue: string;
}

export const PLATFORM_DIVERGENCES: PlatformDivergence[] = [
    {
        api: 'files written in sysExitEvent on a profile linked to a local folder',
        behaviour:
            'Desktop: a file a sysExitEvent handler writes as Mudlet closes is on disk afterwards. Mudlet Web: '
            + 'the same on an ordinary (IndexedDB) profile; on a profile linked to a folder on disk, a write made '
            + 'as the tab closes or reloads can be lost. Writes made while playing reach the folder as before.',
        reason:
            'The folder link goes through the File System Access API, which has no synchronous write: every '
            + 'write opens a writable stream and closes it over several turns of the event loop, and a page that '
            + 'is closing gets none. IndexedDB can be told to finish on its own (the profile VFS commits each '
            + 'write\'s transaction explicitly, so the database completes it after the page is gone), and that is '
            + 'what closes the gap for the default storage; the File System Access API offers no equivalent. '
            + 'Holding the tab open until the writes land would take a "Leave site?" prompt on every close. '
            + 'Pinned for IndexedDB by tests/scripting/vfsUnloadCommit438.test.ts.',
        issue: '#438',
    },
    {
        api: 'trigger and alias regex: PCRE2 10.34 in 16-bit mode',
        behaviour:
            'Desktop matches with PCRE2 10.39 over UTF-8; Mudlet Web with 10.34 over UTF-16. So: letters '
            + 'added in Unicode 13 (Yezidi, U+10E80…) are not \\p{L} or \\w here, and \\p{Yezidi} does not compile; '
            + '\\K inside a lookaround (^KL a(?=b\\K)) compiles and fires here where desktop (10.38+) rejects the '
            + 'pattern; and \\C matches one UTF-16 code unit here (é) where desktop matches one byte (<C3>). '
            + 'Everything else the #361 comparison covered matches.',
        reason:
            'These are properties of the PCRE2 build itself: its Unicode tables, its compile rules and its '
            + 'code-unit width. pcre2-wasm-universal is the only WebAssembly PCRE2 there is and ships 10.34 as '
            + 'the 16-bit library; its wasm is also byte-patched at build time (vite-plugin/pcre2Wasm.ts), so a '
            + 'newer one is a rebuild of the library, not a version bump. Rewriting patterns to imitate a newer '
            + 'release (rejecting \\K in lookarounds, say) would need a PCRE pattern parser in front of PCRE and '
            + 'still could not supply the newer Unicode tables. Pinned by tests/triggers/regexDrift361.test.ts.',
        issue: '#361',
    },
    {
        api: 'trigger and alias regex: match limit',
        behaviour:
            'Desktop compiles trigger and alias patterns with PCRE2\'s default match limit (10 000 000) and runs '
            + 'them through the JIT. Mudlet Web caps them at 500 000 steps (ENGINE_MATCH_LIMIT in '
            + 'src/mud/triggers/pcre/Pcre2.ts). A pattern that needs between the two to decide a line matches on '
            + 'desktop and counts as no match here, silently on both clients (TTrigger::match_perl treats a match '
            + 'error as no match). Ordinary patterns need a few tens of thousands of steps even on a 20 kB line, '
            + 'so in practice only nested-quantifier patterns like ^(\\w+\\s?)+$ reach the limit, and those fail '
            + 'on such lines on both clients anyway. Lua rex keeps the library default.',
        reason:
            'The wasm build has no JIT (sljit has no WebAssembly backend) and its interpreter takes about 50 ns '
            + 'a step, so 10 000 000 steps froze the page for one to several seconds per line, for a pattern that '
            + 'then failed anyway (#435). 500 000 gives up in tens of milliseconds. Matching the default would '
            + 'bring the freeze back; running matching off the main thread would not shorten it, only hide it. '
            + 'Pinned by tests/triggers/pcreLeadingDotPlus.test.ts.',
        issue: '#435',
    },
    {
        api: 'order of lines, GMCP, input and timers within one large network read',
        behaviour:
            'Desktop reads the socket in large chunks and processes each read in full '
            + 'before typed input or a timer can run; GMCP and telnet negotiation in a read are handled before '
            + 'its text lines. Mudlet Web processes a read of more than 32 lines in slices of 32 lines, handing '
            + 'the page back to input and timers once a slice has run for 12 ms, and handles GMCP before the '
            + 'lines of its own slice rather than of the whole read. Nothing is reordered: lines, prompts, GMCP '
            + 'and sends keep their order, and a slice boundary is always between whole lines.',
        reason:
            'A browser tab is single-threaded, so processing a 5 000-line flood in one go blocked typing, '
            + 'timers and rendering for seconds where desktop stays responsive (#435). Read boundaries already '
            + 'differ from desktop\'s (the proxy and the WebSocket frame the stream their own way), so scripts '
            + 'cannot depend on them on either client; slicing only adds more of them. Pinned by '
            + 'tests/mud/connection/inboundSlices.test.ts.',
        issue: '#435',
    },
    {
        api: 'postHTTP / putHTTP / deleteHTTP / customHTTP answered by a redirect',
        behaviour:
            'Desktop: a 301/302/303 is followed with a GET and finishes as sysGetHttpDone; a 307/308 repeats '
            + 'the verb and finishes as that verb\'s event. Mudlet Web: any redirected request finishes as '
            + 'sysGetHttpDone with the final url, so a 307/308 reports sysGetHttpDone where desktop reports '
            + 'the verb\'s event; and a PUT (with its body), DELETE or custom verb answered by a 301/302 is '
            + 're-sent with its own method, so the server sees that verb, not desktop\'s GET. A POST is '
            + 'followed with a GET as on desktop.',
        reason:
            'Redirects are followed under the Fetch standard - by the browser for a direct request, by the '
            + 'proxy\'s own fetch for a proxied one - which keeps every verb but POST on a 301/302 and hides '
            + 'the redirect\'s status from script (redirect: "manual" in a browser answers an opaque response '
            + 'with neither status nor Location), so neither the follow-up\'s method nor which status was '
            + 'followed can be chosen or known. The event is picked for the 301/302/303 that answer nearly '
            + 'every redirected POST/PUT/DELETE. Following redirects by hand in the proxy would close the gap '
            + 'for proxied requests only, at the cost of the proxy fetching Location urls itself. Pinned by '
            + 'tests/scripting/httpRedirectParity.test.ts.',
        issue: '#349',
    },
    {
        api: 'os.clock()',
        behaviour:
            'Desktop: CPU time the whole process has used — stands still while idle (0.0 across an idle 1.5s '
            + 'tempTimer), advances for rendering and network work too. Mudlet Web: main-thread time in the '
            + 'tasks that read the clock — also stands still while idle and measures a benchmark inside one '
            + 'call the same, but misses work in tasks that never read it and starts near 0.',
        reason:
            'Desktop runs stock Lua 5.1, whose os.clock() is C clock(). A page has no CPU-time clock at all '
            + "(performance.now() is wall time, and emscripten's clock() is wall time since start, which is "
            + 'what os.clock used to report). The approximation counts main-thread '
            + 'time in the tasks that read the clock: the first reading in a task opens a segment and a '
            + 'microtask closes it once the synchronous Lua call has unwound. So idle time never counts and a '
            + 'benchmark inside one call measures as on desktop, but work in tasks that never read the clock '
            + '(rendering, other JS, Lua that ran without calling os.clock) is missing, and the value starts '
            + 'near 0 rather than at the CPU time the process had already used. Pinned by '
            + 'tests/scripting/textTimeUtilityParity.test.ts.',
        issue: '#294',
    },
    {
        api: 'string→number coercion of "0x"',
        behaviour: 'Desktop: "0x" + 1 raises (not a number). Mudlet Web: "0x" + 1 is 1.',
        reason:
            'Lua 5.1 parses a numeric string with strtod and, on a trailing "x", strtoul(s, 16). glibc stops '
            + "that strtoul after the \"0\" when no hex digit follows, so \"0x\" is not a number on desktop; the "
            + 'wasm Lua is built against musl, which consumes the bare prefix and yields 0. tonumber() is '
            + 'wrapped in Lua to answer nil as desktop does (#308), but the same C parse also runs for arithmetic '
            + 'coercion ("0x" + 1) and string.format("%d", "0x"), inside the VM where Lua cannot reach. Fixing '
            + 'those means patching luaO_str2d in the wasm build of wasmoon-lua5.1; a script would have to do '
            + 'arithmetic on a bare "0x" string to notice. Pinned by tests/scripting/textTimeUtilityParity.test.ts.',
        issue: '#294',
    },
    {
        api: 'string.dump / loadstring of precompiled chunks',
        behaviour:
            'Bytecode dumped by desktop Mudlet fails to load here with "binary string: bad header in '
            + 'precompiled chunk", and bytecode dumped here fails the same way on desktop. Source code, and '
            + 'string.dump/loadstring round-trips within one client, are unaffected.',
        reason:
            'A Lua 5.1 chunk header records the sizes of the C types the VM was built with, and lundump '
            + 'refuses any chunk whose header differs from its own. The WebAssembly Lua is a wasm32 build, '
            + 'so sizeof(size_t) is 4 where desktop\'s 64-bit build has 8 (header bytes `04 04 04 08 00` '
            + 'against `04 08 04 08 00`), and every string length inside the chunk is a size_t of that width. '
            + 'Closing it would mean transcoding chunks between the two layouts inside load/loadstring/'
            + 'loadfile/dofile/require AND emitting the 64-bit layout from string.dump, all for the rare .luac '
            + 'file or dumped function moved between clients. Lua 5.1 bytecode is also unverified (a malformed '
            + 'chunk can corrupt the VM), so widening what the loader accepts is not worth it for that.',
        issue: '#296',
    },
    {
        api: 'getModulePath on a module that came in with an imported desktop profile',
        behaviour:
            'Desktop answers with the <filepath> the profile recorded (e.g. C:/Users/me/modB.xml). Mudlet Web '
            + 'answers with the copy of that XML the import placed inside the profile\'s VFS '
            + '(/profiles/<id>/modB/modB.xml, or wherever the imported tree already held it). The module is '
            + 'otherwise a module on both: getModules lists it, getPackages does not, and its priority and '
            + 'sync flag carry over.',
        reason:
            'The recorded path is on the original machine\'s disk, which a browser cannot open; the module '
            + 'reloads from, and syncs to, the VFS copy. Reporting the old path would hand scripts a file that '
            + 'installModule/reinstall cannot read.',
        issue: '#279',
    },
    {
        api: 'string.sub / string.byte with a position of 2^31 or more',
        behaviour:
            'Desktop: ("abcdef"):sub(3, 2^33) is "cdef", ("abcdef"):sub(2^31) is "", and ("abc"):byte(1, 2^31) '
            + 'returns 97 98 99. Mudlet Web: "", the whole string, and nothing — the position narrows to INT_MIN '
            + 'before the C code sees it. Every position inside the 32-bit range, negative ones included, '
            + 'behaves exactly as on desktop.',
        reason:
            'This client runs Lua 5.1 compiled to wasm32, where lua_Integer is 32 bits; desktop builds it for a '
            + '64-bit host. The wasm cannot be rebuilt from here, so the only fix is a Lua wrapper in front of '
            + 'each function — and it was written and measured: it made both of these, among the hottest '
            + 'functions any script calls, about five times slower on every call (sub ~36ns -> ~190ns), to '
            + 'correct positions no real script uses, since a string two billion bytes long cannot exist in the '
            + 'first place. string.format, tonumber and table.insert — where the large values are real (gold, '
            + 'XP, epoch milliseconds) or the narrowing froze the tab — ARE corrected, by '
            + 'src/scripting/lua/WideIntegers.lua; tests/scripting/wideIntegers.test.ts pins those and this '
            + 'decision.',
        issue: '#275',
    },
    {
        api: 'registerAnonymousEventHandler during a dispatch of the same event',
        behaviour:
            'A handler registered while its event is being dispatched (directly, or from a nested event) runs '
            + 'in that same dispatch on desktop, which walks Other.lua\'s live handler table with pairs(). Mudlet '
            + 'Web snapshots each handler list before calling into it, so the new handler first runs on the next '
            + 'raise of the event. Killing a handler mid-dispatch behaves the same on both.',
        reason:
            'The snapshot (the dispatchEventToFunctions override in LuaRuntime\'s mudlet-lua-overrides) guards '
            + 'the EleUI2 GitUpdater regression: a package installed from a sysDownloadDone handler registers its '
            + 'own sysDownloadDone handler from sysInstallPackage, and a live walk hands it the very download that '
            + 'installed it, which it takes for a finished update and uninstalls the package. Desktop is safe '
            + 'from that only because Host::installPackage raises sysInstall/sysInstallPackage from a '
            + 'QTimer::singleShot(0), after the dispatch that asked for the install has finished, whereas '
            + 'ScriptingEngine.notifyPackageInstalled raises them synchronously. Dropping the snapshot needs the '
            + 'install events (sysInstall, sysInstallPackage, sysLuaInstallModule, sysSyncInstallModule) deferred '
            + 'the same way first, which reorders the profile-open bootstrap, held self-removals and UI installs.',
        issue: '#282',
    },
    {
        api: 'CSI n C (cursor forward) on the default background — getFgColor / getTextFormat',
        behaviour:
            'Both clients turn `ESC[nC` into n spaces painted with the foreground set to the background. When '
            + 'the background is the profile default, desktop resolves that to the profile\'s background colour '
            + '(getFgColor on the gap reports 0,0,0 on a stock profile, and an underline or strike-out in force '
            + 'is invisible across it); Mudlet Web leaves the foreground default (getFgColor reports the profile '
            + 'foreground, and the decoration shows). With any explicit background the two agree.',
        reason:
            'Desktop resolves colours to RGB as it decodes, from the Host. Mudlet Web\'s ANSI and MXP parsers '
            + 'keep a default colour as "default" so a later change of the profile colours repaints old output, '
            + 'and they run with no access to the profile — there is no colour value that means "the default '
            + 'background" to give the foreground. The gap is spaces, so only a decoration drawn through it and '
            + 'a script reading its colour back can tell.',
        issue: '#272',
    },
    {
        api: 'getLabelSizeHint, and Geyser.Label adjustSize / autoWidth / autoHeight built on it',
        behaviour:
            'Both clients size the hint the same way: the label\'s contents laid out unwrapped, with no '
            + 'document margin, plus the stylesheet\'s margin, border and padding, whatever box the label has '
            + 'now. The pixel values still differ by font: desktop under the PTB reported 62x13 for an 8pt '
            + '"Hello world" and 11x22 for an empty label, and the browser answers with what its own font '
            + 'measures (an empty label is a zero-width line of the label font).',
        reason:
            'The hint is a text measurement, and the two clients rasterise text with different engines and '
            + 'usually different fonts (Qt\'s font database against the browser\'s CSS font stack), so there '
            + 'is no shared number to match. The shape of the answer is what scripts rely on, and that is '
            + 'matched.',
        issue: '#283',
    },
    {
        api: 'Docked Geyser.UserWindow / openUserWindow: the size a new dock gets',
        behaviour:
            'Both clients lay a docked window out before openUserWindow returns, so getUserWindowSize, '
            + 'getMainWindowSize, getWindowGeometry and sysWindowResizeEvent already reflect the dock on the '
            + 'next line. The size of the dock differs: desktop gave a new right dock its minimum width (49 '
            + 'pixels in the report), Mudlet Web gives it the width of that side\'s dock area (300 pixels '
            + 'unless the player has dragged it), shared by every panel docked on that side.',
        reason:
            'The dock area is Mudlet Web\'s own layout, one resizable extent per side that the player sets and '
            + 'the profile remembers, not a Qt QDockWidget negotiating its size hint. Opening every new dock '
            + 'at a sliver would not make a script more portable (the width is still the player\'s to change '
            + 'on both clients) and would leave each new panel unusable until dragged open.',
        issue: '#283',
    },
    {
        api: 'debug.traceback / debug.getinfo, tail-called',
        behaviour:
            'A function that ends in `return debug.traceback(msg)` (or `return debug.getinfo(1)`) gets a '
            + '"(tail call): ?" frame at level 1 here where desktop shows that function\'s own line. Every other '
            + 'level, and every call that is not a tail call, matches.',
        reason:
            'These are Lua functions here (Bridge.lua), so they can present Mudlet Web\'s own Lua as C frames. A '
            + 'tail call to a Lua function replaces the caller\'s frame and Lua 5.1 keeps only a placeholder for '
            + 'it, so its line is gone before the override runs; desktop\'s C functions never replace a frame. '
            + 'Matching would mean writing them as C functions against the raw stack, for one cosmetic line.',
        issue: '#276',
    },
    {
        api: 'runtime errors inside Mudlet Web\'s own Lua',
        behaviour:
            'An error the Lua VM or a stock C function raises from inside Mudlet Web\'s own Lua - e.g. '
            + 'utf8.len({}), which fails inside string.len - is prefixed "[C]:<line>:", where desktop prefixes the '
            + 'calling script line (luaL_argerror) or nothing. Errors that code raises deliberately are '
            + 'positioned as desktop positions them.',
        reason:
            'Desktop\'s io/lfs/utf8/rex/yajl/luasql/lpeg and API are C; here they are Lua compiled under the chunk '
            + 'name "=[C]". Deliberate raises go through an error() that positions the way lua_error / luaL_error '
            + 'do, but an error raised by the VM itself, or by a stock C function such code calls, takes the '
            + 'position of the Lua frame that called it, and nothing sits between there and the script\'s pcall '
            + 'to rewrite it. Closing it means validating every argument up front in every shim.',
        issue: '#276',
    },
    {
        api: 'loadProfile(name)',
        behaviour:
            'Opens the profile in a new browser tab. Desktop opens every profile a script asks for; here the '
            + 'browser allows one new tab per user gesture, so the second loadProfile() in one alias, and any '
            + 'loadProfile() from a trigger, timer or event handler, answers nil plus "the browser blocked the new '
            + 'tab". That refusal also leaves a line in the main console with an "Open profile <name>" link, '
            + 'which opens the profile when clicked.',
        reason:
            'Each profile lives in its own browser tab, and a page may only open a tab while handling a click or '
            + 'key press - once per gesture, and never from code the game\'s output started. No page can lift '
            + 'that, so the link turns the refused call into one click instead of a silent failure.',
        issue: '#453',
    },
    {
        api: 'setActiveProfile(name)',
        behaviour:
            'For a profile open in another browser tab it answers false plus "is open in another browser tab, '
            + 'which a page cannot bring to the front", where desktop switches to it and answers true; the other '
            + 'tab flashes its title until the user switches to it, and sysProfileFocusChangeEvent fires when '
            + 'they do. For this tab\'s own profile it asks for window focus and answers true.',
        reason:
            'Each profile lives in its own browser tab, and browsers only let the user switch tabs - a page '
            + 'cannot focus another tab. Answering true would tell a "jump to the profile that needs attention" '
            + 'script it had worked when nothing moved. The refusals (empty name, no such profile, not loaded) '
            + 'match.',
        issue: '#453',
    },
    {
        api: 'raiseGlobalEvent(name, ...)',
        behaviour:
            'Other profiles\' handlers run a task later, not during the call: desktop has run them all by the '
            + 'time raiseGlobalEvent returns, so a profile that asks another for a value and reads the reply on '
            + 'the next line sees it there, and sees the old value here. Have the reply raise an event of its '
            + 'own and act on it in that handler.',
        reason:
            'Desktop\'s profiles share one process, and HostManager::postInterHostEvent calls raiseEvent on each '
            + 'host in turn. Here each profile is a separate browser tab with its own Lua state, and the only way '
            + 'between tabs is a BroadcastChannel message, which the receiving tab handles on a later task. One '
            + 'tab cannot run another tab\'s Lua synchronously.',
        issue: '#453',
    },
    {
        api: 'rex.config()',
        behaviour:
            'PCRE2_CONFIG_JIT is 0 and there is no PCRE2_CONFIG_JITTARGET; desktop\'s build reports 1 and its '
            + 'JIT target.',
        reason:
            'The table describes the PCRE2 library in use, and the WebAssembly build has no JIT (rex.jit_compile '
            + 'is not provided either). Reporting desktop\'s values would describe a library that is not there.',
        issue: '#276',
    },
    {
        api: 'rex, CASELESS in byte mode',
        behaviour:
            'Without UTF, a caseless pattern also matches bytes 0xC0-0xDE against 0xE0-0xFE (Latin-1\'s '
            + 'letter pairs, e.g. "\\195" against "\\227"); desktop\'s C-locale tables only fold ASCII. Whole '
            + 'UTF-8 characters still compare as desktop compares them: rex.find("É", "é", 1, "i") is nil.',
        reason:
            'The WebAssembly PCRE2 is the 16-bit library and its compile always sets PCRE2_UTF, so byte mode '
            + 'runs on one code unit per byte, and caseless matching of units 0x80-0xFF uses Unicode case '
            + 'folding. Mapping those bytes elsewhere would need every \\x escape, octal and class range in '
            + 'the pattern rewritten to match; the gap only touches a caseless pattern that itself holds such '
            + 'a byte.',
        issue: '#333',
    },
    {
        api: 'rex compile flags DOLLAR_ENDONLY, FIRSTLINE, ALT_*, MATCH_UNSET_BACKREF, ALLOW_EMPTY_CLASS, NEVER_*',
        behaviour:
            'Accepted and ignored as numeric compile flags. The rest take effect: CASELESS, MULTILINE, DOTALL, '
            + 'EXTENDED, UNGREEDY, DUPNAMES, NO_AUTO_CAPTURE, UTF, UCP, ANCHORED, LITERAL and the NO_* '
            + 'optimisation switches.',
        reason:
            'The WebAssembly library\'s compile takes a pattern and nothing else, so a flag only reaches it '
            + 'when it has an in-pattern spelling ((?i), (*UCP), …) or is also a match option (ANCHORED). '
            + 'These have neither.',
        issue: '#333',
    },
    {
        api: 'lfs.lock / lfs.unlock',
        behaviour:
            'Always succeed on an open handle whose mode can carry the lock; desktop\'s fcntl lock can be refused '
            + 'by another process holding one.',
        reason:
            'A profile\'s files belong to the one tab holding its Web Lock, so no second holder of a record lock '
            + 'can exist to contend with. The argument checks and the closed-file error match.',
        issue: '#276',
    },
    {
        api: 'lfs.link / lfs.lock_dir / lfs.symlinkattributes',
        behaviour:
            'Work over the default IndexedDB filesystem; on a linked local folder they answer '
            + '`nil, "Operation not supported", 95` where desktop makes the link.',
        reason:
            'Links are a feature of the virtual filesystem backend. ZenFS\'s store backend implements them; the '
            + 'File System Access API behind a linked folder has no links at all.',
        issue: '#276',
    },
    {
        api: 'io.popen, io.stdout / io.stderr',
        behaviour:
            'io.popen raises "\'popen\' not supported". io.stdout / io.stderr writes go to the browser console '
            + 'rather than the process streams desktop writes to.',
        reason:
            'A browser page cannot start processes and has no standard streams; the console is the nearest '
            + 'equivalent, and the error is what a Lua built without popen raises.',
        issue: '#276',
    },
    {
        api: 'getPath() between equal-cost routes through different rooms',
        behaviour:
            'Desktop: when two routes of the same total weight reach the target through different '
            + 'intermediate rooms, which one speedWalkPath/speedWalkDir describe can change from one Mudlet run '
            + 'to the next. Mudlet Web: always the same route for the same map, but not necessarily the one a '
            + 'given desktop run picked. Two exits of equal cost from one room into the SAME room do match: the '
            + 'first of n,e,s,w,up,down,ne,se,sw,nw,in,out wins, then the alphabetically first special exit.',
        reason:
            'Desktop numbers its search vertices in QHash iteration order over the room map (TMap::initGraph), '
            + 'and its frontier breaks equal-priority ties by that vertex number. Qt seeds QHash per process, so '
            + 'the order — and with it the choice between equal routes — is not a property of the map and '
            + 'cannot be reproduced. The per-room tie (parallel exits into one room) is decided while the graph '
            + 'is built, in a fixed order, and is ported exactly in src/map/pathfinding.ts. Pinned by '
            + 'tests/scripting/mapperParity295.test.ts.',
        issue: '#295',
    },
    {
        api: 'getTextFormat() with nothing selected',
        behaviour:
            'Desktop: reads the character under the user cursor, which stays at column 0 of the last line the '
            + 'trigger engine ran on (or on the last character after moveCursorEnd). Mudlet Web: reads the '
            + 'character under its own cursor, which follows output on the main console and sits one past the '
            + 'last character of an unfinished last line after moveCursorEnd — so it can answer (nil, "current selection invalid…") where '
            + 'desktop answers a format table.',
        reason:
            'The two answers come from different cursor models rather than from getTextFormat: the main console '
            + "follows output until a trigger parks it, and moveCursorEnd's column was chosen so a following "
            + 'insertText appends. Both are wider changes than #277; the messages and the window-not-found case '
            + 'now match desktop. Pinned by tests/scripting/argContracts.test.ts.',
        issue: '#277',
    },
    {
        api: 'Discord setters, receiveMSP: bad argument types',
        behaviour:
            'Desktop: setDiscordState({}) and friends raise "bad argument" while Discord is enabled for the '
            + 'profile, and receiveMSP({}) raises while MSP is on. Mudlet Web: no raise.',
        reason:
            'Desktop answers (nil, msg) for the disabled feature before it looks at the arguments, so whether '
            + 'it raises depends on state Mudlet Web does not have (no Discord integration) or rarely has. '
            + 'The rest of the #277 sweep is enforced by src/scripting/lua/argContracts.ts.',
        issue: '#277',
    },
    {
        api: 'luasql / db:* SQL newer than SQLite 3.37',
        behaviour:
            'Desktop links SQLite 3.37.2; Mudlet Web ships 3.53. SQL that 3.37 does not know - the -> and ->> '
            + 'JSON operators, format(), unixepoch(), concat()/concat_ws(), the newer strftime specifiers - runs '
            + 'here and fails on desktop with a syntax or "no such function" error. What the two versions both '
            + 'run gives the same answers: a REAL turned into text has desktop\'s 15 significant digits '
            + '(SQLITE_DBCONFIG_FP_DIGITS), and round() is replaced with 3.37\'s arithmetic, so round(2.675, 2) '
            + 'is 2.68 on both.',
        reason:
            'The operators and specifiers live in 3.53\'s parser and date code, which cannot be switched off, '
            + 'and no SQLite 3.37 WebAssembly build exists to ship instead. Shadowing only the new functions '
            + 'with failing stand-ins would still leave the operators working, and would take SQL that works '
            + 'away from scripts written here for no gain on desktop. A script meant for both clients has to '
            + 'keep to 3.37\'s SQL, as it would on an older desktop build. Pinned by '
            + 'tests/scripting/luasqlDrift335.test.ts.',
        issue: '#335',
    },
    {
        api: 'mudlet.translations.en_US.e',
        behaviour:
            'Desktop: nil — the table has 23 keys. Mudlet Web: "e", with all 24 direction names.',
        reason:
            'TLuaInterpreter::setupLanguageData stores the translation of "e" under the key "s", where the '
            + 'next line overwrites it with "s"\'s own; it sizes the table for 24 entries and sets every other '
            + 'short name, so the missing "e" is a typo rather than a choice. A script indexing it on desktop '
            + 'gets nil, and translateTable() falls back to the key, so "e" reads as "e" on both clients that '
            + 'way. Leaving the key out here would only reproduce the slip. The rest of the table, i and o '
            + 'included, matches; tests/scripting/consoleConfigDrift341.test.ts pins it.',
        issue: '#341',
    },
    {
        api: 'highlightRoom: missing alpha arguments',
        behaviour:
            'Desktop: highlightRoom with 8 arguments raises "bad argument #9 type (color1Alpha as number '
            + 'expected, got no value!)". Mudlet Web: the two alphas are optional; a wrongly typed one still raises.',
        reason:
            'Mudlet Web documented the alphas as optional (luaCompletions.ts) before #277, so scripts written '
            + 'here may omit them; refusing them now would break those scripts for no gain.',
        issue: '#277',
    },
];
