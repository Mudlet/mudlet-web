import type { WindowOpenOptions } from '../ui/windows/types';
import type { MudletVariable } from '../import/mudletVariables';
import { getBrand } from '../branding';

export const DEFAULT_PROXY_URL = 'wss://web-proxy.mudlet.org';

export type ConnectionMode = 'mud' | 'websocket';

export interface MudConnection {
    id: string;
    name: string;
    mode?: ConnectionMode;  // undefined treated as 'websocket' for backward compat
    // websocket mode
    url?: string;
    // mud mode
    host?: string;
    port?: number;
    proxyUrl?: string;      // overrides DEFAULT_PROXY_URL when set
    /** When true, opening this profile (via the "Open" button or a `?profile=`
     *  deep link) immediately dials the connection instead of opening offline.
     *  `undefined`/`false` = open offline (default); the "Connect" button always
     *  dials regardless. */
    autoReconnect?: boolean;
    /** Mudlet's *other* connection option, `autoreconnect` (read per profile in
     *  `Host.cpp:344-345`, written by
     *  `dlgConnectionProfiles::slot_updateAutoReconnect`): when a connection
     *  that had settled drops for any reason the user didn't ask for, redial it
     *  once, straight away and silently (`cTelnet::slot_socketDisconnected`,
     *  ctelnet.cpp:918-923).
     *
     *  {@link autoReconnect} above is Mudlet's `autologin` in spite of its name
     *  — it only decides whether *opening* the profile dials — and renaming it
     *  would orphan every existing profile unless something moved them, the
     *  way `storageMigration.ts` moved the storage keys. Nobody has written that
     *  for this field, so the second option gets a name of its own. See
     *  `hooks/useAutoReconnect`. */
    reconnectOnDrop?: boolean;
    /** Profile icon shown on the connection-selection screen (Mudlet's profile
     *  icon, set by setProfileIcon / read by getProfileIcon / cleared by
     *  resetProfileIcon). Stored as a self-contained `data:` URI. Lives on the
     *  connection record (not the VFS-backed profile settings) so the picker
     *  screen can render it without mounting the profile. Empty/undefined =
     *  fall back to the auto-generated name tile. */
    icon?: string;
    /** GMCP `Char.Login` account/username. Prefills the login popup and the
     *  connection editor's credential fields. Non-sensitive on its own. Lives on
     *  the connection record so the editor can read/write it without mounting the
     *  profile. */
    charLoginAccount?: string;
    /** @deprecated The pre-vault plaintext password field. Nothing writes it any
     *  more: passwords now live encrypted in the credential vault
     *  (`vault/CredentialVault`), because this one sat in localStorage in the
     *  clear and the UI offering it had to warn against itself (issue #25).
     *
     *  Still *read* (see `utils/storedCredentials`) so an existing saved login
     *  keeps working, and folded into the vault — then deleted from here — the
     *  first time the user sets one up. Remove the field once enough releases
     *  have passed for that migration to have run everywhere. */
    charLoginPassword?: string;
    /** Set when this profile was created by linking a Mudlet folder (Link mode):
     *  the folder is the source of truth — its `current/*.xml` is re-read on every
     *  open and written back on save. Drives the linked badge on the connection
     *  screen. The folder handle itself lives in folderHandleStore (IndexedDB). */
    mudletLinked?: boolean;
    /** Set when this profile was created by importing (copying) a Mudlet profile
     *  folder/archive. Like {@link mudletLinked}, it marks the profile's own
     *  package set as authoritative: `ensureDefaultPackages` never adds the stock
     *  defaults (mapper, run-lua-code) to a Mudlet-originated profile that doesn't
     *  already ship them — Mudlet installs those only into brand-new profiles, so
     *  their absence in an imported profile is a real choice, not a gap to fill. */
    mudletImported?: boolean;
    /** ISO timestamp stamped by `addConnection` when the profile is created.
     *  **Absent means the profile predates this field**, which is exactly what
     *  it's for: it stands in for Mudlet's `experiencedMudletPlayer()` (any
     *  profile folder older than 6 months) so the starter UI only reaches
     *  profiles created after it shipped, and never lands on top of a layout
     *  someone already built. See `stockDefaults`. */
    createdAt?: string;
    /** When this profile last reached its game (ms since epoch), stamped on
     *  `client.established` — a socket that opened but never got through to the
     *  game, or a profile opened offline, doesn't count. Orders the launcher
     *  (most recent first, the newest in the "Continue playing" banner). Absent
     *  means never played since the field shipped. */
    lastConnectedAt?: number;
    /** Connect to the game over TLS — Mudlet's `mSslTsl` / the connection
     *  dialog's "secure connection" checkbox. Meaningful in `mud` (proxy) mode
     *  only: the browser cannot wrap a raw socket itself, so the proxy performs
     *  the handshake on our behalf (`&tls=1`). In `websocket` mode the URL
     *  scheme already decides it, so this flag is ignored there. */
    tls?: boolean;
    /** Tolerate an expired peer certificate (Mudlet's `mSslIgnoreExpired`). */
    sslIgnoreExpired?: boolean;
    /** Tolerate a self-signed peer certificate (Mudlet's `mSslIgnoreSelfSigned`). */
    sslIgnoreSelfSigned?: boolean;
    /** Tolerate *every* certificate fault, hostname mismatch included — this
     *  gives up the authentication half of TLS and leaves only encryption
     *  (Mudlet's `mSslIgnoreAll`, labelled "unsecure" in its UI).
     *
     *  ⚠ All three are honoured only by the Node proxy. The Cloudflare Worker
     *  runtime's `connect()` exposes no way to inspect or override certificate
     *  validation, so a worker-backed profile silently ignores them. */
    sslIgnoreAll?: boolean;
    /** The plaintext port in use before an MSSP-advertised TLS upgrade, kept so
     *  a failed upgrade can be reverted in one click. Cleared once a secure
     *  connection has actually worked. */
    preTlsPort?: number;
    /** Free-text profile description (Mudlet's profile "description" field, read/
     *  written by getProfileInformation / setProfileInformation /
     *  clearProfileInformation). Lives on the connection record — not the VFS-
     *  backed profile settings — so it's editable from the connection screen and
     *  visible to `getProfiles()` for every profile (open or not, across tabs via
     *  the synced connection index) without mounting each profile. */
    description?: string;
}

/** Stock theme ids plus any brand-defined theme id (`BrandConfig.themes`) —
 *  the `(string & {})` arm admits custom ids while keeping autocomplete for
 *  the stock ones. */
export type Theme = 'dark' | 'light' | 'graylight' | 'amber' | 'sky' | (string & {});

/**
 * Where the output font came from. `system` is the default — a name typed by
 * the user or chosen from `navigator.fonts.query()`; nothing is registered.
 * `url` injects a `<link rel="stylesheet">` into <head> (e.g. Google Fonts).
 * `vfs` reads font bytes from the active profile's VFS and registers them via
 * the FontFace API. URL/VFS sources need to be re-applied on every page load.
 */
export type OutputFontSource =
    | { kind: 'system'; family: string }
    | { kind: 'url'; family: string; url: string }
    | { kind: 'vfs'; family: string; path: string };

/** App-wide preferences that apply regardless of which profile is active. */
export interface ClientSettings {
    /** Launcher/default theme — used by the connection screen (no profile open)
     *  and as the fallback when a profile sets no theme of its own. A profile's
     *  own `ProfileSettings.theme` overrides this while that profile is open. */
    theme: Theme;
    /** The user's own deployed proxy URL (from the deploy wizard). When set,
     *  ConnectionScreen uses this as the placeholder/default instead of
     *  DEFAULT_PROXY_URL, so new connections route through the user's worker. */
    userProxyUrl?: string;
    /** Opt-in to desktop notifications (Mudlet's `showNotification`). `undefined`
     *  / `false` means off — `showNotification` is a no-op until the user enables
     *  this in Settings, which is also where the browser permission prompt is
     *  triggered (a real user gesture), so the first script notification can fire
     *  without a surprise permission pop-up. */
    notificationsEnabled?: boolean;
    /**
     * Keyboard-shortcut overrides, keyed by `AppCommandId` (see
     * `ui/commands/appShortcuts.ts`), each a Qt-style sequence such as
     * "Ctrl+Alt+L". Application-wide rather than per-profile, as Mudlet's are.
     *
     * An id that is absent uses the default for the platform. An id present
     * with an empty string is a binding the player deliberately cleared, which
     * is not the same thing — clearing has to survive a default changing.
     */
    shortcuts?: Record<string, string>;
}

/** Per-profile settings. Scripts (setBorder, setFont, setBackgroundColor, …) and
 *  the in-profile settings modal write here. Each field's value falls through to
 *  PROFILE_DEFAULTS when the profile hasn't overridden it. */
export interface ProfileSettings {
    /** Per-profile theme override. Undefined = fall through to the launcher
     *  theme (`ClientSettings.theme`). Applied to the document while this
     *  profile is the foreground/open one. */
    theme?: Theme;
    /** When true (default — treat `undefined` as true), MUDs may request a
     *  package install via the `Client.GUI` GMCP message (URL downloaded and
     *  installed automatically). Disable to ignore those requests. Per-profile
     *  so each MUD is trusted independently. */
    allowMudPackageInstall?: boolean;
    /** When true (default — treat `undefined` as true), MUDs may drive playback
     *  through the GMCP `Client.Media` messages (MCMP): files named by the
     *  server are downloaded into the profile's `media/` folder and played.
     *  Disable to ignore those messages outright — nothing is fetched and
     *  nothing plays, which is what separates this from `muteMediaGame` (that
     *  one still downloads and plays, just silently). Mudlet's
     *  `mAcceptServerMedia` / "Allow server to download and play media", and
     *  like Mudlet it gates GMCP only — MSP has its own switch in
     *  `protocols.msp`. Per-profile, so each MUD is trusted independently. */
    allowServerMedia?: boolean;
    /** When true (default), a server that advertises a TLS port via MSSP prompts
     *  once to switch to it. Declining sets this false so the offer never
     *  reappears for this profile. Mudlet calls it `mAskTlsAvailable`
     *  ("Allow secure connection reminder"), settable from Lua via
     *  `setProfileConfig("askTlsAvailable", …)`. */
    askTlsAvailable?: boolean;
    /** Which engine the console's "Search on …" context-menu entry uses. A key
     *  of {@link SEARCH_ENGINES}; anything else (or undefined) falls back to
     *  {@link DEFAULT_SEARCH_ENGINE}, the way Mudlet's `Host::getSearchEngine`
     *  does. Per-profile, because Mudlet keeps it on the Host. */
    searchEngine?: string;
    showTimestamps: boolean;
    fontSize: number;
    outputBackground: string;
    /** Default text color for the main output area. Empty/undefined = theme default. */
    outputForeground?: string;
    /** Background of the command-line input. Empty/undefined = theme default. */
    inputBackground?: string;
    /** Text color of the command-line input. Empty/undefined = theme default. */
    inputForeground?: string;
    /** Foreground color for the local echo of commands you send. Empty/undefined = #717100. */
    commandEchoForeground?: string;
    /** Background color for the local echo of commands you send. Empty/undefined = none. */
    commandEchoBackground?: string;
    outputFont?: OutputFontSource;
    /** Mudlet setWindowWrap("main", N) — Host::mWrapAt. Defaults to 100, as on
     *  desktop: lines longer than it are stored and drawn as several lines. 0
     *  turns the character wrap off (text fills the window width), a Mudlet Web
     *  escape hatch the Settings field offers and setWindowWrap refuses. */
    outputWrapAt?: number;
    /** Mudlet setWindowWrapIndent("main", N). Indent (chars) of newline-started lines. */
    outputWrapIndent?: number;
    /** Mudlet setWindowWrapHangingIndent("main", N). Indent (chars) of wrapped continuation lines. */
    outputWrapHangingIndent?: number;
    /** Mudlet setBackgroundColor for the main window. rgba 0..255. Takes precedence over outputBackground when set. */
    outputBackgroundColor?: { r: number; g: number; b: number; a: number };
    /** Mudlet setBackgroundImage for the main window. `url` is the resolved
     *  image href for modes 1-3, or the raw stylesheet body for mode 4 (style).
     *  `mode` mirrors `mudlet.BgImageMode`: 1=border (stretched), 2=center,
     *  3=tile, 4=style. Cleared by resetBackgroundImage(). */
    outputBackgroundImage?: { url: string; mode: number };
    /** Mudlet setBorderTop/Bottom/Left/Right. Pixel insets carved from the main window for label placement; 0 / undefined = no border. */
    outputBorders?: { top: number; right: number; bottom: number; left: number };
    /** Mudlet setBorderColor — fill color for the carved border area. rgba 0..255; undefined = inherit page background. */
    outputBorderColor?: { r: number; g: number; b: number; a: number };
    /** User-overridden ANSI 16-color palette. Indices 0–7 are the dark colors
     *  (black, red, green, yellow, blue, magenta, cyan, white); 8–15 are the
     *  bright variants. Each entry is `#rrggbb` or undefined (fall through to
     *  the built-in default). `undefined` for the whole array = no override. */
    ansiPalette?: (string | undefined)[];
    /** Mudlet "Allow server to redefine your colors". When enabled, the server
     *  may remap the sixteen ANSI colours at runtime via `ESC]P<i><rrggbb>` (set
     *  colour) / `ESC]R` (reset). When disabled, those sequences are ignored and the user palette
     *  stands. Off by default — only an explicit `true` enables it. */
    serverRedefineColors?: boolean;
    /** Mudlet 5.0's `Host::mEnableOSC8Hyperlinks` ("Enable OSC 8 hyperlinks").
     *  When disabled, an OSC 8 sequence that *opens* a link is ignored so the
     *  text renders plain, and the whole `OSC_HYPERLINKS_*` NEW-ENVIRON
     *  capability block reports "0" — the two things Mudlet's toggle drives
     *  (TBuffer::decodeOSC and cTelnet::getNewEnvironOSCHyperlinks*). A
     *  *closing* sequence is always honoured, or a link open when the toggle
     *  flipped would never end. On by default: only an explicit `false`
     *  disables it, matching Mudlet's `= true` default. Also readable and
     *  writable from Lua as `getConfig`/`setConfig("enableOSC8Hyperlinks", …)`. */
    osc8Hyperlinks?: boolean;
    /** Mudlet 5.0's `Host::mUndoServerWrap` ("Undo the game's own wrapping",
     *  experimental). Rejoins the lines a game hard-wrapped itself before
     *  triggers see them, so a pattern can't be split mid-sentence; the client's
     *  own wrap then applies for display. Off by default. Also readable and
     *  writable from Lua as `getConfig`/`setConfig("undoServerWrap", …)`. */
    undoServerWrap?: boolean;
    /** The column the game wraps at, for {@link undoServerWrap} — Mudlet's
     *  `mUndoServerWrapWidth`, bounded 20–500 and defaulting to 80 (very often
     *  the right answer). `setConfig("undoServerWrapWidth", …)`. */
    undoServerWrapWidth?: number;
    /** Mudlet's `Host::mConsoleBufferSize` ("Main display size") — how many
     *  lines of scrollback the main output keeps before the oldest are dropped
     *  in batches. Bounded 100 … 1,000,000; `undefined` uses
     *  {@link MAIN_CONSOLE_BUFFER_SIZE} (100,000 lines, `Host.h`).
     *  Round-trips through the profile XML as `consoleBufferSize`
     *  (XMLexport.cpp:617). `setConsoleBufferSize("main", …)` writes it (and
     *  {@link useMaxConsoleBufferSize}) back, as desktop's
     *  `Host::setMainConsoleBufferSize` does, so a script's size is saved. */
    consoleBufferSize?: number;
    /** Mudlet's `Host::mUseMaxConsoleBufferSize` ("use the maximum buffer size
     *  your system can handle", `checkBox_useMaxBufferSize`). When true the
     *  configured {@link consoleBufferSize} is ignored in favour of the ceiling.
     *  Desktop derives that ceiling from physical memory
     *  (`TBuffer::getMaxBufferSize()`); a browser tab cannot ask, so Mudlet Web uses
     *  a fixed 1,000,000-line cap. Off unless explicitly true. */
    useMaxConsoleBufferSize?: boolean;
    /** Mudlet "Network packet timeout": how long (ms) to buffer a partial line
     *  (text after the last `\n` of a WebSocket frame) before flushing it as a
     *  prompt. Mitigates spurious mid-line breaks when long MUD lines arrive
     *  fragmented. `undefined` = use MudClient's built-in default (300ms). */
    promptTimeoutMs?: number;
    /** Mudlet's "Server data encoding": how the game's bytes are decoded into
     *  text, for games that don't negotiate CHARSET. One of
     *  `SUPPORTED_SERVER_ENCODINGS`, spelled as that list spells it. Applied on
     *  profile open and carried across reconnects by `MudSession`. A script's
     *  `setServerEncoding()` rewrites it, and so does an encoding the client
     *  ACCEPTs from a server's CHARSET REQUEST when that changes the encoding —
     *  both as cTelnet::setEncoding(…, true) saves it in Mudlet. A REJECTED
     *  request leaves it alone. Older saves may say `CP1161` — see
     *  `savedServerEncoding`. `undefined` = UTF-8. */
    serverEncoding?: string;
    /** Mudlet's "Highlight history": a command recalled with Up/Down comes back
     *  selected rather than with the caret at its end, so the next keystroke
     *  replaces it, and Up/Down with typed text searches history by prefix.
     *  On unless explicitly false, as on desktop (XMLimport's
     *  readDefaultTrueBool). */
    highlightHistory?: boolean;
    /** Mudlet's "Disable password masking": show the characters in the command
     *  line while the game has echo off. Off unless explicitly true. */
    disablePasswordMasking?: boolean;
    /** Mudlet's "React to all keybindings on the same key": when several
     *  keybindings share a key and modifiers, run every enabled one instead of
     *  stopping at the first that matches. Off unless explicitly true. */
    reactToAllKeybindings?: boolean;
    /** Mudlet's "Stop selecting a word on these characters": the extra
     *  characters a double-click treats as a word boundary in the main display.
     *  Empty or unset uses the browser's own word rules. */
    doubleClickIgnore?: string;
    /** Mudlet's "Make 'Ambiguous' E. Asian width characters wide": render the
     *  Unicode East Asian *Ambiguous* characters (box-drawing glyphs, ★ ♠ and
     *  friends) two columns wide instead of one. A tri-state, like Mudlet's
     *  checkbox: true or false is a chosen width, unset is "auto" — wide only
     *  for the CJK server encodings (see effectiveAmbiguousWidthWide). Read and
     *  written by `get/setConfig("ambiguousEAsianWidthCharacters")` as well. */
    ambiguousWidthWide?: boolean;
    /** Mudlet's "Enable text analyzer" (`Host::mEnableTextAnalyzer`): put an
     *  "Analyse characters" entry on a console's right-click menu, reporting the
     *  UTF-16/UTF-8 encoding of the selected text. Off unless explicitly true,
     *  as on desktop — it is a diagnostic for a pattern that will not match, not
     *  something to carry in the menu every day. */
    enableTextAnalyzer?: boolean;
    /** Mudlet's "Expect Color Space Id in SGR...(3|4)8;2;...m codes": read
     *  24-bit colour as `38;2;<id>;r;g;b` (the ITU T.416 spelling, with a
     *  colour-space id) rather than `38;2;r;g;b`. Off unless explicitly true. */
    expectColorSpaceId?: boolean;
    /** Mudlet's Editor preference page. Each field falls back to
     *  `EDITOR_OPTION_DEFAULTS` when unset. */
    editor?: EditorSettings;
    /** Mudlet's "System/Mudlet dictionary" spell-check switch, as near as a
     *  browser gets: turn the browser's own spellchecker on for the command
     *  line. Off unless explicitly true — a MUD command line is full of words
     *  no dictionary has, so red underlines everywhere is the wrong default.
     *  Never applied to the password field. */
    spellCheckInput?: boolean;
    /** Per-area MapPanel last-viewed z-level. Each area remembers which level
     *  you were on so switching between areas (or reopening the panel) restores
     *  it. Zoom is no longer kept here — it lives in the map file (per-area
     *  userData, see {@link MapStore.setAreaZoom}); pan isn't remembered at all
     *  (areas open centered on the area's middle). Updated when the level
     *  changes. */
    mapViewStates?: Record<number, {
        level: number;
    }>;
    /** The area id the user was viewing last. Restored as the initial
     *  area on panel mount; the matching {@link mapViewStates} entry drives
     *  the initial level. Falls through to the first area in the map. */
    mapLastAreaId?: number;
    /** Mudlet's "report map issues on screen" (`mudlet::mShowMapAuditErrors`):
     *  post the map's sanity-check report on the main console when a map is
     *  loaded, instead of keeping it to itself. Off unless explicitly true, as
     *  on desktop — and the audit only runs at all when it is on, so a clean
     *  profile pays nothing for it on a large map.
     *
     *  Desktop's alternative when this is off is a report file it points you at;
     *  there is no such file here (nothing writes outside the profile VFS on its
     *  own), so off means the report is simply not made. */
    reportMapIssues?: boolean;
    /** Whether the map widget's control bar — area picker, z-level buttons,
     *  options menu — is shown. Mudlet's `Host::mShowPanel`: toggled by the
     *  collapse arrow drawn over the map, readable/writable from Lua as
     *  `getConfig`/`setConfig("mapperPanelVisible", …)`, and persisted per
     *  profile (Mudlet keeps it in the profile XML as `mShowPanel`). Treat
     *  `undefined` as true, matching Mudlet's default. Note this hides only the
     *  bar — the map window itself is `openMapWidget`/`closeMapWidget`. */
    mapperPanelVisible?: boolean;
    /** Record gameplay output (and your echoed commands) to the persistent log
     *  store, browsable via the toolbar's Logs button. Treat `undefined` as
     *  enabled so existing profiles opt in without a migration; set to `false`
     *  to stop recording for this profile. */
    loggingEnabled?: boolean;
    /** Packages and modules whose interface the phone layout draws although
     *  they do not declare that it fits a phone: the package manager's "Show
     *  its interface anyway". Kept by the client, never in the package's
     *  config.lua, which an update overwrites. */
    packageUiShown?: string[];
    /** The Notepad's send controls (Send all / line / selection, Prepend,
     *  Stop) are shown. Hidden unless set, as desktop keeps them
     *  (`Notepad/SendControlsVisible` in the profile's ini). */
    notepadSendControls?: boolean;
    /** Flash the browser tab title (Mudlet's taskbar-blink equivalent) when new
     *  server data arrives while the Mudlet Web tab/window is unfocused. Off unless
     *  explicitly set to true. */
    notifyOnNewData?: boolean;
    /** Mirror script/trigger/alias/timer errors into the main output window (in
     *  red), in addition to the script editor's Errors tab. Mudlet's "Show
     *  errors in main console" preference. Off unless explicitly set to true. */
    showErrorsInMainWindow?: boolean;
    /** Mudlet's menu-bar visibility (Settings → "Icons and toolbars"): the row
     *  holding the client's own menus. On unless explicitly set to false.
     *
     *  Mudlet's setting has three values — never, only without a loaded
     *  profile, always — and the middle one describes a window this client does
     *  not have: the session screen only exists once a profile IS loaded, so
     *  "only without one" and "never" would be the same switch. Hence a
     *  two-state one. */
    showMenuBar?: boolean;
    /** The same for Mudlet's main toolbar — the row of buttons under the menus.
     *  On unless explicitly set to false.
     *
     *  Never false at the same time as `showMenuBar`: a client with neither has
     *  no way back to its own settings, which is the clash Mudlet's preference
     *  guards against too (its "Never" entry greys out in one control while the
     *  other holds it). */
    showToolbar?: boolean;
    /** User-tunable subset of mudlet-map-renderer's Settings object. Fields
     *  are forwarded onto the live renderer.settings on mount and whenever
     *  the user changes them in the Mapper tab. Missing fields fall through
     *  to MAPPER_DEFAULTS, which in turn defer to the renderer's own
     *  createSettings() default for anything we don't override. */
    mapper?: MapperSettings;
    /** Clear the command line after sending. When false (default), the input is
     *  selected-all instead so the next keystroke overtypes it. */
    autoClearInput?: boolean;
    /** Separator that splits one Enter into multiple commands (Mudlet's
     *  "command separator", default `;;`). Each split is run through aliases
     *  and sent independently. Empty string disables splitting. */
    commandSeparator?: string;
    /** Per-profile telnet protocol toggles. Patches merge so flipping one
     *  field doesn't wipe siblings. Missing fields fall through to
     *  PROTOCOL_DEFAULTS. Takes effect on the next connect. */
    protocols?: ProtocolSettings;
    /** Names of packages the user explicitly uninstalled. Consulted by
     *  `ensureDefaultPackages` so a deleted default/brand package stays
     *  deleted instead of reinstalling on the next profile open (Mudlet's
     *  `deletedDefaultMuds` equivalent). A name is removed again when the
     *  package is (re)installed. Recorded for every uninstall — non-default
     *  names are inert. */
    uninstalledPackages?: string[];
    /** Set once the game's first `Client.Map` offer has been acted on: its map
     *  downloaded by itself, or was left alone because the profile's map had
     *  rooms (Mudlet's `offeredMapDecided` profile item). */
    offeredMapDecided?: boolean;
    /** Catch-all bag for Mudlet `setConfig`/`getConfig` option keys that have no
     *  dedicated structured home above (accessibility, input-line, and other
     *  preferences Mudlet Web persists for round-trip fidelity but does not yet act
     *  on). Keys with a structured home — protocol toggles, mapper settings,
     *  autoClearInput — are NOT stored here; the registry in ScriptingAPI reads
     *  and writes their real fields so the Settings UI stays in sync. Merged
     *  shallowly on patch like {@link mapper}/{@link protocols}. */
    config?: Record<string, unknown>;
}

/** Per-profile telnet protocol toggles. Each field gates the client's
 *  negotiation response for one option — see MudClientOptions for the
 *  wire-level meaning. Add a new entry here (and a toggle in the General
 *  tab + a `MudClient` switch) when exposing another option. */
export interface ProtocolSettings {
    /** Telnet GMCP (option 201). */
    gmcp?: boolean;
    /** Telnet TERMINAL-TYPE / MTTS (option 24). */
    mtts?: boolean;
    /** Telnet MSDP (option 69). */
    msdp?: boolean;
    /** Telnet MSSP (option 70). Mud Server Status Protocol — populates the
     *  read-only `mssp` Lua table with the server's self-reported status. */
    mssp?: boolean;
    /** Telnet CHARSET (option 42 / RFC 2066). When enabled, the client
     *  accepts the server's REQUEST and switches its byte→char codec to the
     *  agreed encoding — typically UTF-8. */
    charset?: boolean;
    /** Telnet MSP / MUD Sound Protocol (option 90). When enabled, inline
     *  `!!SOUND(...)` and `!!MUSIC(...)` tags are stripped from text and
     *  routed to the sound manager. */
    msp?: boolean;
    /** Telnet MCCP / MUD Client Compression Protocol (option 86 / MCCP2). When
     *  enabled, the client accepts the server's `WILL COMPRESS2` and transparently
     *  inflates the stream (via pako). On by default; disabling it forces
     *  compression off — the client ignores the server's offer and never sends
     *  `DO COMPRESS2`, so the stream stays uncompressed (Mudlet's
     *  `specialForceCompressionOff`). */
    mccp?: boolean;
    /** Telnet MXP / MUD eXtension Protocol (option 91). When enabled, the
     *  client negotiates MXP and parses in-band HTML-like markup — formatting
     *  tags, clickable `<SEND>`/`<A>` links, entities, and custom element
     *  definitions — from the text stream. On by default. */
    mxp?: boolean;
    /** Telnet MNES — Mud New-Environ Standard (option 39). When enabled, the
     *  client reports the five MNES core variables (CHARSET / CLIENT_NAME /
     *  CLIENT_VERSION / MTTS / TERMINAL_TYPE) to servers that request them. Off
     *  by default. MNES is the restricted subset of NEW-ENVIRON below; when both
     *  are on, MNES wins (matching Mudlet, which exposes them as two toggles over
     *  the same telnet option). */
    mnes?: boolean;
    /** Telnet NEW-ENVIRON — Client Variables Standard (option 39, RFC 1572). When
     *  enabled (and MNES off), the client reports the five core variables plus an
     *  extended capability set (ANSI, 256_COLORS, TRUECOLOR, UTF-8, TLS,
     *  WORD_WRAP, OSC_COLOR_PALETTE, OSC_HYPERLINKS_*, …) framed as USERVAR.
     *  On by default — this is the block servers' baudtests show, and it's how
     *  Mudlet reports itself. */
    newEnviron?: boolean;
    /** Telnet NAWS / Negotiate About Window Size (option 31). When enabled, the
     *  client offers NAWS and reports the main output area's character grid
     *  (columns × rows) to the server, re-sending it on every resize. On by
     *  default — servers use it for word-wrap and pagination. */
    naws?: boolean;
    /** WebSocket subprotocols to advertise in the opening handshake's
     *  `Sec-WebSocket-Protocol` header (RFC 6455), in preference order — the
     *  server selects at most one. These are mutually-exclusive stream *modes*,
     *  not layers (see {@link WS_SUBPROTOCOL_CHOICES}). Defaults to `['binary']`:
     *  the raw telnet stream over binary frames is exactly what Mudlet Web decodes,
     *  and `binary` is accepted by both FluffOS and servers like last-outpost.com.
     *  An empty list opens a bare socket (no header). Applies to direct
     *  `websocket`-mode connections; the bundled telnet proxy ignores it. */
    wsSubprotocols?: string[];
}

/** Defaults used when a protocol field is undefined. Off-by-default for MSDP
 *  matches Mudlet's "MSDP support" preference; GMCP/MTTS/CHARSET/MSP/MSSP are on
 *  by default because most modern MUDs expect them (Mudlet also enables MSSP by
 *  default — it's read-only status the server pushes once per connection). MSP is on so `!!SOUND/!!MUSIC`
 *  tags are stripped and routed to sound inline (the zMUD model — most MSP MUDs
 *  never negotiate option 90, they just emit the tags); the tag bytes are
 *  legitimate text on non-MSP MUDs but that collision is rare in practice. */
export const PROTOCOL_DEFAULTS: Required<ProtocolSettings> = {
    gmcp: true,
    mtts: true,
    msdp: false,
    mssp: true,
    charset: true,
    msp: true,
    mccp: true,
    mxp: true,
    mnes: false,
    newEnviron: true,
    naws: true,
    wsSubprotocols: ['binary'],
};

/** The WebSocket subprotocol names Mudlet Web can advertise, in canonical preference
 *  order. Mutually-exclusive stream modes the server picks *one* of — not
 *  layers that stack:
 *  - `binary`  — raw telnet byte stream over WebSocket binary frames. Every byte
 *                (IAC, GMCP/MSDP, MCCP, high-bit charset) survives; this is the
 *                only mode Mudlet Web's binary-frame decoder actually consumes.
 *  - `telnet`  — FluffOS binds this to the same telnet handler as `binary`; an
 *                alternate name some servers register instead of `binary`.
 *  - `telnet.mudstandards.org` — the mudstandards.org WebSocket proposal, same
 *                on-the-wire profile under the standardised name.
 *  (`ascii` — text frames with telnet stripped — is deliberately omitted: it's a
 *  dumb-terminal mode Mudlet Web can't decode.) The Settings UI renders one checkbox
 *  per entry; the selection is passed to MudClient in this order so the server
 *  sees `binary` first. */
export const WS_SUBPROTOCOL_CHOICES = ['binary', 'telnet', 'telnet.mudstandards.org'] as const;

/** The boolean-valued protocol toggles — every {@link ProtocolSettings} field
 *  except the `string[]` {@link ProtocolSettings.wsSubprotocols}. Helpers that
 *  flip a single on/off protocol (Lua's `enableProtocol`, Mudlet `<Host>`
 *  import) key off this so they never touch the list-valued field. */
export type BooleanProtocolKey = {
    [K in keyof ProtocolSettings]-?: NonNullable<ProtocolSettings[K]> extends boolean ? K : never;
}[keyof ProtocolSettings];

/** User-tunable subset of the map renderer's Settings. Add new entries here
 *  (and a matching control in the Settings modal + a wire-up in MapPanel) as
 *  more renderer options get exposed. Keep all fields optional so the
 *  patcher can ship partial updates and unset fields fall through to the
 *  renderer's own createSettings() defaults. */
/** The code editor's display options — desktop Mudlet's Editor preference
 *  page. `showItemIds` is the tree's, the other four the code view's; all are
 *  optional and fall back to `EDITOR_OPTION_DEFAULTS`.
 *
 *  They apply to every CodeMirror surface in the app, not just the script
 *  editor: the file browser's editor and its JSON viewer read the same
 *  settings, because they are the same editor opened on a different document. */
export interface EditorSettings {
    /** "Autocomplete Lua functions in code editor". Default on. */
    autocomplete?: boolean;
    /** "Show Spaces/Tabs". Default off. */
    showWhitespace?: boolean;
    /** "Show Line/Paragraphs" — a visible mark where each line ends. Default
     *  off. Desktop's checkbox is named for "line and paragraph ends with
     *  visible marks" but currently only rules a separator under each row:
     *  `slot_changeShowLineFeedsAndParagraphs` sets edbee's `useLineSeparator`
     *  (dlgProfilePreferences.cpp:4073), which the method's own comment calls a
     *  stand-in for the marks it was named for. Mudlet Web draws the marks. */
    showLineParagraphs?: boolean;
    /** "Show invisible Unicode control characters". Default off. */
    showControlChars?: boolean;
    /** "Show Items' ID number" — the numeric id beside each script, alias,
     *  trigger and so on in the editor's tree. Default off. */
    showItemIds?: boolean;
    /** "Theme" — the code editor's palette. `'app'` (the default) follows the
     *  app theme, as it always did; the other two pin it, and pinning covers
     *  the editor's chrome as well as its syntax colours, so a light editor is
     *  light-backgrounded even under a dark app theme. Typed as a plain string
     *  here so the schema does not depend on the CodeMirror layer;
     *  `EDITOR_THEME_CHOICES` is the authority on the values. */
    theme?: 'app' | 'dark' | 'light';
}

export interface MapperSettings {
    /** renderer.settings.roomSize — diameter/side of a room in map units. */
    roomSize?: number;
    /** renderer.settings.roomShape. */
    roomShape?: 'rectangle' | 'circle' | 'roundedRectangle';
    /** renderer.settings.borders — draw a stroke around each room. */
    borders?: boolean;
    /** renderer.settings.lineWidth — exit/edge stroke width in map units. */
    lineWidth?: number;
    /** renderer.settings.backgroundColor — hex (#rrggbb). Unset defaults to
     *  opaque black (#000000), matching Mudlet's 2D map; a transparent canvas
     *  composited over the window/page behind it incorrectly. */
    backgroundColor?: string;
    /** renderer.settings.lineColor — exit color, hex (#rrggbb). */
    lineColor?: string;
    /** Mudlet `TMap::mShowDefaultArea` — whether the unnamed catch-all area
     *  rooms land in before they are filed anywhere is offered in the area
     *  list. Set from Lua by `setDefaultAreaVisible`; read by MapPanel's area
     *  dropdown. Visible unless turned off. */
    showDefaultArea?: boolean;
    /** renderer.settings.gridEnabled — background grid overlay. */
    gridEnabled?: boolean;
    /** Mudlet's "Grid color" (Mapper colors page). Unset uses the renderer's
     *  own default. */
    gridColor?: string;
    /** Mudlet's "Grid width" (`mMapGridLineSize`): how *thick* the grid lines
     *  are, in map units — not how far apart they sit. The renderer calls that
     *  `gridLineWidth`; its `gridSize` is the spacing and has no Mudlet
     *  counterpart. Unset uses the renderer's own default. */
    gridLineWidth?: number;
    /** Mudlet's "2D Map Room Symbol Font" (`mMapSymbolFont`) — the font room
     *  symbols and the area-name header are drawn in. The bundled Bitstream Vera
     *  Sans Mono stays behind it as the fallback; unset uses that bundled font,
     *  which is Mudlet's default too.
     *
     *  The same {@link OutputFontSource} the main display's font uses, so a
     *  symbol font can be installed, fetched from a URL or read out of the
     *  profile's own files — which matters more here than for body text: room
     *  symbols are picked for their *glyphs*, and the font that has the glyph a
     *  map wants is often one the machine does not have. A bare string is the
     *  older shape (a family name, nothing to load) and is still read; see
     *  {@link symbolFontSource}. */
    symbolFont?: string | OutputFontSource;
    /** renderer.settings.lodEnabled — level-of-detail for very dense planes.
     *  Above {@link lodExitBudget} rooms on the drawn (area, z-level) the
     *  renderer drops exit lines, and above {@link lodRoomBudget} it replaces
     *  the vector scene with a raster overview (one box per room) until you
     *  zoom back in. On by default: the tiers only engage at densities where
     *  the full vector scene takes seconds per rebuild anyway. */
    lodEnabled?: boolean;
    /** renderer.settings.lodRoomBudget — rooms per plane above which zoomed-out
     *  views switch to the raster overview. */
    lodRoomBudget?: number;
    /** renderer.settings.lodExitBudget — rooms per plane above which exit lines
     *  are dropped but rooms still draw as real vector shapes. Set at or above
     *  {@link lodRoomBudget} to skip this tier entirely. */
    lodExitBudget?: number;
    /** renderer.settings.lodHitTestBudget — rooms on screen above which the
     *  hit-test index is skipped, so clicks and hover stop resolving to a room
     *  until you zoom in further. Measured against what the current viewport
     *  materialises, not the whole level. */
    lodHitTestBudget?: number;
    /** renderer.settings.playerMarker — styling for the ring drawn on the
     *  player's room. */
    playerMarker?: PlayerMarkerSettings;
}

/** Styling for the player-position marker — the ring the renderer draws on
 *  whichever room `updatePositionMarker()` was last given.
 *
 *  Mirrors the renderer's `PlayerMarkerStyle` one field at a time, except for
 *  the dash pattern: the renderer takes a `number[]`, but a pair of scalars
 *  patches independently and survives the JSON round-trip more simply, so
 *  {@link dashLength}/{@link dashGap} are recombined into `[len, gap]` in
 *  applyMapperSettings. Every field is optional — unset ones fall through to
 *  the renderer's own createSettings() defaults. */
export interface PlayerMarkerSettings {
    /** Outline colour, hex (#rrggbb). */
    strokeColor?: string;
    /** Outline opacity, 0..1. */
    strokeAlpha?: number;
    /** Fill colour, hex (#rrggbb). Only visible when {@link fillAlpha} > 0. */
    fillColor?: string;
    /** Fill opacity, 0..1. 0 leaves the marker a hollow ring. */
    fillAlpha?: number;
    /** Outline thickness in map units (roughly 0.01–0.3). */
    strokeWidth?: number;
    /** Multiplier on `roomSize`. 1.0 makes the marker exactly room-sized;
     *  the renderer's default (1.7) rings the room from outside. */
    sizeFactor?: number;
    /** Dash length in map units — only drawn when {@link dashEnabled}. */
    dashLength?: number;
    /** Gap between dashes in map units — only drawn when {@link dashEnabled}. */
    dashGap?: number;
    /** Dash the outline instead of drawing it solid. */
    dashEnabled?: boolean;
    /** Follow {@link MapperSettings.roomShape} instead of always drawing a
     *  circle. Rectangle/rounded-rectangle rooms only; a circle room is
     *  already a circle. */
    matchRoomShape?: boolean;
}

/** Mirrors the renderer's createSettings() defaults so the Settings modal can
 *  show meaningful placeholder/fallback values when a field is still
 *  undefined. MapPanel itself does NOT use these — it only forwards fields
 *  that the user has actually set, so the renderer's own defaults stay in
 *  charge for anything untouched. */
export const PLAYER_MARKER_DEFAULTS: Required<PlayerMarkerSettings> = {
    strokeColor: '#00e5b2',
    strokeAlpha: 1,
    fillColor: '#00e5b2',
    fillAlpha: 0,
    strokeWidth: 0.1,
    sizeFactor: 1.7,
    dashLength: 0.05,
    dashGap: 0.05,
    dashEnabled: true,
    matchRoomShape: false,
};

/**
 * A mapper symbol font in its current shape, whatever shape it was stored in.
 *
 * The field started life as a family name and became an {@link OutputFontSource}
 * so the same picker (and the same URL/profile-file loading) could serve it. A
 * profile written by an older build still holds the string, in localStorage and
 * in its VFS `profile.json` both, so it is normalised on read rather than
 * migrated: a family name is exactly a `system` source with nothing to load.
 */
export function symbolFontSource(font: string | OutputFontSource | undefined): OutputFontSource | undefined {
    if (font === undefined) return undefined;
    if (typeof font === 'string') {
        return font.trim() === '' ? undefined : { kind: 'system', family: font };
    }
    return font.family.trim() === '' ? undefined : font;
}

export const MAPPER_DEFAULTS: Required<MapperSettings> = {
    // Mudlet's own: Host::mRoomSize 0.5 of a grid cell, and exits drawn
    // 1/mLineSize (10) of the room — 0.5 / 10 = 0.05 of a cell
    // (T2DMap: exitWidth = 1 / eSize * mRoomWidth * rSize). So a fresh
    // profile draws the map as desktop does, and getConfig("mapRoomSize") /
    // getConfig("mapExitSize") answer desktop's 5 and 10. Applied to the
    // renderer explicitly (applyMapperSettings) rather than left to its own
    // createSettings() values, which are not these.
    roomSize: 0.5,
    roomShape: 'rectangle',
    borders: true,
    lineWidth: 0.05,
    backgroundColor: '#000000',
    // Host::mFgColor_2, Qt::lightGray — what desktop draws exits in and what
    // getMapRoomExitsColor() answers on a fresh profile.
    lineColor: '#c0c0c0',
    showDefaultArea: true,
    gridEnabled: false,
    // Both mirror mudlet-map-renderer's createSettings() defaults, so leaving
    // them unset and setting them to these draws the same grid.
    gridColor: 'rgba(200, 200, 200, 0.15)',
    gridLineWidth: 0.02,
    symbolFont: 'Bitstream Vera Sans Mono',
    // LOD budgets mirror the renderer's createSettings() defaults; `lodEnabled`
    // deliberately does NOT (the renderer defaults it off for back-compat,
    // Mudlet Web opts in — see MapperSettings.lodEnabled).
    lodEnabled: true,
    lodRoomBudget: 16000,
    lodExitBudget: 12000,
    lodHitTestBudget: 10000,
    playerMarker: PLAYER_MARKER_DEFAULTS,
};

/** RGBA channels (0..255) for the map-info widget background. Stored in the
 *  profile `config` bag under `mapInfoColor` (Mudlet's `setConfig` key) and
 *  painted by MapPanel behind the map-info lines. */
export interface MapInfoBgColor { r: number; g: number; b: number; a: number; }

/** Mudlet's default `mapInfoColor` (mMapInfoBg) — translucent grey. */
export const MAP_INFO_BG_DEFAULT: MapInfoBgColor = { r: 150, g: 150, b: 150, a: 120 };

/** Engines offered by the console's "Search on …" entry, mirroring Mudlet's
 *  `Host::mSearchEngineData` (`src/Host.cpp`). Each value is the prefix the
 *  percent-encoded selection is appended to. */
export const SEARCH_ENGINES: Record<string, string> = {
    Bing: 'https://www.bing.com/search?q=',
    DuckDuckGo: 'https://duckduckgo.com/?q=',
    Google: 'https://www.google.com/search?q=',
};

/** What an unset or unrecognised `searchEngine` resolves to, as in Mudlet's
 *  `Host::getSearchEngine`. */
export const DEFAULT_SEARCH_ENGINE = 'Google';

/** The stored engine name when we know it, else {@link DEFAULT_SEARCH_ENGINE}. */
export function resolveSearchEngine(name: string | undefined): string {
    return name && name in SEARCH_ENGINES ? name : DEFAULT_SEARCH_ENGINE;
}

/** Defaults for profile settings. Reads fall through to these whenever a
 *  profile hasn't set the field. */
export const PROFILE_DEFAULTS: ProfileSettings = {
    showTimestamps: false,
    // Mudlet's Host::mDisplayFont point size.
    fontSize: 14,
    outputBackground: '',
    autoClearInput: false,
    commandSeparator: ';;',
    // Mudlet's Host::mWrapAt.
    outputWrapAt: 100,
};

// ── Tree node base ────────────────────────────────────────────────────────────

interface BaseNode {
    id: string;
    name: string;
    enabled: boolean;
    isGroup: boolean;       // true = folder/group that may contain children
    parentId: string | null; // null = root level
    /** When set, this node was installed by a package; uninstall removes all nodes with the same tag. */
    packageName?: string;
}

// ── Package manifest (Mudlet .mpackage / XML import) ─────────────────────────

export type PackageKind = 'package' | 'module';

export interface PackageManifest {
    name: string;
    version?: string;
    author?: string;
    title?: string;
    description?: string;
    /** Filename of the icon inside the package dir (e.g. "mudlet.png"), as declared in config.lua. */
    icon?: string;
    /** Author-declared creation date from config.lua (free-form string, often ISO-8601). */
    created?: string;
    /** Path of the XML file inside the package directory, relative to <profilePath>/<name>/ */
    xmlPath?: string;
    /**
     * Modules only: absolute VFS path of the XML, when the module references a file
     * that lives outside the managed package directory. Reload and sync read/write
     * this path verbatim and no pkgDir is ever created. Mutually exclusive with
     * `xmlPath` in practice — if both are set, `xmlVfsPath` wins.
     */
    xmlVfsPath?: string;
    /** Source filename (e.g. "GenericMapper.mpackage"), useful for display. */
    sourceFile?: string;
    /** Absolute VFS path the install was given, when it came from one. This is
     *  what `getModulePath` answers with: the file the user picked, not whatever
     *  was unpacked out of it — a script uses it to reinstall, or to point the
     *  user back at their own file, and neither works with an internal path. */
    sourcePath?: string;
    /**
     * Exactly what the package's `config.lua` declared, keys lower-cased,
     * unmapped and unaugmented.
     *
     * This is what `getPackageInfo`/`getModuleInfo` answer with, so it has to
     * stay the package author's own set: Mudlet reports what the manifest said
     * and nothing more, which means a package that shipped no config.lua has no
     * info at all rather than a table of things Mudlet Web worked out for itself
     * (the derived name, the install timestamp). Absent when there was no
     * config.lua to read.
     */
    declaredInfo?: Record<string, string>;
    /** When the package was installed via a remote URL (e.g. a `Client.GUI`
     *  GMCP message), records the originating URL so subsequent install
     *  requests for the same URL can be deduplicated against this manifest
     *  even when the on-disk package name differs from the filename. */
    sourceUrl?: string;
    /** The version the *server* declared for this URL in its `Client.GUI`
     *  message — a delivery revision, not the package's own version. Mudlet
     *  keeps these apart too (`Host::mServerGUI_Package_version`): the package
     *  manifest keeps whatever version its author wrote, and only this field
     *  decides whether a `Client.GUI` request is a re-delivery of something
     *  already installed. Writing the server's value into `version` instead
     *  would make `getPackageInfo(name).version` report the server's counter,
     *  breaking any package that self-updates off its own version. */
    sourceVersion?: string;
    /** Wall-clock install time, ISO-8601. */
    installedAt: string;
    /**
     * 'package' (default) — parsed once, nodes persist in the store, source files may be discarded.
     * 'module'           — XML on disk is the source of truth; reloaded on profile open. With `sync`
     *                      enabled, in-app edits to the module's nodes are written back to the XML.
     */
    kind?: PackageKind;
    /** Modules only: when true, mutations to this module's nodes are flushed back to the XML on disk. */
    sync?: boolean;
    /**
     * Modules only: load priority. Mirrors Mudlet's TPackage::mPriority. Default 0.
     * Negative-priority modules load before profile scripts (useful for setting up
     * infrastructure that profile scripts rely on); non-negative priorities load
     * after. Within the same priority, modules load in install order.
     */
    priority?: number;
}

// ── Item types (mirrors Mudlet's TScript / TAlias / TTrigger / TTimer / TKey) ──

export interface ScriptNode extends BaseNode {
    code: string;
    language: 'lua' | 'js';
    eventHandlers: string[]; // event names this script handles (Mudlet TScript.mEventHandlerList)
}

export interface AliasNode extends BaseNode {
    pattern: string;   // single regex string (Mudlet TAlias.mRegexCode)
    command: string;   // plain command to send, verbatim (no capture substitution); Mudlet TAlias.mCommand
    code: string;
    language: 'lua' | 'js';
}

export type TriggerPatternType =
    | 'substring'
    | 'regex'
    | 'startOfLine'
    | 'exactMatch'
    | 'luaFunction'
    | 'lineSpacer'
    | 'colorTrigger'
    | 'prompt';

export interface TriggerPattern {
    text: string;
    type: TriggerPatternType;
}

/** Widest line delta a multiline (AND) trigger can ask for. Mudlet's control is
 *  a plain QSpinBox with no maximum set (`ui/triggers_main_area.ui`,
 *  spinBox_lineMargin), so Qt's default 99 is the ceiling a profile written
 *  there can carry — matching it keeps our XML readable by desktop Mudlet. */
export const MAX_CONDITION_LINE_DELTA = 99;

export interface TriggerNode extends BaseNode {
    patterns: TriggerPattern[];  // one or more patterns — any match fires (Mudlet TTrigger.mPatterns)
    code: string;
    language: 'lua' | 'js';
    fireLength: number;          // chain length: 0 = only the current line; N = current + N more lines (groups with patterns only)
    multipleMatches: boolean;    // fire once per regex occurrence on a line, not just the first
    multiline: boolean;          // AND mode: all patterns must match in sequence
    delta: number;               // Mudlet conditonLineDelta: lines after the one that matched the first
                                 // condition within which the rest must match. 0 = the same line only.
    isFilter: boolean;           // filter chain: pass captured/matched text to children instead of full line
    /**
     * Session-scoped: an `isTempTrigger="yes"` trigger from a package or
     * profile XML, which desktop loads as a temporary TTrigger in the tree.
     * (Script-created temporary triggers, tempComplexRegexTrigger's included,
     * never reach the store: they live in the trigger engine — see
     * TEMP_PARENT_PREFIX.) killTrigger can remove it.
     *
     * Not persisted (see persistableNodes), and neither is anything hanging
     * under it: desktop's XMLexport skips a temporary root's whole subtree.
     */
    temporary?: boolean;
    /**
     * Mudlet TTrigger::mIsColorizerTrigger — the master switch for `highlight`.
     * The colours below persist independently of it (desktop defaults them to
     * red/yellow and writes them whatever the switch says), so turning
     * colorization off and back on keeps them. Read it through `isColorizing`,
     * never directly: profiles written before this field existed carry only
     * `highlight`, and a highlight there meant the switch was on.
     */
    colorize?: boolean;
    highlight?: {                // built-in colorization applied to the matched text
        fg?: string;             // hex color e.g. "#ff0000"
        bg?: string;             // a channel left unset is Mudlet's "keep" (transparent)
    };
    command?: string;            // plain command to send on fire, verbatim (no capture substitution)
    /**
     * Mudlet TTrigger::mTriggerType (TTrigger.h:204) — one of the REGEX_* kinds
     * defined at TTrigger.h:49-56, the same numbering `patterns[].type` uses.
     * It is a *node*-level kind that desktop keeps beside the per-pattern kinds
     * in `regexCodePropertyList`, and does nothing with beyond storing it: the
     * only readers are the XML reader (XMLimport.cpp:1379), the XML writer
     * (XMLexport.cpp:1017) and the editor's copy/paste helper
     * (EditorItemXMLHelpers.cpp:316). Kept as the raw integer so a value we do
     * not recognise still survives a linked-profile write-back unchanged.
     */
    triggerType?: number;
    /**
     * TTrigger::mSoundTrigger (TTrigger.h:149) — play `soundFile` on every fire,
     * before the command and the script (TTrigger.cpp:1320-1330).
     */
    soundTrigger?: boolean;
    /** TTrigger::mSoundFile (TTrigger.h) — the file `soundTrigger` plays. */
    soundFile?: string;
    /**
     * TTrigger::mColorTrigger (TTrigger.h:152) and its two colours
     * (mColorTriggerFgColor / mColorTriggerBgColor). This is desktop's *legacy*
     * per-node colour trigger, set by dlgColorTrigger, and distinct from the
     * per-pattern `colorTrigger` kind this client actually matches on. Nothing
     * here drives matching; the fields exist so a profile that carries them
     * survives the round trip instead of being blanked on write-back.
     */
    colorTrigger?: boolean;
    colorTriggerFgColor?: string;
    colorTriggerBgColor?: string;
}

export interface TimerNode extends BaseNode {
    seconds: number;
    code: string;
    language: 'lua' | 'js';
    repeat: boolean;
    command?: string;    // plain command to send when the timer fires
    /**
     * Session-scoped: an `isTempTimer="yes"` timer from a package or profile
     * XML. Desktop loads it as a TTimer with mIsTempTimer set, so it fires once
     * — its script only, never its command — and is then deleted, the way a
     * `tempTimer` is. Not persisted (see persistableNodes), and neither is
     * anything hanging under it.
     */
    temporary?: boolean;
}

export interface KeyNode extends BaseNode {
    key: string;         // KeyboardEvent.code value, e.g. "F1", "KeyA", "Numpad1"
                         // (a numpad key with NumLock off: the key it produces, e.g. "ArrowUp", flagged "keypad")
    modifiers: string[]; // subset of ["ctrl", "shift", "alt", "meta", "keypad"]
    /** The Qt::Key the binding was made with (permKey, desktop XML, the key
     *  recorder), when known. `key` alone is lossy — `!` and `1` are both
     *  Digit1 — and desktop matches on this, so a Key_Exclam binding without
     *  Shift never fires for a plain 1. getKeyCode and XML export report it. */
    qtKey?: number;
    code: string;
    language: 'lua' | 'js';
    command?: string;    // plain command to send when the keybinding fires
}

export type ButtonLocation = 'top' | 'bottom' | 'left' | 'right' | 'floating';
export type ButtonOrientation = 'horizontal' | 'vertical';

/**
 * Mudlet `TAction::mButtonRotation` — the index of `comboBox_action_button_rotation`
 * (ui/actions_main_area.ui:272), stored as that integer in `<buttonRotation>`.
 *
 * 0 = upright; 1 turns the control clockwise, so its text reads downwards; 2
 * turns it anticlockwise, reading upwards. The combo box labels those "90°
 * rotation to the left" and "…to the right", which is the opposite way round
 * from the turn they produce — the direction below is what desktop actually
 * paints (`TFlipButton::paintEvent`: `rotate(90)` for index 1 and `rotate(-90)`
 * for index 2, clockwise-positive in Qt's y-down space), so match that and
 * leave the labels alone.
 */
export type ButtonRotation = 0 | 1 | 2;

/** Coerce an arbitrary `<buttonRotation>` integer to one of the three the combo
 *  box offers; anything else means upright, as `qMax(0, currentIndex())` does. */
export function asButtonRotation(n: number): ButtonRotation {
    return n === 1 || n === 2 ? n : 0;
}

/** The editor's spinbox range for a toolbar's `<buttonColumn>` (desktop's
 *  spinBox_action_bar_columns runs 0..99). A package can ask for anything, so
 *  the value is tamed as it is read and again as it is written: tamed only
 *  while laying the bar out, an impossible count would come back on every load. */
export const MAX_BUTTON_COLUMNS = 99;
export function clampButtonColumns(n: number): number {
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(MAX_BUTTON_COLUMNS, Math.trunc(n)));
}

/**
 * Clamp a toolbar's filler offset to what its grid can hold: Mudlet allows up to
 * one less than the row/column count, and disables the control entirely below 2
 * of them — a filler as wide as the grid would push every button off it (Mudlet
 * #9332). Applied both on save and at render, so a profile written elsewhere
 * cannot lay out differently from one written here.
 */
export function clampFillerOffset(offset: number, columns: number): number {
    if (!Number.isFinite(offset) || columns < 2) return 0;
    return Math.max(0, Math.min(columns - 1, Math.trunc(offset)));
}

/**
 * Mudlet-style action node. Groups are toolbars; leaves are buttons.
 * Mirrors Mudlet's TAction (mLocation/mOrientation/mPushDownButton/...).
 */
export interface ButtonNode extends BaseNode {
    // ── Group fields (toolbar) ──────────────────────────────────────────
    orientation: ButtonOrientation;
    location: ButtonLocation;
    /** Number of columns for the toolbar grid. 0 = auto / single line (Mudlet TToolBar.mButtonColumns). */
    columns: number;
    /**
     * Blank cells held before the first button — Mudlet's filler widget, sized
     * by `TAction::mButtonFillerOffset` (`<buttonFillerOffset>`; spinBox_action_bar_
     * offsetToFirstButton). Spans that many cells along the wrapping axis at
     * (0, 0), so 0 (or a toolbar under 2 rows/columns, where desktop disables
     * the control) means no filler at all.
     */
    fillerOffset?: number;
    /** Floating-toolbar geometry (groups with location='floating'). */
    posX?: number;
    posY?: number;
    sizeX?: number;
    sizeY?: number;

    // ── Button fields (leaf) ────────────────────────────────────────────
    /** Two-state (push-down) button. */
    isPushDown: boolean;
    /** Current state for two-state buttons (false = up, true = down). */
    buttonState: boolean;
    /** Path to icon image, relative to the profile VFS root (typically inside a package dir). */
    icon?: string;
    tooltip?: string;
    /** Quarter-turn applied to the button's label. See {@link ButtonRotation}. */
    rotation?: ButtonRotation;

    // ── Actions ─────────────────────────────────────────────────────────
    /** Lua code; runs on every click regardless of state direction (Mudlet TAction.mScript). */
    code: string;
    language: 'lua' | 'js';
    /** Command sent on single-state click OR when a two-state button goes UP (Mudlet commandButtonUp). */
    command?: string;
    /** Command sent only when a two-state button goes DOWN (Mudlet commandButtonDown). */
    commandDown?: string;

    /**
     * Mudlet stylesheet text (`<css>`), applied to the button or the toolbar it
     * is on. Only the flat-declaration subset survives the Qt→CSS conversion —
     * pseudo-state selectors (`:hover`, `:pressed`) are dropped.
     */
    styleSheet?: string;
}

/**
 * Whether a trigger colorizes the text it matched. `colorize` is authoritative;
 * a trigger from a profile saved before that field existed falls back to the old
 * rule, where a highlight's presence was itself the switch.
 */
export function isColorizing(t: Pick<TriggerNode, 'colorize' | 'highlight'>): boolean {
    return t.colorize ?? !!t.highlight;
}

// ── Tree utilities ────────────────────────────────────────────────────────────

/**
 * The items that belong in a save: everything except the session-scoped
 * (`temporary`) ones, and anything hanging under them.
 *
 * The descendants matter as much as the temporaries themselves. A permanent
 * item can be parented to a temporary one — Mudlet allows it, and its own
 * specs do it — and that child dies with its parent at the end of the session.
 * Saving it alone would restore an item whose `parentId` names a node that
 * was never written, leaving it orphaned in the tree. Desktop's XMLexport
 * skips a temporary item the same way, subtree and all.
 */
export function persistableNodes<T extends { id: string; parentId: string | null; temporary?: boolean }>(items: T[]): T[] {
    if (!items.some(t => t.temporary || isTempParentRef(t.parentId))) return items;
    const byId = new Map(items.map(t => [t.id, t]));
    const isTemporary = (node: T): boolean => {
        let cur: T | undefined = node;
        const guard = new Set<string>();
        while (cur && !guard.has(cur.id)) {
            if (cur.temporary || isTempParentRef(cur.parentId)) return true;
            guard.add(cur.id);
            cur = cur.parentId ? byId.get(cur.parentId) : undefined;
        }
        return false;
    };
    return items.filter(t => !isTemporary(t));
}

// ── Permanent items under temporary parents ─────────────────────────────────
//
// Desktop Mudlet keeps temporary and permanent items of a kind in ONE tree, and
// a perm*() call resolves its parent by name among both — so
// `permRegexTrigger("c", tostring(tempTriggerId), …)` hangs a permanent trigger
// under a temporary one. The permanent child is an ordinary store node here
// (the editor's tree, enable/disable by name, the engines' loadPerm all work on
// it unchanged), but its parent is not: temporary items live only in their
// engine, keyed by the numeric id the script was handed, and never touch the
// store.
//
// So such a child's `parentId` names its parent in a form no store node can
// carry — `temp:<id>` (store ids are UUIDs) — rather than inventing a store
// node for the temporary parent. That keeps temporary items out of the store
// entirely (no store write, save or re-render per temp item), lets every
// engine tell a temp parent from a missing one by the prefix alone, and makes
// "this node hangs off a temporary item" a property of the node itself:
//
//  - persistableNodes drops it with its whole subtree, as desktop's XMLexport
//    skips a temporary root and so everything under it;
//  - the script editor and the package exporter hide it (see visibleTreeNodes);
//  - when the temporary parent is freed (the deferred cleanup after a kill) the
//    engine reports it and ScriptingEngine removes the subtree from the store,
//    as desktop's ~TTrigger deletes its children with it.

/** Prefix of a `parentId` that names a temporary item rather than a node. */
export const TEMP_PARENT_PREFIX = 'temp:';

/** The `parentId` a permanent child of temporary item `id` carries. */
export function tempParentRef(id: number): string {
    return TEMP_PARENT_PREFIX + id;
}

/** Whether `parentId` names a temporary item (see TEMP_PARENT_PREFIX). */
export function isTempParentRef(parentId: string | null | undefined): parentId is string {
    return typeof parentId === 'string' && parentId.startsWith(TEMP_PARENT_PREFIX);
}

/** The temporary item's id a temp parent ref names, or null for anything else. */
export function tempRefId(parentId: string | null | undefined): number | null {
    if (!isTempParentRef(parentId)) return null;
    const n = Number(parentId.slice(TEMP_PARENT_PREFIX.length));
    return Number.isInteger(n) ? n : null;
}

/**
 * The temporary item a node ultimately hangs off, or null when its whole
 * ancestry is in the store. Temporary items are always roots (no temp* API
 * takes a parent), so this is the top store ancestor's parent ref.
 */
export function tempRootOf<T extends { id: string; parentId: string | null }>(
    node: T,
    byId: ReadonlyMap<string, T>,
): number | null {
    let cur: T | undefined = node;
    const guard = new Set<string>();
    while (cur && !guard.has(cur.id)) {
        if (isTempParentRef(cur.parentId)) return tempRefId(cur.parentId);
        guard.add(cur.id);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    return null;
}

/** The nodes the script editor shows: everything but the permanent items that
 *  hang off a temporary one, which desktop's editor drops along with their
 *  parent's subtree whenever it saves (see TEMP_PARENT_PREFIX). */
export function visibleTreeNodes<T extends { id: string; parentId: string | null }>(items: T[]): T[] {
    if (!items.some(t => isTempParentRef(t.parentId))) return items;
    const byId = new Map(items.map(t => [t.id, t]));
    return items.filter(t => tempRootOf(t, byId) === null);
}

/** Returns true if the item and all its ancestors are enabled. */
export function isEffectivelyEnabled<T extends { id: string; enabled: boolean; parentId: string | null }>(
    item: T,
    allItems: T[],
): boolean {
    const byId = new Map(allItems.map(i => [i.id, i]));
    let node: { enabled: boolean; parentId: string | null } | undefined = item;
    while (node) {
        if (!node.enabled) return false;
        if (!node.parentId) break;
        node = byId.get(node.parentId);
    }
    return true;
}

/**
 * The items in tree order: Mudlet's pre-order walk, each node immediately
 * followed by its whole subtree, siblings in the order the flat array holds
 * them. The flat array alone is not that order — an item added to an older
 * group (`permAlias`/`permKey` into a group made earlier) is appended at the
 * end, after root items created since, while desktop puts it inside its group.
 * An item whose parent is missing is walked as a root where it stands; a
 * malformed cycle is broken rather than dropped.
 */
export function inTreeOrder<T extends { id: string; parentId: string | null }>(items: readonly T[]): T[] {
    const ids = new Set(items.map(i => i.id));
    const children = new Map<string, T[]>();
    for (const item of items) {
        if (!item.parentId || !ids.has(item.parentId)) continue;
        let list = children.get(item.parentId);
        if (!list) children.set(item.parentId, list = []);
        list.push(item);
    }
    const out: T[] = [];
    const seen = new Set<string>();
    const walk = (item: T): void => {
        if (seen.has(item.id)) return;
        seen.add(item.id);
        out.push(item);
        for (const child of children.get(item.id) ?? []) walk(child);
    };
    for (const item of items) {
        if (!item.parentId || !ids.has(item.parentId)) walk(item);
    }
    // Whatever is left hangs off a cycle with no root above it.
    for (const item of items) walk(item);
    return out;
}

/**
 * One-pass build of the set of ids whose item and every ancestor is enabled.
 * Engines iterating large trees should call this once per loadPerm rather than
 * isEffectivelyEnabled per item — that path is O(N²) (rebuilds the id map on
 * every call); this is O(N) amortized via memoization.
 */
export function buildEffectivelyEnabledIds<T extends { id: string; enabled: boolean; parentId: string | null }>(
    items: T[],
    /** Ids that cannot be active whatever their switch says — Mudlet's items
     *  whose code or pattern failed to compile (`Tree::state()` false). They
     *  count as switched off, so their descendants are left out too. */
    blocked?: ReadonlySet<string>,
): Set<string> {
    const byId = new Map<string, T>(items.map(i => [i.id, i]));
    const memo = new Map<string, boolean>();
    const visit = (item: T): boolean => {
        const cached = memo.get(item.id);
        if (cached !== undefined) return cached;
        // Tentatively mark enabled so a malformed cycle resolves rather than
        // recursing forever; overwritten below with the real answer.
        memo.set(item.id, true);
        if (!item.enabled || blocked?.has(item.id)) { memo.set(item.id, false); return false; }
        if (!item.parentId) return true;
        const parent = byId.get(item.parentId);
        const ok = !parent || visit(parent);
        memo.set(item.id, ok);
        return ok;
    };
    const out = new Set<string>();
    for (const item of items) if (visit(item)) out.add(item.id);
    return out;
}

export interface ModalBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

/**
 * Mudlet saveWindowLayout/loadWindowLayout snapshot — frozen copy of the
 * window hints + dock extents at the moment the script called save. A later
 * loadWindowLayout() re-applies these values to the live WindowManager.
 */
export interface WindowLayoutSnapshot {
    hints: Record<string, WindowOpenOptions>;
    dockExtents: Record<string, number>;
}

export interface ScriptEditorBounds extends ModalBounds {
    listWidth?: number;
}

/**
 * Mudlet saved-variables state for one profile (its `<VariablePackage>`).
 * `saveList` is the user-curated set of top-level global names flagged to
 * persist (Mudlet's VarUnit::mSaveList) — this is the configuration the
 * Variables view edits. `values` is the last captured snapshot of those
 * globals' contents, restored into `_G` on the next profile open. Captured
 * fresh from the live Lua state on each profile save, so it can lag the
 * running session between saves without harm.
 */
export interface ProfileVariables {
    saveList: string[];
    values: MudletVariable[];
    /**
     * Variables the user has hidden from the Variables view (Mudlet's
     * `VarUnit::mHiddenVariables`, written as `<HiddenVariables>`). Optional so
     * a profile saved before this existed still parses.
     *
     * Entries are the path as Lua reads it — `myTable.sub`, `myTable[3]` — so a
     * nested key can be hidden too. Mudlet has only ever been observed writing
     * this block empty, so its nested spelling is unverified; a path it does not
     * recognise simply shows the variable there rather than hiding it.
     */
    hidden?: string[];
}

export interface AppSchema {
    connections: MudConnection[];
    /** App-wide preferences that apply regardless of which profile is active
     *  (currently just theme). Settable from both the connection screen and
     *  in-profile settings modal. */
    client: ClientSettings;
    /** Per-profile setting overrides. Scripts (setBorderBottom, setFont, …)
     *  and the in-profile settings modal write here; unset fields fall through
     *  to PROFILE_DEFAULTS so script mutations stay scoped to one profile. */
    connectionProfile: Record<string, Partial<ProfileSettings>>;
    connectionWindowHints: Record<string, Record<string, WindowOpenOptions>>;
    /** Per-connection dock area extents: { left, right, top, bottom } in pixels. */
    connectionDockExtents: Record<string, Record<string, number>>;
    connectionScripts: Record<string, ScriptNode[]>;
    connectionAliases: Record<string, AliasNode[]>;
    connectionTriggers: Record<string, TriggerNode[]>;
    connectionTimers: Record<string, TimerNode[]>;
    connectionKeybindings: Record<string, KeyNode[]>;
    connectionButtons: Record<string, ButtonNode[]>;
    connectionScriptEditorBounds: Record<string, ScriptEditorBounds>;
    connectionModalBounds: Record<string, Record<string, ModalBounds>>;
    connectionPackages: Record<string, PackageManifest[]>;
    /** Per-connection saveWindowLayout snapshot — captured by Lua's
     *  `saveWindowLayout()`, restored by `loadWindowLayout()`. Missing key
     *  means no snapshot exists yet for that connection. */
    connectionLayoutSnapshots: Record<string, WindowLayoutSnapshot>;
    /** Per-connection Mudlet saved-variables (save-list + last captured values).
     *  Persisted in the profile VFS like the automation slices, not localStorage.
     *  Missing key = nothing flagged to save for that profile. */
    connectionVariables: Record<string, ProfileVariables>;
}

export const APP_DEFAULTS: AppSchema = {
    connections: [],
    client: { theme: 'dark' },
    connectionProfile: {},
    connectionWindowHints: {},
    connectionDockExtents: {},
    connectionScripts: {},
    connectionAliases: {},
    connectionTriggers: {},
    connectionTimers: {},
    connectionKeybindings: {},
    connectionButtons: {},
    connectionScriptEditorBounds: {},
    connectionModalBounds: {},
    connectionPackages: {},
    connectionLayoutSnapshots: {},
    connectionVariables: {},
};

/**
 * Reads a single ProfileSettings field for `connectionId`, falling through to
 * PROFILE_DEFAULTS when the profile hasn't set it. Returns the default when
 * `connectionId` is null (no active profile). Designed as a Zustand selector:
 * `useAppStore(s => selectProfileField(s, id, 'fontSize'))`.
 */
export function selectProfileField<K extends keyof ProfileSettings>(
    s: Pick<AppSchema, 'connectionProfile'>,
    connectionId: string | null,
    key: K,
): ProfileSettings[K] {
    if (connectionId) {
        const v = s.connectionProfile[connectionId]?.[key];
        if (v !== undefined) return v as ProfileSettings[K];
    }
    return PROFILE_DEFAULTS[key];
}

/**
 * The proxy parameters a `mud`-mode connection dials with, in the order the
 * proxies read them.
 *
 * Split out so the connection form's preview is built from the same code as the
 * real dial rather than a hand-kept copy of it. The cert-tolerance flags are
 * only sent when actually set, so an older proxy that doesn't understand them
 * still sees a URL it can parse.
 */
function proxyParams(c: MudConnection): [string, string][] {
    const params: [string, string][] = [
        ['host', c.host ?? ''],
        ['port', String(c.port ?? DEFAULT_MUD_PORT)],
    ];
    if (c.tls) {
        params.push(['tls', '1']);
        if (c.sslIgnoreExpired) params.push(['tlsIgnoreExpired', '1']);
        if (c.sslIgnoreSelfSigned) params.push(['tlsIgnoreSelfSigned', '1']);
        if (c.sslIgnoreAll) params.push(['tlsIgnoreAll', '1']);
    }
    return params;
}

/**
 * Append the dial parameters to a proxy base URL.
 *
 * Built with `URL`/`URLSearchParams` rather than string concatenation, which
 * emitted a second `?` for a base that already carried a query — breaking any
 * self-hosted proxy protected by a token in its query string, the natural way
 * to protect one (issue #56). A base we cannot parse is concatenated as before
 * rather than dropped: a profile that somehow holds one should still dial the
 * thing it used to.
 */
export function withProxyParams(base: string, params: [string, string][]): string {
    const trimmed = base.replace(/\/$/, '');
    const q = trimmed.indexOf('?');
    // The base is kept byte-for-byte rather than round-tripped through `URL`,
    // which would canonicalise `wss://proxy.example` to `wss://proxy.example/`
    // and change the URL every existing profile dials for no gain.
    const head = q === -1 ? trimmed : trimmed.slice(0, q);
    const search = new URLSearchParams(q === -1 ? '' : trimmed.slice(q + 1));
    for (const [k, v] of params) search.set(k, v);
    return `${head}?${search.toString()}`;
}

export function connectionUrl(c: MudConnection, userProxyUrl?: string): string {
    if (c.mode === 'mud') {
        return withProxyParams(effectiveProxyUrl(c, userProxyUrl), proxyParams(c));
    }
    return c.url ?? '';
}

/** The proxy a `mud`-mode connection will actually dial, applying the same
 *  precedence as {@link connectionUrl}: per-connection > user's own > brand >
 *  built-in default. */
export function effectiveProxyUrl(c: MudConnection, userProxyUrl?: string): string {
    return (c.proxyUrl?.trim() || userProxyUrl || getBrand().proxyUrl || DEFAULT_PROXY_URL).replace(/\/$/, '');
}

/**
 * Whether a proxy can inspect the game's certificate — and therefore whether
 * the "accept expired / self-signed / all" options mean anything.
 *
 * Only the Node proxy can: it uses `tls.connect` and reads the peer certificate.
 * A Cloudflare Worker cannot, because `cloudflare:sockets` `connect()` exposes
 * no certificate and no way to waive a validation failure — the options would be
 * silently ignored, so the UI disables them instead of pretending.
 *
 * Recognised by the `workers.dev` hostname, which covers anything deployed
 * from `worker/` under its own subdomain — plus the built-in default, which is
 * a Worker on a custom domain and so cannot be recognised by its name at all.
 * Any other Worker on a custom domain can't be told apart from a Node proxy up
 * front; that case is corrected at runtime by the `certInspection: false` flag
 * the proxy reports on `tls.established`.
 */
export function proxyCanInspectCertificates(proxyUrl: string): boolean {
    try {
        // The scheme is ws/wss; URL parses those fine.
        const host = new URL(proxyUrl).hostname.toLowerCase();
        const isDefault = host === new URL(DEFAULT_PROXY_URL).hostname.toLowerCase();
        return !(isDefault || host === 'workers.dev' || host.endsWith('.workers.dev'));
    } catch {
        return true; // unparseable — don't hide controls on a guess
    }
}

export function connectionDisplayAddr(c: MudConnection): string {
    if (c.mode === 'mud') return `${c.host ?? ''}:${c.port ?? 23}`;
    return c.url ?? '';
}

/**
 * Whether `name` is already some other profile's, ignoring case.
 *
 * Case-insensitively, because that is how the scripting API resolves a profile
 * name (`getProfileInformation("ACHAEA")` finds the Achaea profile — Mudlet
 * looks the name up as a folder and the platforms it runs on mostly have
 * case-insensitive ones). Two profiles differing only in case would make those
 * calls pick between them arbitrarily.
 *
 * `exceptId` is the profile being edited, so renaming one to its own name is
 * not a clash.
 */
export function connectionNameTaken(name: string, connections: MudConnection[], exceptId?: string): boolean {
    const wanted = name.trim().toLowerCase();
    if (!wanted) return false;
    return connections.some(c => c.id !== exceptId && c.name.trim().toLowerCase() === wanted);
}

/** The port a `mud`-mode connection falls back to when none was typed — the
 *  Port field's placeholder, and the telnet default both proxies assume. */
export const DEFAULT_MUD_PORT = 23;

export type PortValidation =
    | { ok: true; port: number }
    | { ok: false; reason: 'notANumber' | 'outOfRange'; message: string };

/**
 * Validate what the user typed into a Port field.
 *
 * `parseInt` is not a validator: it stops at the first character it doesn't
 * understand and returns what it read so far, so `1e3` becomes 1, `0x50`
 * becomes 0 and `23abc` becomes 23 — a *different* port from the one typed,
 * saved without a word. So the text is matched against `^\d+$` first, exactly
 * as Mudlet does (`src/dlgConnectionProfiles.cpp:2140-2160`), and only then
 * range-checked. The two messages are Mudlet's, verbatim.
 *
 * The range is the one both proxies already enforce server-side
 * (`proxy/server.ts`, `worker/index.js`) — where the rejection reason never
 * reaches the user, who is instead told the proxy is unreachable.
 *
 * An empty field is accepted as {@link DEFAULT_MUD_PORT}: it is what the
 * placeholder promises, and Mudlet's validator likewise skips an empty port.
 */
export function validatePort(text: string): PortValidation {
    const trimmed = text.trim();
    if (trimmed === '') return { ok: true, port: DEFAULT_MUD_PORT };
    if (!/^\d+$/.test(trimmed)) {
        return {
            ok: false,
            reason: 'notANumber',
            message: 'You have to enter a number. Other characters are not permitted.',
        };
    }
    const port = Number(trimmed);
    if (port < 1 || port > 65535) {
        return {
            ok: false,
            reason: 'outOfRange',
            message: 'Port number must be above zero and below 65535.',
        };
    }
    return { ok: true, port };
}

/** Longest a DNS name may be, and the longest one label in it. Nothing else
 *  stops a 1200-character host being saved and turned into a proxy URL. */
const MAX_HOSTNAME_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;

/** Two or more colons and no brackets: what a user types for an IPv6 literal.
 *  `new URL()` only accepts the bracketed form, so we add them. */
function looksLikeBareIpv6(text: string): boolean {
    return !text.startsWith('[') && (text.match(/:/g)?.length ?? 0) >= 2;
}

/** The host `text` names, or null when it is not a host at all. Mirrors
 *  Mudlet's `QUrl::setHost(url); check.isValid()` (dlgConnectionProfiles.cpp)
 *  using the platform parser we have: anything that survives as *only* a host —
 *  no scheme, path, query, port or credentials — is one. IDNs are accepted and
 *  normalised, as QUrl accepts them. */
function parseHostname(text: string): string | null {
    // Checked before parsing, because the URL parser does not agree with itself
    // about whitespace across engines: Chrome percent-encodes a space into the
    // hostname (`my host` → `my%20host`) and silently deletes a tab, while
    // happy-dom throws. Neither outcome is a host, and silently deleting part of
    // what someone typed is the worse of the two.
    if (/\s/.test(text)) return null;
    const candidate = looksLikeBareIpv6(text) ? `[${text}]` : text;
    let url: URL;
    try {
        url = new URL(`http://${candidate}`);
    } catch {
        return null;
    }
    // `http://achaea.com/path` parses, with the path in `pathname`; `ws://x`
    // parses as scheme `ws` with everything else empty. Neither is a host.
    if (url.pathname !== '/' || url.search || url.hash) return null;
    if (url.username || url.password || url.port) return null;
    if (!url.hostname) return null;
    // Percent-encoding surviving into a hostname means the parser rescued
    // something that was not one.
    if (url.hostname.includes('%')) return null;
    return url.hostname;
}

/** Bracketed by `parseHostname` for the IPv6 case, so this sees `[::1]`. */
function isRawIpAddress(hostname: string): boolean {
    if (hostname.startsWith('[')) return true;
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

export type HostValidation =
    | { ok: true; host: string }
    | { ok: false; reason: 'empty' | 'malformed' | 'tooLong' | 'rawIpWithTls'; message: string };

/**
 * Validate what the user typed into the Host field of a `mud`-mode profile.
 *
 * Nothing used to: `my host with spaces`, `ws://achaea.com`, `achaea.com/path`
 * and a 1200-character string were all accepted and stored verbatim, and only
 * failed much later as the proxy's generic connect error (issue #56). Mudlet
 * refuses them at the dialog, and refuses a raw IP when TLS is ticked because a
 * certificate cannot name one — both messages below are Mudlet's.
 *
 * `tls` is the profile's TLS switch; the raw-IP rule only applies with it on.
 */
export function validateHost(text: string, tls = false): HostValidation {
    const trimmed = text.trim();
    if (trimmed === '') {
        return { ok: false, reason: 'empty', message: 'Please enter the URL or IP address of the Game server.' };
    }
    if (trimmed.length > MAX_HOSTNAME_LENGTH) {
        return {
            ok: false,
            reason: 'tooLong',
            message: `A host name cannot be longer than ${MAX_HOSTNAME_LENGTH} characters.`,
        };
    }
    const hostname = parseHostname(trimmed);
    if (hostname === null) {
        return { ok: false, reason: 'malformed', message: 'Please enter the URL or IP address of the Game server.' };
    }
    if (!hostname.startsWith('[') && hostname.split('.').some(label => label.length > MAX_LABEL_LENGTH)) {
        return {
            ok: false,
            reason: 'tooLong',
            message: `Each part of a host name cannot be longer than ${MAX_LABEL_LENGTH} characters.`,
        };
    }
    if (tls && isRawIpAddress(hostname)) {
        return {
            ok: false,
            reason: 'rawIpWithTls',
            message: 'Secure connections need a host name — a certificate cannot identify a game server by IP address.',
        };
    }
    return { ok: true, host: trimmed };
}

export type UrlValidation =
    | { ok: true; url: string; insecure: boolean }
    | { ok: false; reason: 'empty' | 'malformed' | 'wrongScheme'; message: string };

/**
 * Validate the URL of a `websocket`-mode profile.
 *
 * `http://example.com`, `not a url` and `javascript:alert(1)` all used to save
 * without complaint, and the `ws://`-on-`https://` case only surfaced on
 * Connect as the browser's own "An insecure WebSocket connection may not be
 * initiated from a page loaded over HTTPS." The scheme is decidable here, so it
 * is decided here.
 *
 * `insecure` reports the one case that is well-formed but cannot work from this
 * page — `ws://` served over `https://` — so the caller can warn rather than
 * refuse: it is correct on an `http://` dev server, and the page's own scheme
 * is not the URL's fault.
 */
export function validateWsUrl(text: string, pageProtocol = typeof location === 'undefined' ? 'https:' : location.protocol): UrlValidation {
    const trimmed = text.trim();
    if (trimmed === '') {
        return { ok: false, reason: 'empty', message: 'Please enter the WebSocket URL of the game server.' };
    }
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return {
            ok: false,
            reason: 'malformed',
            message: 'That is not a URL. A WebSocket address looks like wss://mud.example.com:4000.',
        };
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
        return {
            ok: false,
            reason: 'wrongScheme',
            // `url.protocol` keeps its colon and no slashes — appending `//`
            // produced "not javascript://" for a scheme that has none, and
            // "not example.com://" for a bare host:port the parser read as a
            // scheme, which is exactly the mistake worth naming.
            message: `A WebSocket URL has to start with wss:// or ws://, not ${url.protocol}`,
        };
    }
    return { ok: true, url: trimmed, insecure: url.protocol === 'ws:' && pageProtocol === 'https:' };
}

export type ProxyValidation =
    | { ok: true; url: string; insecure: boolean }
    | { ok: false; reason: 'malformed' | 'relative' | 'wrongScheme' | 'hasQuery'; message: string };

/**
 * Validate the per-profile proxy override. Empty is valid — it means "use the
 * default".
 *
 * Three things used to go wrong silently (issue #56): a bare `proxy.example`
 * resolved *relative to the page*, so the profile dialed
 * `https://mudlet-web.mudlet.org/proxy.example?host=…`; an `http://` override
 * could only ever fail as mixed content; and an override already carrying a
 * query string — the natural way to put a token on a self-hosted proxy — was
 * concatenated into a second `?`, which no server can parse. The query case is
 * now supported rather than rejected ({@link connectionUrl} merges parameters),
 * so it is only reported here when the URL is otherwise unusable.
 */
export function validateProxyUrl(text: string, pageProtocol = typeof location === 'undefined' ? 'https:' : location.protocol): ProxyValidation {
    const trimmed = text.trim();
    if (trimmed === '') return { ok: true, url: '', insecure: false };
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
        return {
            ok: false,
            reason: 'relative',
            message: 'Include the scheme — a proxy address has to start with wss:// or ws://.',
        };
    }
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return { ok: false, reason: 'malformed', message: 'That is not a URL.' };
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
        return {
            ok: false,
            reason: 'wrongScheme',
            message: `A proxy address has to start with wss:// or ws://, not ${url.protocol}`,
        };
    }
    return { ok: true, url: trimmed, insecure: url.protocol === 'ws:' && pageProtocol === 'https:' };
}

/**
 * `name` if no other profile has it, otherwise the first free `name (2)`,
 * `name (3)`, … — the same shape Mudlet gives a profile copied over an existing
 * one.
 *
 * A last line of defence for the paths that create a profile without a form to
 * validate: importing a Mudlet folder or zip, seeding a brand's profile, or
 * starting a bundled game. Those must not fail on a name clash, but they must
 * not produce two profiles sharing a name either — `getProfiles()` is keyed by
 * name and would silently return only one of them, and every name-addressed
 * script API would resolve to whichever came first.
 */
export function uniqueConnectionName(name: string, connections: MudConnection[], exceptId?: string): string {
    const base = name.trim();
    if (!connectionNameTaken(base, connections, exceptId)) return base;
    for (let n = 2; ; n++) {
        const candidate = `${base} (${n})`;
        if (!connectionNameTaken(candidate, connections, exceptId)) return candidate;
    }
}
