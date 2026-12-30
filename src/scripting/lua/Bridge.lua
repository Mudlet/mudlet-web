matches = {}; multimatches = {}

-- ── Mudlet Web's own Lua, seen from a script, is C ─────────────────────────
-- Everything desktop Mudlet implements in C — its API, io, lfs, utf8, rex,
-- yajl, luasql, lpeg — is Lua here: this file and the shims LuaRuntime loads
-- after it. All of them are compiled under one chunk name, "=[C]" (see
-- LuaRuntime.INTERNAL_CHUNK), and the two places a script can see the
-- difference are made to report what desktop would:
--   * `error` in that code is a chunk-local one (LuaRuntime prepends it, on
--     line 1 so line numbers stay put) that never adds a "[C]:123:" position,
--     as a lua_error from C adds none — so `tempTimer: bad argument #1 ...`
--     reads the same on both;
--   * debug.getinfo / getlocal / setlocal / traceback (installed below) show
--     each run of it as one C frame, and the entry-point plumbing under a
--     callback not at all.
local __mudlet_INTERNAL = '=[C]'
local __mudlet_rawGetinfo = debug.getinfo
local __mudlet_rawRunning = coroutine.running
-- Chunk names of Mudlet Web frames a script never sees at all, and that split
-- the run of Mudlet Web frames around them in two, as a lua_pcall from C into
-- a C function shows desktop two C frames: the filter a script's debug hook
-- runs under, and __mudlet_cpcall, which hides the pcall it makes as well.
local __mudlet_HIDDEN = '=[C] hidden'
local __mudlet_CPCALL = '=[C] cpcall'
local __mudlet_hookVisible

do
    local raw = {
        getinfo = debug.getinfo, traceback = debug.traceback,
        getlocal = debug.getlocal, setlocal = debug.setlocal,
    }
    local rawGetinfo, rawRunning, INTERNAL = __mudlet_rawGetinfo, __mudlet_rawRunning, __mudlet_INTERNAL
    local floor = math.floor

    local HIDDEN, CPCALL = __mudlet_HIDDEN, __mudlet_CPCALL
    local function internal(info)
        return info ~= nil and info.source == INTERNAL and info.what ~= 'C'
    end

    -- Rewrite (in place) the fields a getinfo table carries so they describe
    -- a C function, as lua_getinfo does for one.
    local function asC(info)
        if info.source ~= nil then
            info.source = INTERNAL
            info.short_src = '[C]'
            info.what = 'C'
            info.linedefined = -1
            info.lastlinedefined = -1
        end
        if info.currentline ~= nil then info.currentline = -1 end
        if info.nups ~= nil then info.nups = 0 end
        info.activelines = nil
        return info
    end

    -- The stack of `co` (or the current thread, from level `first` counted
    -- from this function) as desktop would have it. Each entry is
    -- { idx = position in the real walk (1 = level `first`), asC, blank,
    -- info = 'Snl' info ready to print }. A run of Mudlet Web frames — with any
    -- real C frames inside it — becomes one C frame named the way its
    -- outermost frame was called; a run at the bottom of the stack (the
    -- entry-point plumbing a callback runs under) is dropped; and a script
    -- frame called from Mudlet Web code loses its name, as a function called
    -- from C has none.
    local function virtualStack(co, first)
        local infos, n = {}, 0
        while true do
            local info
            if co then info = rawGetinfo(co, first + n, 'Snl') else info = rawGetinfo(first + n, 'Snl') end
            if not info then break end
            n = n + 1
            infos[n] = info
        end
        -- Hidden frames are left out, and so is the pcall a __mudlet_cpcall
        -- frame makes; neither joins a run, so the frames either side of them
        -- stay apart.
        local hidden = {}
        for k = 1, n do
            local source = infos[k].source
            if source == HIDDEN then
                hidden[k] = true
            elseif source == CPCALL then
                hidden[k] = true
                if k > 1 and infos[k - 1].what == 'C' then hidden[k - 1] = true end
            end
        end
        -- Tail-call placeholders join a run too: desktop's C never tail-calls,
        -- and __exec is reached by one.
        local function joins(info)
            return internal(info) or info.what == 'C' or info.what == 'tail'
        end
        local out, i = {}, 1
        while i <= n do
            local info = infos[i]
            if hidden[i] then
                i = i + 1
            elseif joins(info) then
                local j, sawInternal = i, internal(info)
                while j < n and not hidden[j + 1] and joins(infos[j + 1]) do
                    j = j + 1
                    if internal(infos[j]) then sawInternal = true end
                end
                if not sawInternal then
                    for k = i, j do out[#out + 1] = { idx = k, info = infos[k] } end
                elseif j == n then
                    break
                else
                    local outer = j
                    while infos[outer].what == 'tail' do outer = outer - 1 end
                    out[#out + 1] = { idx = outer, asC = true, info = asC(infos[outer]) }
                end
                i = j + 1
            else
                local blank = i < n and (internal(infos[i + 1]) or hidden[i + 1])
                if blank then info.namewhat, info.name = '', nil end
                out[#out + 1] = { idx = i, blank = blank, info = info }
                i = i + 1
            end
        end
        return out
    end

    local function isCurrent(co)
        return co == nil or co == rawRunning()
    end

    -- Whether the frame a debug hook fired in (level 2 of the hook) is one a
    -- script sees: a frame of its own, or the outermost of a run of Mudlet Web
    -- frames, which stands for the C function desktop would have run there.
    -- The frames inside such a run are C on desktop, where no hook fires.
    -- Called by that filter, so the event's frame is level 4 of virtualStack.
    __mudlet_hookVisible = function()
        local stack = virtualStack(nil, 4)
        return stack[1] ~= nil and stack[1].idx == 1
    end

    -- pcall(f, ...) as desktop's C makes a lua_pcall: f runs as a frame of its
    -- own under the C function that called it, rather than inside the run of
    -- Mudlet Web frames that called it. Two results at most.
    __mudlet_cpcall = loadstring([[
        local pcall = ...
        return function(f, ...)
            local ok, v = pcall(f, ...)
            return ok, v
        end
    ]], CPCALL)(pcall)

    local function toLevel(v)
        if type(v) == 'number' then return v end
        if type(v) == 'string' then return tonumber(v) end
        return nil
    end

    function debug.getinfo(...)
        local nargs = select('#', ...)
        local a, b, c = ...
        local co, f, what
        if type(a) == 'thread' then co, f, what = a, b, c else f, what = a, b end
        if isCurrent(co) then co = nil end
        if type(f) == 'function' then
            local info
            if co then info = raw.getinfo(co, f, what or 'flnSu') else info = raw.getinfo(f, what or 'flnSu') end
            if info and internal(rawGetinfo(f, 'S')) then asC(info) end
            return info
        end
        local lvl = toLevel(f)
        if lvl == nil then
            -- Not a level or a function: the stock function raises its own error.
            if type(a) == 'thread' then return raw.getinfo(a, b, c) end
            if nargs >= 2 then return raw.getinfo(a, b) end
            return raw.getinfo(a)
        end
        lvl = lvl >= 0 and floor(lvl) or -floor(-lvl)
        what = what or 'flnSu'
        if lvl < 0 then return nil end
        if lvl == 0 and not co then
            -- getinfo itself, a C function on desktop.
            local info = raw.getinfo(1, what)
            if info then
                asC(info)
                if info.func ~= nil then info.func = debug.getinfo end
            end
            return info
        end
        local stack = virtualStack(co, co and 0 or 3)
        local e = stack[co and lvl + 1 or lvl]
        if not e then return nil end
        local info
        if co then info = raw.getinfo(co, e.idx - 1, what) else info = raw.getinfo(e.idx + 1, what) end
        if not info then return nil end
        if e.asC then asC(info) end
        if e.blank and info.namewhat ~= nil then info.namewhat, info.name = '', nil end
        return info
    end

    -- getlocal / setlocal count levels the way getinfo now does, so code that
    -- walks the stack with one and reads locals with the other (StringUtils'
    -- f() interpolation does) lands on the same frame.
    local function localAccess(name, ...)
        local a = ...
        local co, base = nil, 0
        if type(a) == 'thread' then co, base = a, 1 end
        if isCurrent(co) then co = nil end
        local lvl = toLevel((select(base + 1, ...)))
        if lvl == nil or lvl < 1 then return nil end
        lvl = floor(lvl)
        -- virtualStack from 4: localAccess sits between it and the caller.
        local stack = virtualStack(co, co and 0 or 4)
        local e = stack[co and lvl + 1 or lvl]
        if not e then
            error("bad argument #" .. (base + 1) .. " to '" .. name .. "' (level out of range)", 0)
        end
        return e, co, base
    end
    function debug.getlocal(...)
        local e, co, base = localAccess('getlocal', ...)
        if e == nil then return raw.getlocal(...) end
        local n = select(base + 2, ...)
        if co then return raw.getlocal(co, e.idx - 1, n) end
        return raw.getlocal(e.idx + 1, n)
    end
    function debug.setlocal(...)
        local e, co, base = localAccess('setlocal', ...)
        if e == nil then return raw.setlocal(...) end
        local n, v = select(base + 2, ...)
        if co then return raw.setlocal(co, e.idx - 1, n, v) end
        return raw.setlocal(e.idx + 1, n, v)
    end

    -- Lua 5.1's db_errorfb, over the stack virtualStack describes.
    local LEVELS1, LEVELS2 = 12, 10
    function debug.traceback(...)
        local args = { n = select('#', ...), ... }
        local base, co = 0, nil
        if type(args[1]) == 'thread' then co, base = args[1], 1 end
        local current = isCurrent(co)
        local top = args.n
        local level = toLevel(args[base + 2])
        if level ~= nil then
            level = level >= 0 and floor(level) or -floor(-level)
            top = base + 1
        else
            level = current and 1 or 0
        end
        local msg = args[base + 1]
        local head
        if top == base then
            head = ''
        elseif type(msg) ~= 'string' and type(msg) ~= 'number' then
            return msg
        else
            head = msg .. '\n'
        end
        local stack, offset
        if current then
            stack, offset = virtualStack(nil, 3), 0
        else
            stack, offset = virtualStack(co, 0), 1
        end
        local self
        if current then
            -- Level 0 is traceback itself, a C function on desktop.
            self = asC(raw.getinfo(1, 'Snl'))
        end
        local function frame(v)
            if v < 0 then return nil end
            if current and v == 0 then return self end
            local e = stack[v + offset]
            return e and e.info
        end
        local parts, firstpart = { head, 'stack traceback:' }, true
        while frame(level) do
            level = level + 1
            if level > LEVELS1 and firstpart then
                if not frame(level + LEVELS2) then
                    level = level - 1
                else
                    parts[#parts + 1] = '\n\t...'
                    while frame(level + LEVELS2) do level = level + 1 end
                end
                firstpart = false
            else
                local ar = frame(level - 1)
                local s = '\n\t' .. ar.short_src .. ':'
                if ar.currentline > 0 then s = s .. ar.currentline .. ':' end
                if ar.namewhat ~= '' then
                    s = s .. " in function '" .. tostring(ar.name) .. "'"
                elseif ar.what == 'main' then
                    s = s .. ' in main chunk'
                elseif ar.what == 'C' or ar.what == 'tail' then
                    s = s .. ' ?'
                else
                    s = s .. ' in function <' .. ar.short_src .. ':' .. ar.linedefined .. '>'
                end
                parts[#parts + 1] = s
            end
        end
        return table.concat(parts)
    end
end

-- ── math.random: glibc's rand() ─────────────────────────────────────────────
-- Lua 5.1's math.random is `rand() % RAND_MAX / RAND_MAX` and math.randomseed
-- is `srand(seed)`, so a seeded sequence is whatever the C library's rand()
-- makes of it. Desktop links glibc, whose rand() is random(3) — the TYPE_3
-- additive feedback generator, 31 words of state. Emscripten's libc has a
-- different generator, so the same seed gave different numbers here; this is
-- glibc's random_r/srandom_r (stdlib/random_r.c) step for step. Nothing on
-- desktop seeds it at startup, so it starts from srand(1), glibc's default.
do
    -- luaL_argerror / luaL_error raise these: positioned at the calling line.
    local lualError = __mudlet_lual_error
    local floor = math.floor
    local DEG, SEP, TWO32, RAND_MAX = 31, 3, 4294967296, 2147483647
    local state, fptr, rptr = {}, SEP + 1, 1

    local function rand()
        local val = (state[fptr] + state[rptr]) % TWO32
        state[fptr] = val
        fptr = fptr + 1
        if fptr > DEG then
            fptr = 1
            rptr = rptr + 1
        else
            rptr = rptr + 1
            if rptr > DEG then rptr = 1 end
        end
        return floor(val / 2)
    end

    local function srand(seed)
        seed = seed % TWO32
        if seed == 0 then seed = 1 end
        state[1] = seed
        -- int32_t word = seed: the Park–Miller steps run on the signed value.
        local word = seed >= 2147483648 and seed - TWO32 or seed
        for i = 2, DEG do
            local hi = word >= 0 and floor(word / 127773) or -floor(-word / 127773)
            local lo = word - hi * 127773
            word = 16807 * lo - 2836 * hi
            if word < 0 then word = word + 2147483647 end
            state[i] = word % TWO32
        end
        fptr, rptr = SEP + 1, 1
        for _ = 1, DEG * 10 do rand() end
    end
    srand(1)

    -- luaL_checkint: a number (or numeric string), truncated to an int.
    local function checkint(v, n, fname)
        local x = tonumber(v)
        if x == nil then
            lualError("bad argument #" .. n .. " to '" .. fname .. "' (number expected, got "
                .. (v == nil and 'no value' or type(v)) .. ")")
        end
        return x >= 0 and floor(x) or -floor(-x)
    end

    function math.random(...)
        local n = select('#', ...)
        local r = (rand() % RAND_MAX) / RAND_MAX
        if n == 0 then return r end
        if n == 1 then
            local u = checkint((...), 1, 'random')
            if u < 1 then lualError("bad argument #1 to 'random' (interval is empty)") end
            return floor(r * u) + 1
        end
        if n == 2 then
            local l, u = ...
            l, u = checkint(l, 1, 'random'), checkint(u, 2, 'random')
            if l > u then lualError("bad argument #2 to 'random' (interval is empty)") end
            return floor(r * (u - l + 1)) + l
        end
        lualError("wrong number of arguments")
    end

    -- luaL_checkint is (int)(ptrdiff_t)x: on x86-64 a value past the 64-bit
    -- range (inf, nan, 1e300) converts to INT64_MIN, whose low 32 bits are 0 —
    -- which srand treats as 1, glibc's default seed.
    function math.randomseed(seed)
        local x = checkint(seed, 1, 'randomseed')
        if x ~= x or x >= 2 ^ 63 or x < -2 ^ 63 then x = 0 end
        srand(x)
    end
end

-- The globals TLuaInterpreter::initLuaGlobals sets on the interpreter state
-- before anything else runs. SESSION is the host's id — 1 for the first
-- profile opened, and a browser tab only ever holds one.
SESSION = 1
SCRIPT_NAME = "Global Lua Session Interpreter"
SCRIPT_ID = -1

-- Mudlet setActiveProfile(name): bring an open profile's tab to the front →
-- true, or false plus why not. The name matches case-insensitively, as
-- MudletApp::getCanonicalProfileName does.
function setActiveProfile(name)
    local s = __mudlet_str(name)
    if s == nil then
        error("setActiveProfile: bad argument #1 type (profile name as string expected, got "
            .. type(name) .. "!)")
    end
    local err = __setActiveProfile(s)
    if err then return false, err end
    return true
end

-- Mudlet setMapPerspective(r, theta, phi) / shiftMapPerspective(verticalAngle,
-- horizontalAngle, rotationAngle): aim the 3D map's camera. Desktop checks the
-- three numbers, then that they are finite, then that a map is open, and then
-- asks the view, which refuses unless the modern 3D view is the one showing.
-- This client has only the 2D map, so that is as far as either gets: with the
-- 3D view asked for (show3dMapView and the modern-mapper experiment) the
-- refusal is desktop's for a view that could not start for want of an OpenGL
-- 3.3 context — which is the truth of a browser here — and otherwise that the
-- modern 3D view is not showing.
do
    local function perspective(fname, names, finiteMessage, ...)
        for i = 1, 3 do
            local v = select(i, ...)
            if __mudlet_num(v) == nil then
                error(fname .. ": bad argument #" .. i .. " type (" .. names[i]
                    .. " as number expected, got " .. type(v) .. "!)")
            end
        end
        for i = 1, 3 do
            local v = __mudlet_num((select(i, ...)))
            if v ~= v or v == math.huge or v == -math.huge then
                return nil, finiteMessage
            end
        end
        if not __mudlet_mapper_open() then
            -- warnArgumentValue: the message alone, no function name.
            return nil, "you haven't opened a map yet"
        end
        if getConfig("show3dMapView") and getConfig("experiment.3dmap.modernmapper") then
            return nil, "the modern 3D map view could not start: could not create an OpenGL 3.3 context"
        end
        return nil, "the modern 3D map view is not showing"
    end
    function setMapPerspective(...)
        return perspective("setMapPerspective", { "r", "theta", "phi" },
            "r, theta and phi must be finite numbers", ...)
    end
    function shiftMapPerspective(...)
        return perspective("shiftMapPerspective", { "verticalAngle", "horizontalAngle", "rotationAngle" },
            "the angles must be finite numbers", ...)
    end
end

-- getPath populates speedWalkPath/Dir/Weight (cleared on every call). They are
-- not predeclared: desktop leaves them nil until the first getPath, and a
-- script's `if speedWalkPath then` has to give the same answer here.

-- Mudlet getPath(from, to) — A* over the map graph. A non-number roomID is a
-- Lua argument error, raised before anything is touched (TLuaInterpreter's
-- getVerifiedInt). Otherwise always clears the three speedWalk* globals; on
-- success repopulates them 1-indexed and returns (true, totalWeight). An
-- unknown roomID returns (nil, errMsg); no path returns (false, -1, errMsg) —
-- matching Mudlet's multi-return.
function getPath(from, to)
    if tonumber(from) == nil then
        error("getPath: bad argument #1 type (starting roomID as number expected, got "
            .. type(from) .. "!)", 2)
    end
    if tonumber(to) == nil then
        error("getPath: bad argument #2 type (target roomID as number expected, got "
            .. type(to) .. "!)", 2)
    end
    speedWalkPath, speedWalkDir, speedWalkWeight = {}, {}, {}
    local res = __getPath(from, to)
    if type(res) == 'string' then
        return nil, res
    end
    if type(res) ~= 'table' then
        return false, -1,
            "getPath: no path found from the roomID " .. tostring(__mudlet_int(from))
            .. " to roomID " .. tostring(__mudlet_int(to)) .. "!"
    end
    -- JS hands the three step lists over as 0-indexed arrays (wasmoon convention).
    -- Room ids and step weights are stringified to match Mudlet, which fills
    -- these tables from QStringLists built with QString::number (Host.cpp);
    -- speedWalkDir is already made of direction/command strings.
    local p, d, w = res.path, res.dirs, res.weights
    if type(p) == 'table' then
        local i = 0
        while p[i] ~= nil do
            speedWalkPath[i + 1]   = tostring(p[i])
            speedWalkDir[i + 1]    = d[i]
            speedWalkWeight[i + 1] = tostring(w[i])
            i = i + 1
        end
    end
    return true, res.totalWeight or 0
end

-- Mudlet getPlayerRoom() — the player's room id, or (nil, errMsg) when there
-- is none. The JS side hands back the id or the message.
function getPlayerRoom()
    local r = __getPlayerRoom()
    if type(r) == 'number' then return r end
    return nil, r
end

-- Mudlet centerview(roomID) — center the map on a room and set it as the
-- player's current room (getPlayerRoom). On an unknown room id Mudlet does not
-- move the view or touch the player room; it returns (nil, errMsg). The JS side
-- returns false in that case, so translate it here.
-- A second argument aims a secondary map window instead: that view centres on
-- the room and the player stays where they are.
-- Before any map has been opened desktop refuses outright (warnArgumentValue:
-- the message alone) and records no location, so a later getPlayerRoom()
-- still has no room to report.
function centerview(roomID, viewID)
    if not __mudlet_mapper_open() then
        return nil, "you haven't opened a map yet"
    end
    local r = __centerview(roomID, viewID)
    if type(r) == 'string' then return nil, "centerview: " .. r end
    if r then return true end
    return nil, "centerview: number " .. tostring(roomID) .. " is not a valid room id."
end

-- Mudlet Host::startSpeedWalk — hand an assembled path over to the mapper.
-- Mudlet never walks a path itself: gotoRoom and the 2D map's double-click
-- gesture both fill speedWalkPath/Dir/Weight and then call the global
-- doSpeedWalk, which a mapper package defines (mudlet-mapper.xml,
-- generic_mapper.xml) and which owns the pacing, balance/lag checks, off-path
-- recovery and the arrival message. Mudlet's mLuaInterpreter.call swallows an
-- error raised in there (it lands in the error console) and the caller still
-- returns its own result, so pcall + printError here.
function __mudlet_do_speedwalk()
    if type(doSpeedWalk) ~= 'function' then
        -- No mapper package installed, so nothing owns the walk. Mudlet errors
        -- with "attempt to call a nil value" and the player simply doesn't
        -- move; Mudlet Web instead sends the directions in order — what gotoRoom did
        -- before it delegated — so mapper-less profiles keep working.
        for i = 1, #speedWalkDir do
            send(speedWalkDir[i])
        end
        return
    end
    local ok, err = pcall(doSpeedWalk)
    if not ok then
        printError("doSpeedWalk: " .. tostring(err))
    end
end

-- Mudlet gotoRoom(targetRoomID) — pathfind from the player's current room to
-- the target and hand the path to the mapper (TLuaInterpreter::gotoRoom →
-- Host::startSpeedWalk). Returns true once the walk is handed over, (nil,
-- errMsg) for an invalid target or an unknown current room, or (false, errMsg)
-- when no path exists.
--
-- Deviation from Mudlet: an unknown current room is reported as such. Mudlet
-- pathfinds from room 0 and reports the generic "no path found"; naming the
-- real cause saves a debugging session, and the value stays falsy either way.
function gotoRoom(targetRoomID)
    local from = __getPlayerRoomId()
    if not from then
        return nil, "gotoRoom: the current room is unknown (use centerview to set it first)"
    end
    if not roomExists(targetRoomID) then
        return nil, "gotoRoom: number " .. tostring(targetRoomID) .. " is not a valid target roomID"
    end
    -- TLuaInterpreter::gotoRoom's csmPathfindingInExitWeightFilter: refused
    -- before the path (or the speedwalk tables) are touched
    if __mudlet_map_graph_building() then
        return nil, "a path cannot be found from inside an exit weight filter"
    end
    local ok = getPath(from, targetRoomID)
    if not ok then
        speedWalkPath, speedWalkDir, speedWalkWeight = {}, {}, {}
        return false, "gotoRoom: no path found from current room to room with id " .. tostring(targetRoomID)
    end
    __mudlet_do_speedwalk()
    return true
end

-- The map's double-click-to-walk gesture (Mudlet T2DMap::initiateSpeedWalk).
-- MapPanel resolves the double-clicked room and the player's room, and
-- WindowManager.startSpeedWalk calls in here through LuaRuntime.
--
-- `mudlet.custom_speedwalk` lets a mapper do its own pathfinding: it gets the
-- endpoints in speedWalkFrom/speedWalkTo and no path is computed for it (Mudlet
-- checks for a real boolean, so `== true`). Otherwise the path is computed here
-- and a failure prints Mudlet's mapper message. `from` is -1 when the player
-- room is unknown, which simply finds no path — as in Mudlet, where the missing
-- profile entry pathfinds from room 0.
function __mudlet_start_speedwalk(from, to)
    if mudlet and mudlet.custom_speedwalk == true then
        speedWalkFrom, speedWalkTo = from, to
        __mudlet_do_speedwalk()
        return true
    end
    if not getPath(from, to) then
        -- Mudlet prints this through printSystemMessage, which Mudlet Web has no
        -- equivalent of; the mapper packages echo their own notices the same way.
        cecho("<red>Mapper: Cannot find a path from " .. tostring(from)
            .. " to " .. tostring(to) .. " using known exits.\n")
        return false
    end
    __mudlet_do_speedwalk()
    return true
end

-- wasmoon pushes JS arrays 0-indexed in Lua (Object.keys → numeric keys
-- 0..n-1), so unpack as t[0], t[1], ... not t[1], t[2], ...
-- An unknown room yields three nils (Mudlet pushes nothing at all), not false —
-- callers destructure `local x, y, z = getRoomCoordinates(id)`.
function getRoomCoordinates(id)
    local t = __getRoomCoordinates(id)
    if t then return t[0], t[1], t[2] end
    return nil, nil, nil
end

-- Mudlet getBorderColor() → r, g, b. __getBorderColor returns a JS array
-- (0-indexed in Lua, as above) that always has three channels.
function getBorderColor()
    local t = __getBorderColor()
    return t[0], t[1], t[2]
end

-- Mudlet setBorderColor(r, g, b) → true, or nil and the first channel outside
-- 0-255 (the colour is then left as it was).
do
    local _raw = setBorderColor
    function setBorderColor(r, g, b, ...)
        for _, c in ipairs({{"red", r}, {"green", g}, {"blue", b}}) do
            local v = tonumber(c[2])
            if v and (v < 0 or v > 255) then
                return nil, string.format("%s value %s needs to be between 0-255", c[1], math.floor(v))
            end
        end
        _raw(r, g, b, ...)
        return true
    end
end

-- Mudlet getSubsystemMemoryStats() → table. The JS primitive supplies heap
-- figures and subsystem counts; collectgarbage("count") (Kb of live Lua data)
-- is only observable from Lua, so we fold it in here under Mudlet's own two
-- names for it.
function getSubsystemMemoryStats()
    local t = __getSubsystemMemoryStats()
    local kb = collectgarbage("count")
    t.lua_heap_kb = kb
    t.lua_heap_mb = kb / 1024
    return t
end

-- Cached so Geyser's reposition cascade — which resolves every percentage
-- constraint against the root window via getMainWindowSize() — reads a Lua local
-- instead of crossing into JS (and forcing a getBoundingClientRect) once per
-- widget. A full pane-tree reposition calls this hundreds of times while the
-- window size is constant. The cache (__mws_w/__mws_h globals) is dropped on
-- the authoritative size-change signal: LuaRuntime.emitEvent clears it right
-- before raising sysWindowResizeEvent, so Geyser's reposition handler — which
-- runs on that same event — re-primes it with the current size on its first
-- read. It is not primed from the event's own width/height: as in Mudlet, those
-- are the console area inside the borders, not the window size reported here.
function getMainWindowSize()
    if __mws_w == nil then
        local t = __getMainWindowSize()
        __mws_w, __mws_h = t[0], t[1]
    end
    return __mws_w, __mws_h
end

-- Mudlet `getMainWindowInfo()`: the main window's size in logical pixels and
-- the classes a layout picks from (the breakpoints are Material's window size
-- classes, which desktop uses too), with what the pointer can do. It reads the
-- same rectangle getMainWindowSize() reports; a browser's CSS pixels are
-- already logical, so pixelScale is 1 and the two agree exactly. A new table
-- every call, so a script that edits one cannot change the next.
function getMainWindowInfo()
    local w, h = getMainWindowSize()
    local env = __getMainWindowEnv()
    local scale = 1
    local width, height = w / scale, h / scale
    return {
        width = width,
        height = height,
        widthClass = __mudlet_width_class(width),
        heightClass = __mudlet_height_class(height),
        orientation = height >= width and "portrait" or "landscape",
        pointer = env.pointer,
        hover = env.hover,
        devicePixelRatio = env.devicePixelRatio,
        pixelScale = scale,
    }
end

function __mudlet_width_class(width)
    return width < 600 and "compact" or width < 840 and "medium" or "expanded"
end

function __mudlet_height_class(height)
    return height < 480 and "compact" or height < 900 and "medium" or "expanded"
end

-- Mudlet `setAdaptiveLayout(owner, adaptive)`: a package declaring that it lays
-- itself out for any window shape, so the app need not hold the main window to
-- a desktop shape on its behalf. A browser tab's main window is always the
-- shape of the tab, so there is nothing to hold; the declaration is recorded
-- (per owner, as desktop keys it) and changes nothing on screen.
__mudlet_adaptive_owners = __mudlet_adaptive_owners or {}
function setAdaptiveLayout(owner, adaptive)
    if type(owner) ~= "string" then
        error("setAdaptiveLayout: bad argument #1 type (owner as string expected, got " .. type(owner) .. "!)", 2)
    end
    if type(adaptive) ~= "boolean" then
        error("setAdaptiveLayout: bad argument #2 type (adaptive as boolean expected, got " .. type(adaptive) .. "!)", 2)
    end
    if owner == "" then
        return nil, "owner must not be an empty string"
    end
    __mudlet_adaptive_owners[owner] = adaptive or nil
    return true
end

-- Skip the Lua->JS crossing for moveWindow/resizeWindow when the geometry is
-- unchanged. Measured: with getMainWindowSize cached, these two calls are ~54%
-- of a reposition's cost (~2.4us of wasmoon marshalling each, ~2 per widget). A
-- Geyser reflow — closing a pane runs organize()+reposition()+_notifyAllReposition
-- over the whole tree — re-issues move/resize for every widget, but most land on
-- coordinates the widget already holds (the unaffected panes don't actually move).
-- Caching last-applied geometry per window name and dropping no-ops removes that
-- half on reflow-heavy ops. Safe because every other call that writes widget
-- geometry from Lua — the create*/delete* family and setWindow — drops the
-- name's entry (__mudlet_forget_geometry below), and Geyser creates every widget
-- at its computed position, so a cache hit always means the widget is already
-- there.
__mwGeo = {}

-- Drop a name's cached geometry. Every call that creates or destroys a widget
-- has to do this, because both write geometry straight to JS without going
-- through the cached setters above — leave a stale entry behind and the next
-- moveWindow/resizeWindow to the widget's *previous* coordinates looks like a
-- no-op and is skipped, stranding it at whatever size it was created with. That
-- is not only a delete-then-recreate problem: createMiniConsole on an existing
-- name repositions it too.
function __mudlet_forget_geometry(name)
    if type(name) == 'string' then __mwGeo[name] = nil end
end

do
    local geo = __mwGeo
    local _moveWindow, _resizeWindow = moveWindow, resizeWindow
    function moveWindow(name, x, y)
        local g = geo[name]
        if g and g.x == x and g.y == y then return end
        if g then g.x = x; g.y = y else geo[name] = { x = x, y = y } end
        return _moveWindow(name, x, y)
    end
    function resizeWindow(name, w, h)
        local g = geo[name]
        if g and g.w == w and g.h == h then return end
        if g then g.w = w; g.h = h else geo[name] = { w = w, h = h } end
        return _resizeWindow(name, w, h)
    end
end

-- Mudlet addCustomLine(roomID, id_to, direction, style, color, arrow). The
-- id_to (target room id OR list of {x,y,z} points) and color ({r,g,b}) tables
-- are flattened here — wasmoon's LuaTable proxy doesn't iterate reliably from
-- JS. Encodes id_to as "R:<id>" (number) or "P:x,y,z;..." (point list).
-- The JS side reports a refusal as a reason string and success as nil, which
-- this reshapes into Mudlet's true / (nil, errMsg). Coordinate validation stays
-- here because flattening would turn a malformed point into "0,0,0" and hide it
-- (Mudlet's #5272 crash guard rejects `{{}}`).
function addCustomLine(roomID, id_to, direction, style, color, arrow)
    if type(id_to) ~= 'table' then
        local roomTo = __mudlet_int(id_to)
        if roomTo == nil then
            error("addCustomLine: bad argument #2 type (target roomID as number or coordinate"
                .. " list as table expected, got " .. type(id_to) .. "!)", 2)
        end
        id_to = roomTo
    end
    local target
    if type(id_to) == 'table' then
        -- A malformed coordinate list is a TYPE error and raises, naming the
        -- point and — for a component that is not a number — which of x, y and
        -- z it is. Collapsing the two into one (nil, message) told the caller
        -- something was wrong with the list and left them to find where, and
        -- the z component was not checked at all: `tostring(p[3] or 0)` wrote
        -- the words "not a number" into the coordinate payload.
        -- Only the coordinates that are THERE are type-checked. Mudlet walks
        -- each point with lua_next, so an absent one is not "a nil where a
        -- number should be" — it simply never comes up, and a point with too
        -- few of them is caught by the count afterwards as a value mistake
        -- rather than a type error. That distinction is the whole of issue
        -- #5272: {{}} has to be refused, not raised on.
        -- The points are walked with pairs, as desktop walks them with
        -- lua_next: a sparse list ({[1]=..., [3]=...}) keeps every point
        -- rather than stopping at the first hole, and `i` counts points in
        -- that walk, which is what desktop's messages number them by.
        local AXES = {'x', 'y', 'z'}
        local pts, counted, i = {}, 0, 0
        local firstZ, wrongZ, wrongAt
        for _, p in pairs(id_to) do
            i = i + 1
            if type(p) ~= 'table' then
                error('addCustomLine: bad argument #2 table item index #' .. i
                    .. ' type (coordinate list must be a table containing tables of three'
                    .. ' coordinates, got ' .. type(p) .. ' as indicated item!)', 2)
            end
            local coords, present = {}, 0
            for j = 1, 3 do
                local value = p[j]
                if value ~= nil then
                    if tonumber(value) == nil then
                        error('addCustomLine: bad argument #2 table item index #' .. i
                            .. ' inner table item #' .. j .. ' type (coordinates list as table'
                            .. ' containing tables of three numbers (x, y and z coordinates}'
                            .. ' expected, but got a ' .. type(value) .. ' as the ' .. AXES[j]
                            .. '-coordinate at that index!)', 2)
                    end
                    -- Room coordinates are ints: anything past them, NaN and
                    -- the infinities included, is refused as it is walked
                    local n = tonumber(value)
                    if not (n >= -2147483648 and n <= 2147483647) then
                        return nil, 'addCustomLine: the ' .. AXES[j] .. '-coordinate of point #' .. i
                            .. ' is outside the range of room coordinates'
                    end
                    present = present + 1
                end
                coords[j] = tostring(value == nil and 0 or value)
            end
            -- A point needs at least an x; z alone defaults, as Mudlet's own
            -- counts allow a two-coordinate point through to the mismatch test.
            if present > 0 then counted = counted + 1 end
            pts[#pts + 1] = table.concat(coords, ',')
            -- A line lies on one level: desktop reads each z with
            -- lua_tointeger and refuses the line at the first point whose z
            -- differs from the first point's.
            if p[3] ~= nil then
                local z = __mudlet_int(p[3])
                if firstZ == nil then
                    firstZ = z
                elseif z ~= firstZ and wrongAt == nil then
                    wrongZ, wrongAt = z, i
                end
            end
        end
        if #pts == 0 or counted == 0 then
            return nil, "addCustomLine: missing coordinates to create the line to"
        end
        if wrongAt then
            return nil, "addCustomLine: the z values are not all on the same level (first wrong value is "
                .. tostring(wrongZ) .. " at index " .. tostring(wrongAt) .. ")"
        end
        target = 'P:' .. table.concat(pts, ';')
    else
        target = 'R:' .. tostring(id_to)
    end
    -- An unknown style is refused in Mudlet's shared enum wording, which
    -- carries no function-name prefix — so it is answered here rather than
    -- coming back through the "addCustomLine: <reason>" path below.
    local styleName = tostring(style)
    local LINE_STYLES = { "solid line", "dot line", "dash line", "dash dot line", "dash dot dot line" }
    local knownStyle = false
    for _, s in ipairs(LINE_STYLES) do
        if s == styleName then knownStyle = true break end
    end
    if not knownStyle then
        return nil, __mudlet_must_be_one_of("line style", LINE_STYLES, styleName)
    end
    -- The colour is read from items 1 to 3 only, as desktop does: a table
    -- keyed r/g/b, or one missing any of the three, is refused (bare, as
    -- warnArgumentValue answers).
    local r, g, b = 255, 0, 0
    if type(color) == 'table' then
        local COMPONENTS = { "red", "green", "blue" }
        for i = 1, 3 do
            if color[i] == nil then
                return nil, "the color table in the fifth argument has no " .. COMPONENTS[i]
                    .. " color component (item #" .. i .. ") but red, green and blue are all needed"
            end
        end
        r, g, b = color[1], color[2], color[3]
    end
    local reason = __mudlet_addCustomLine(roomID, target, tostring(direction), tostring(style),
        r, g, b, arrow and true or false)
    if reason then return nil, "addCustomLine: " .. tostring(reason) end
    return true
end

-- Mudlet getImageSize(imageLocation) → width, height (or nil when the file is
-- missing/unreadable or an unrecognised format). JS returns a 0-indexed [w, h]
-- array, or false on the miss case.
function getImageSize(path)
    if path == "" then
        return nil, "image location cannot be an empty string"
    end
    local t = __getImageSize(path)
    if type(t) == 'table' then return t[0], t[1] end
    return nil, "couldn't retrieve image size, is the location '" .. tostring(path) .. "' correct?"
end

-- Whether a window-name argument names the main console. Desktop resolves the
-- empty string to main everywhere a console name is taken (an empty QString and
-- "main" both select mpConsole), so a guard that only knew "main" turned
-- getLineCount(""), moveCursor("", x, y) and the rest into "window not found".
function __mudlet_main_name(name)
    return name == 'main' or name == ''
end

-- ── Finding a console by name ──────────────────────────────────────────────
-- Desktop's console functions all look their console up the same way
-- (TLuaInterpreter's getConsole / Host::findConsole): none, "" and "main" are
-- the main console, and any other name is a mini console, user window or
-- buffer. Every kind of window shares the one name space, so a name that a
-- label, scroll box, text edit or command line wears is no console, and is
-- refused exactly as a name nothing wears is: (nil, 'window "<name>" not found').
-- The argument TYPES are checked before this, by argContracts.ts (and by the
-- wrappers below that check their own), so a bad argument raises even for a
-- console that is not there.
-- paste() itself, before the wrapper below takes its name: pasteWindow pastes
-- with it once it has settled for itself which console to paste into.
__mudlet_paste = paste

local __mudlet_CONSOLE_KINDS = { main = true, miniconsole = true, userwindow = true, buffer = true }

-- Whether `name` (a console name argument, nil when it was left out) finds a
-- console. Numbers are names, as lua_isstring takes them.
function __mudlet_is_console(name)
    if name == nil then return true end
    name = tostring(name)
    if name == '' or name == 'main' then return true end
    return __mudlet_CONSOLE_KINDS[__windowType(name)] == true
end

-- nil when `name` finds a console, else desktop's refusal message for it.
function __mudlet_console_missing(name)
    if __mudlet_is_console(name) then return nil end
    return 'window "' .. tostring(name) .. '" not found'
end

-- The newer refusal desktop's functions give (Host::findConsoleOrError): a name
-- that some other kind of window wears is told apart from one nothing wears,
-- as 'window "<name>" is of type "<kind>", which this function cannot use'.
-- With `subOnly` the main console is no console either: "main" is refused as
-- one of type "main", and an empty name as one nothing wears. nil when `name`
-- finds a console the function can use.
function __mudlet_console_refusal(name, subOnly)
    if name == nil then return nil end
    name = tostring(name)
    if subOnly then
        if name == '' then return 'window "" not found' end
    elseif name == '' or name == 'main' then
        return nil
    end
    local kind = __windowType(name)
    if kind == nil then return 'window "' .. name .. '" not found' end
    if (kind == 'main' and subOnly) or not __mudlet_CONSOLE_KINDS[kind] then
        return 'window "' .. name .. '" is of type "' .. kind .. '", which this function cannot use'
    end
    return nil
end

-- The name to hand a binding for a console argument that was found: the main
-- console's three spellings are all "main" to the JS side.
function __mudlet_console_key(name)
    if name == nil then return 'main' end
    name = tostring(name)
    if name == '' then return 'main' end
    return name
end

-- Wrap a console function whose first argument is its console's name. `arity`
-- is the argument count at or above which argument 1 IS the name (desktop picks
-- the overload by lua_gettop); nil means it always is. A console that is not
-- found answers (nil, message) — exactly two values — and is never handed to
-- `fn`. `answer` shapes success: 'none' returns no values at all (desktop's
-- functions that push nothing, which select('#', ...) tells from a nil),
-- 'true' returns true, and nil returns whatever `fn` does.
function __mudlet_console_guard(fn, arity, answer)
    return function(...)
        local n = select('#', ...)
        if (arity == nil or n >= arity) and (...) ~= nil then
            local name = (...)
            local err = __mudlet_console_missing(name)
            if err then return nil, err end
            -- the binding is handed the name the JS side knows the console by
            return __mudlet_console_answer(answer, fn(__mudlet_console_key(name), select(2, ...)))
        end
        return __mudlet_console_answer(answer, fn(...))
    end
end

function __mudlet_console_answer(answer, ...)
    if answer == 'none' then return end
    if answer == 'true' then return true end
    return ...
end

-- Mudlet getConsoleBufferSize([consoleName]) → linesLimit, sizeOfBatchDeletion.
-- JS returns a 0-indexed [limit, batch] array (wasmoon convention), or nil when
-- the named console doesn't exist.
function getConsoleBufferSize(name)
    local err = __mudlet_console_missing(name)
    if err then return nil, err end
    local t = __getConsoleBufferSize(__mudlet_console_key(name))
    if t then return t[0], t[1] end
    return nil, 'window "' .. tostring(name) .. '" not found'
end

-- Mudlet setConsoleBufferSize([consoleName,] linesLimit, sizeOfBatchDeletion
-- [, useMaximum]). Desktop takes argument 1 for the name whenever there are
-- three arguments or more (lua_gettop) — except three that end in a boolean,
-- which are (linesLimit, sizeOfBatchDeletion, useMaximum) for the main console
-- — and two arguments are never a name and a limit.
--
-- The numeric arguments go through __mudlet_int rather than a bare type() test:
-- Mudlet vets them with getVerifiedInt, which is lua_isnumber + lua_tointeger,
-- so a numeric string counts as a number there and is truncated to an integer.
-- Geyser.MiniConsole:setBufferSize forwards whatever the caller handed it, and
-- packages that pass "1000" work in Mudlet — a strict type() check broke them.
-- Every argument is checked before the console is looked for, and the console
-- before the maximum is refused, as desktop orders them.
function setConsoleBufferSize(...)
    local n = select('#', ...)
    local a, b, c, d = ...
    local name, lines, batch, useMaximum
    if n == 3 and type(c) == 'boolean' then
        -- (linesLimit, sizeOfBatchDeletion, useMaximum) for the main console:
        -- three arguments ending in a boolean carry no name.
        lines, batch, useMaximum = a, b, c
    elseif n >= 3 then
        name, lines, batch, useMaximum = a, b, c, d
        if __mudlet_str(name) == nil then
            error("setConsoleBufferSize: bad argument #1 type (window name as string expected, got "
                .. type(name) .. "!)", 2)
        end
        name = __mudlet_str(name)
    else
        lines, batch = a, b
    end
    local argOffset = name and 1 or 0
    local linesNum = __mudlet_int(lines)
    if linesNum == nil then
        error("setConsoleBufferSize: bad argument #" .. (1 + argOffset) .. " type (lines limit as"
            .. " number expected, got " .. __mudlet_typename(lines, n >= 1 + argOffset) .. "!)", 2)
    end
    local batchNum
    if batch ~= nil or name ~= nil then
        batchNum = __mudlet_int(batch)
        if batchNum == nil then
            error("setConsoleBufferSize: bad argument #" .. (2 + argOffset) .. " type (size of batch"
                .. " deletion as number expected, got " .. type(batch) .. "!)", 2)
        end
    end
    lines, batch = linesNum, batchNum
    if useMaximum ~= nil and type(useMaximum) ~= 'boolean' then
        error("setConsoleBufferSize: bad argument #" .. (3 + argOffset) .. " type (use maximum as"
            .. " boolean is optional, got " .. type(useMaximum) .. "!)", 2)
    end
    local err = __mudlet_console_missing(name)
    if err then return nil, err end
    if useMaximum and not (name == nil or __mudlet_main_name(name)) then
        return nil, "useMaximum parameter is only supported for the main console"
    end
    if __setConsoleBufferSize(__mudlet_console_key(name), lines, batch, useMaximum) then return true end
    return nil, 'window "' .. tostring(name) .. '" not found'
end

-- Mudlet getConnectionInfo() → host (string), port (number), connected (bool).
-- JS returns a 0-indexed [host, port, connected] array (wasmoon convention).
function getConnectionInfo()
    local t = __getConnectionInfo()
    return t[0], t[1], t[2]
end

-- Mudlet getOS() → osName, osVersion, [osType (Linux only)], processor. JS
-- returns a 0-indexed array (wasmoon convention) whose length varies (3, or 4 on
-- Linux); unpack it preserving the multi-return arity.
function getOS()
    local t = __getOS()
    local out, i = {}, 0
    while t[i] ~= nil do
        out[#out + 1] = t[i]
        i = i + 1
    end
    return unpack(out)
end

-- A numeric item ID as desktop reads one into an int: rounded to the nearest
-- whole number (so id - 0.4 still names id), and refused — never wrapped or
-- clamped into range — when it is NaN, infinite or past what an int holds.
-- Returns the ID, or nil and the refusal.
function __mudlet_item_id(n, funcName)
    local id = math.floor(n + 0.5)
    if n ~= n or id < -2147483648 or id > 2147483647 then
        return nil, funcName .. ": item ID as " .. tostring(n)
            .. " does not seem to be parseable as a positive integer"
    end
    return id
end

-- Mudlet getKeyCode(idOrName) → keyCode, modifiers — or (nil, errorMessage) when
-- no binding matches. JS returns a 0-indexed [keyCode|nil, modifiers|errMsg]
-- array (and raises on a non-number/non-string argument, which propagates here).
function getKeyCode(idOrName)
    if type(idOrName) == 'number' then
        local id, err = __mudlet_item_id(idOrName, "getKeyCode")
        if not id then return nil, err end
        idOrName = id
    end
    local t = __getKeyCode(idOrName)
    return t[0], t[1]
end

-- Mudlet exportAreaImage(areaID, filePath [, zLevel]) → true on success, or
-- (false, errMsg). JS returns a 0-indexed [ok, pathOrErr] array; unpack it into
-- the documented multi-return (and surface the written path as the 2nd value on
-- success, which Mudlet Web adds for convenience).
function exportAreaImage(areaID, filePath, zLevel)
    -- A nil areaID is the area the player is in (TLuaInterpreter::exportAreaImage)
    if areaID == nil then
        local roomID = __getPlayerRoomId()
        if not roomID then
            return nil, "no areaID provided and the player does not have a valid roomID set"
        end
        if not roomExists(roomID) then
            return nil, "no areaID provided and the player's current room is invalid"
        end
        areaID = getRoomArea(roomID)
    end
    local t = __mudlet_exportAreaImage(areaID, filePath, zLevel)
    if t and t[0] then return true, t[1] end
    -- A target it cannot write is the export's own refusal, (false, why), as
    -- T2DMap::exportAreaToImage answers; anything before it is (nil, why).
    if t and t[2] then return false, t[1] end
    return nil, (t and t[1]) or "exportAreaImage failed"
end

-- Mudlet getTimestamp([console_name], lineNumber) → "hh:mm:ss.zzz" string, or
-- (nil, errMsg) for an out-of-range line / missing window. JS returns false on
-- the miss case.
function getTimestamp(a, b)
    local line = tonumber(b or a)
    if line ~= nil and line < 0 then
        return nil, "getTimestamp: line number " .. tostring(b or a) .. " should not be negative"
    end
    local v = __getTimestamp(a, b)
    if not v then
        -- Miscallaneous_spec pins the wording: an out-of-range line is reported
        -- as being beyond the last one, not merely "invalid".
        return nil, "getTimestamp: line number " .. tostring(b or a)
            .. " is beyond the last line of the buffer"
    end
    return v
end

-- Mudlet reloadModule(name) → true (plus what in the module does not work), or
-- nil and why it was not reloaded (TLuaInterpreter::reloadModule's
-- warnArgumentValue / pushInstallSucceeded). installOutcome is defined further
-- down, so it is looked up when called.
function reloadModule(name)
    return __mudlet_install_outcome(__reloadModule(name))
end

-- Mudlet getModulePath(name) / getModulePriority(name) → the value, or
-- (nil, "module doesn't exist") — a value failure, not a raise (the setters
-- do raise). The __ bindings hand back nil for the miss.
function getModulePath(name)
    local v = __getModulePath(name)
    if v == nil then return nil, "getModulePath: module doesn't exist" end
    return v
end

function getModulePriority(name)
    local v = __getModulePriority(name)
    if v == nil then return nil, "getModulePriority: module doesn't exist" end
    return v
end

-- Module sync + priority. Each JS binding hands back the refusal as a string, or
-- nil when it went through, because a JS function cannot itself return Lua's
-- (nil, msg) pair — the shaping has to happen on this side.
--
-- The two wordings are Mudlet's own and are not interchangeable: the sync
-- functions route through Host::changeModuleSync ("module name '<x>' not
-- found"), while the priority setter reports the same miss the way its getter
-- does ("module doesn't exist"). Scripts match on these.
function enableModuleSync(name)
    local err = __enableModuleSync(name)
    if err then return nil, "enableModuleSync: " .. err end
    return true
end

function disableModuleSync(name)
    local err = __disableModuleSync(name)
    if err then return nil, "disableModuleSync: " .. err end
    return true
end

function getModuleSync(name)
    local err = __getModuleSyncDenial(name)
    if err then return nil, "getModuleSync: " .. err end
    return __getModuleSyncValue(name) and true or false
end

-- Answers nothing at all when it works: Mudlet pushes no value, and a spec
-- counts the returns. Only the refusal has anything to say.
function setModulePriority(name, priority)
    local err = __setModulePriority(name, priority)
    if err then return nil, "setModulePriority: module doesn't exist" end
end

-- Mudlet getLabelSizeHint(name) → width, height, or (nil, errMsg) when the
-- label doesn't exist. JS returns a 0-indexed [w, h] array or false.
function getLabelSizeHint(name)
    -- An empty name is a different mistake from a name that matched nothing,
    -- and Mudlet says so — UI_spec asserts both wordings.
    if name == "" then
        return nil, "label name cannot be an empty string"
    end
    local t = __getLabelSizeHint(name)
    if not t then
        return nil, "label '" .. tostring(name) .. "' does not exist"
    end
    return t[0], t[1]
end

-- Mudlet's SVG tint/transform family (TLuaInterpreterUI). Each reports a label
-- that isn't there as (nil, "label '<name>' not found"), and every value it
-- cannot use as (nil, reason) rather than raising; only a value of the wrong
-- TYPE raises. The tint and transforms are the label's, not the image's, so
-- they may be set before any SVG arrives.
do
    local function labelNotFound(name)
        return nil, "label '" .. name .. "' not found"
    end

    -- colorFromColorTable: Geyser.Color.find_color_name's matching, so the global
    -- and the Geyser wrapper resolve the same names — lower-cased, underscores
    -- dropped, compared against every key lower-cased ("alice_blue" finds
    -- "AliceBlue", and "LightGoldenrod" is found though QColor has no such name).
    local function colorFromColorTable(name)
        if type(color_table) ~= 'table' then return nil end
        local wanted = name:lower():gsub('_', '')
        for key, rgb in pairs(color_table) do
            if type(key) == 'string' and key:lower() == wanted then
                if type(rgb) == 'table' and tonumber(rgb[1]) and tonumber(rgb[2]) and tonumber(rgb[3]) then
                    return __mudlet_int(rgb[1]), __mudlet_int(rgb[2]), __mudlet_int(rgb[3])
                end
                return nil
            end
        end
        return nil
    end

    function setSvgTint(name, ...)
        name = __mudlet_check_string(name, 'setSvgTint', 1, 'label name')
        local first = ...
        local r, g, b
        if type(first) == 'string' then
            r, g, b = colorFromColorTable(first)
            if r == nil then
                local parsed = __parseQColor(first)
                if not parsed then
                    return nil, "'" .. first .. "' is not a valid color - use a Mudlet color name like "
                        .. "'alice_blue', an SVG color name like 'aliceblue', or a '#rrggbb' hex value"
                end
                r, g, b = parsed[0], parsed[1], parsed[2]
            end
        else
            local n = select('#', ...)
            local rr, gg, bb = ...
            r = __mudlet_check_int(rr, 'setSvgTint', 2, 'red value 0-255', n >= 1)
            g = __mudlet_check_int(gg, 'setSvgTint', 3, 'green value 0-255', n >= 2)
            b = __mudlet_check_int(bb, 'setSvgTint', 4, 'blue value 0-255', n >= 3)
            if r < 0 or r > 255 then return nil, "red value " .. r .. " needs to be between 0-255" end
            if g < 0 or g > 255 then return nil, "green value " .. g .. " needs to be between 0-255" end
            if b < 0 or b > 255 then return nil, "blue value " .. b .. " needs to be between 0-255" end
        end
        if not __setSvgTint(name, r, g, b) then return labelNotFound(name) end
        return true
    end

    -- A NaN or infinite angle or factor is refused: QTransform maps the whole
    -- document nowhere with one, leaving the SVG invisible until it is reset.
    local function finite(v)
        return v == v and v ~= math.huge and v ~= -math.huge
    end

    function setSvgRotation(name, angle)
        name = __mudlet_check_string(name, 'setSvgRotation', 1, 'label name')
        angle = __mudlet_check_number(angle, 'setSvgRotation', 2, 'angle')
        if not finite(angle) then return nil, "angle must be a finite number" end
        if not __setSvgRotation(name, angle) then return labelNotFound(name) end
        return true
    end

    function setSvgShear(name, shearX, shearY)
        name = __mudlet_check_string(name, 'setSvgShear', 1, 'label name')
        shearX = __mudlet_check_number(shearX, 'setSvgShear', 2, 'shearX')
        shearY = __mudlet_check_number(shearY, 'setSvgShear', 3, 'shearY')
        if not finite(shearX) then return nil, "shearX must be a finite number" end
        if not finite(shearY) then return nil, "shearY must be a finite number" end
        if not __setSvgShear(name, shearX, shearY) then return labelNotFound(name) end
        return true
    end

    local function resetter(who, apply)
        return function(name)
            name = __mudlet_check_string(name, who, 1, 'label name')
            if not apply(name) then return labelNotFound(name) end
            return true
        end
    end
    resetSvgTint      = resetter('resetSvgTint', __resetSvgTint)
    resetSvgRotation  = resetter('resetSvgRotation', function(name) return __setSvgRotation(name, 0) end)
    resetSvgShear     = resetter('resetSvgShear', function(name) return __setSvgShear(name, 0, 0) end)
    resetSvgTransform = resetter('resetSvgTransform', __resetSvgTransform)
end

function getMousePosition()
    local t = __getMousePosition()
    return t[0], t[1]
end

-- Mudlet getUserWindowSize(name) → width, height. None, "" or "main" is the
-- main window; any other name has to be a user window, and one that is not is
-- refused (TMainConsole::getUserWindowSize looks only in the dock registry).
function getUserWindowSize(name)
    local t = __getUserWindowSize(name)
    if t == nil then return nil, "user window name '" .. tostring(name) .. "' not found" end
    return t[0], t[1]
end

-- Mudlet getRoomChar(id) → symbol string on success (may be empty when no
-- symbol is set), or (nil, errMsg) when the room id doesn't resolve.
function getRoomChar(id)
    local v = __getRoomChar(id)
    if v == nil then return nil, "no such room id" end
    return v
end

-- Mudlet setFontSize / getFontSize / setFont / getFont([window,] ...). Each
-- finds its console by name (__mudlet_console_missing), and also reaches a
-- label, but only once no console answers to the name. The size or family is
-- checked before the window is even resolved, and each gets its own message
-- (TLuaInterpreterUI.cpp). The argument types are argContracts.ts's.
local function __mudlet_font_target(name, labelsToo)
    if __mudlet_is_console(name) then return nil end
    if labelsToo and __windowType(tostring(name)) == 'label' then return nil end
    return 'window "' .. tostring(name) .. '" not found'
end

function setFontSize(...)
    local n = select('#', ...)
    local a, b = ...
    local name, size
    if n >= 2 then name, size = a, b else size = a end
    if (tonumber(size) or 0) <= 0 then
        return nil, "size cannot be 0 or negative"
    end
    -- the largest point size desktop will set
    if tonumber(size) > 1000 then
        return nil, "size " .. tostring(tonumber(size)) .. " is too large, it cannot be more than 1000"
    end
    local err = __mudlet_font_target(name, true)
    if err then return nil, err end
    if __setFontSize(__mudlet_console_key(name), tonumber(size)) then return true end
    return nil, 'window "' .. tostring(name or 'main') .. '" not found'
end

function getFontSize(name)
    local err = __mudlet_font_target(name, true)
    if err then return nil, err end
    local v = __getFontSize(__mudlet_console_key(name))
    if v == nil then
        return nil, 'window "' .. tostring(name) .. '" not found'
    end
    return v
end

function setFont(...)
    local n = select('#', ...)
    local a, b = ...
    -- setFont([window,] font) — the font is the last argument either way.
    local name, font
    if n >= 2 then name, font = a, b else font = a end
    -- The font is checked against the database before the window is, because a
    -- name the renderer can't resolve would otherwise be accepted and silently
    -- fall back to whatever the browser picks. Blank is no font at all.
    font = tostring(font)
    -- Qt would take the family as far as a NUL and set that, a font nobody asked
    -- for, so desktop refuses the whole name first.
    if font:find("\0", 1, true) then
        return nil, "font name must not contain a NUL character"
    end
    if font:match("^%s*$") then
        return nil, "font must not be empty"
    end
    -- What gets applied is the family the font database names, not the string
    -- the caller typed: "Ubuntu Mono Bold" is Ubuntu Mono asked for in bold and
    -- "ubuntu mono" is the same family in the wrong case. Storing the resolved
    -- name is what lets getFont() answer canonically, which Geyser.Label:setFont
    -- relies on to keep what it remembers and what the widget got in step.
    local resolved = __resolveFontFamily(font)
    if resolved == nil then
        return nil, "font '" .. font .. "' is not available"
    end
    local err = __mudlet_font_target(name, true)
    if err then return nil, err end
    if __setFont(__mudlet_console_key(name), resolved) then return true end
    return nil, 'window "' .. tostring(name or 'main') .. '" not found'
end

-- Mudlet setMiniConsoleFontSize([name,] size). Desktop registers it as another
-- name for setFontSize, so it answers exactly as that does: main when no name is
-- given, and "window ... not found" for a name it can't resolve (mudlet-web#380).
-- Varargs, so a lone size stays one argument for setFontSize's own count. The
-- setFontSize above rather than the global: desktop's is C and never calls a
-- Lua `setFontSize` a script put in its place (mudlet-web#374).
do
    local stockSetFontSize = setFontSize
    function setMiniConsoleFontSize(...)
        return stockSetFontSize(...)
    end
end

function getFont(name)
    local err = __mudlet_font_target(name, true)
    if err then return nil, err end
    local v = __getFont(__mudlet_console_key(name))
    if v == nil then
        return nil, 'window "' .. tostring(name) .. '" not found'
    end
    return v
end

-- Mudlet calcFontSize(size [, family]) | calcFontSize(windowName) → width,
-- height (pixels) of an average character cell. JS returns a 2-element array
-- (0-indexed under wasmoon) or nil for the miss case; re-shape into Mudlet's
-- multi-return on success and (nil, errMsg) on failure.
--
-- A trailing boolean asks a window for the width it draws a column in rather
-- than that of a "W"; it is taken off before the forms are told apart, so
-- calcFontSize(true) measures the main window as calcFontSize() does. A nil
-- after a window name is that flag left out (TLuaInterpreter::calcFontSize).
function calcFontSize(...)
    local n = select('#', ...)
    local args = { ... }
    local columnWidth = false
    if n >= 1 and type(args[n]) == 'boolean' then
        columnWidth = args[n]
        args[n] = nil
        n = n - 1
    end
    local a, b = args[1], args[2]
    if n < 2 then b = nil end
    local t = __calcFontSize(a, b, columnWidth)
    if t == nil then
        if type(a) == 'string' then
            return nil, "window \"" .. a .. "\" not found"
        end
        return nil, "calcFontSize: bad argument #1 (number or window name expected)"
    end
    return t[0], t[1]
end

-- A handful of setters that took whatever they were given. Mudlet reads each
-- through getVerifiedNumber/getVerifiedString and raises, so a typo fails at the
-- call instead of quietly writing a NaN border or the string "table".
do
    -- The range Profile Preferences offer a border in. The console takes
    -- opposite borders off its own size, so desktop refuses anything past it
    -- (NaN and infinities included) rather than overflow an int there, and
    -- leaves the borders as they were.
    local function borderOutOfRange(v, argument)
        if v ~= v or v < -1000000 or v > 1000000 then
            return ("border size %.14g (argument #%d) is out of range, it must be between -1000000 and 1000000")
                :format(v, argument)
        end
    end

    local function requireNumber(fn, who)
        return function(v, ...)
            local num = __mudlet_num(v)
            if num == nil then
                error(who .. ": bad argument #1 type (number expected, got "
                    .. type(v) .. "!)", 2)
            end
            local err = borderOutOfRange(num, 1)
            if err then return nil, err end
            fn(num, ...)
            return true
        end
    end
    setBorderTop    = requireNumber(setBorderTop,    "setBorderTop")
    setBorderBottom = requireNumber(setBorderBottom, "setBorderBottom")
    setBorderLeft   = requireNumber(setBorderLeft,   "setBorderLeft")
    setBorderRight  = requireNumber(setBorderRight,  "setBorderRight")

    -- The argument types are checked first (argContracts), all of them, so a
    -- size out of range never hides a type mistake after it.
    local _rawSetBorderSizes = setBorderSizes
    function setBorderSizes(...)
        local n = select('#', ...)
        local v = { ... }
        for p = 1, math.min(n, 4) do
            local num = __mudlet_num(v[p])
            local err = num and borderOutOfRange(num, p)
            if err then return nil, err end
        end
        _rawSetBorderSizes(...)
        return true
    end

    -- Numbers are accepted the way Mudlet's lua_isstring accepts them (Lua
    -- coerces), and nil keeps clearing the clipboard — Mudlet Web chose that so a
    -- script never blows up on a browser without a clipboard API. Anything else
    -- is a genuine type mistake.
    local _rawSetClipboardText = setClipboardText
    function setClipboardText(text)
        local t = type(text)
        if t ~= 'string' and t ~= 'number' and t ~= 'nil' then
            error("setClipboardText: bad argument #1 type (string expected, got "
                .. t .. "!)", 2)
        end
        return _rawSetClipboardText(text)
    end

end

-- Mudlet timeStampsEnabled(window) / enableTimeStamps(window) /
-- disableTimeStamps(window). Both setters refuse a no-op: asking for a state the
-- console is already in reports back rather than silently succeeding, so a
-- script can tell whether it was the one that changed it. The refusal names the
-- console as it was named — quoted — and the main console reached by an empty
-- name (or none) as "the main console".
do
    function timeStampsEnabled(windowName)
        local err = __mudlet_console_missing(windowName)
        if err then return nil, err end
        local v = __timeStampsEnabled(__mudlet_console_key(windowName))
        if v == nil then
            return nil, 'window "' .. tostring(windowName) .. '" not found'
        end
        return v
    end

    -- The refusal names the console the way desktop does: the main console
    -- reached by an empty (or omitted) name is "the main console", any other
    -- name is quoted as given -- "main" included.
    local function timeStampSetter(want, state)
        return function(windowName)
            local err = __mudlet_console_missing(windowName)
            if err then return nil, err end
            local key = __mudlet_console_key(windowName)
            local current = __timeStampsEnabled(key)
            if current == nil then
                return nil, 'window "' .. tostring(windowName) .. '" not found'
            end
            if current == want then
                local which = (windowName == nil or windowName == '') and 'the main console'
                    or ('the "' .. tostring(windowName) .. '" console')
                return nil, 'timestamps were ' .. state .. ' for ' .. which
            end
            __setTimeStamps(key, want)
            return true
        end
    end
    enableTimeStamps  = timeStampSetter(true,  "already enabled")
    disableTimeStamps = timeStampSetter(false, "not enabled")
end

-- addMouseEvent / removeMouseEvent, setWindow, and the user-window title and
-- stylesheet setters all report their misses as (nil, message) rather than a
-- bare false. Each wording is Mudlet's own — note "user window name" for the
-- title but "userwindow name" for the stylesheet, which UI_spec pins verbatim.
do
    local _rawAddMouseEvent = addMouseEvent
    function addMouseEvent(uniqueName, ...)
        if getMouseEvents()[uniqueName] ~= nil then
            return nil, "mouse event '" .. tostring(uniqueName) .. "' already exists"
        end
        _rawAddMouseEvent(uniqueName, ...)
        return true
    end

    local _rawRemoveMouseEvent = removeMouseEvent
    function removeMouseEvent(uniqueName)
        if getMouseEvents()[uniqueName] == nil then
            return nil, "mouse event '" .. tostring(uniqueName) .. "' does not exist"
        end
        _rawRemoveMouseEvent(uniqueName)
        return true
    end

    -- setWindow(parentWindow, element, x, y, show) — the parent is checked
    -- first, matching the order Mudlet resolves them in. Only the "no such
    -- name" cases become (nil, message); the raw result is passed straight
    -- through otherwise, because it still says false for moves that exist but
    -- are illegal (reparenting a userwindow). A cycle is refused with desktop's
    -- message, which the raw binding hands back as a string.
    local _rawSetWindow = setWindow
    function setWindow(parent, element, ...)
        -- The TYPE is settled before the lookup: a table where a name belongs is
        -- a mistake in the call, not a window that could not be found.
        element = __mudlet_check_string(element, 'setWindow', 2, 'element name')
        -- WINDOW_NAME reads a number as the window's name, and nil as main.
        if type(parent) == 'number' then
            parent = tostring(parent)
        elseif parent == nil then
            parent = 'main'
        end
        -- The map lives in a dock widget it cannot be put back into once taken
        -- out, and naming that dock as a destination would otherwise read as a
        -- plain "not found" — as though the profile had no map (Host::setWindow).
        if __mapWidgetCreated() then
            if type(element) == 'string' and element:lower() == 'mapper' then
                return nil, "element '" .. element .. "' is the map in a floating/dockable window and may not be moved"
            end
            if type(parent) == 'string' and parent:lower() == 'mapper' then
                return nil, "window '" .. parent .. "' is the map in a floating/dockable window and may not receive other elements"
            end
        end
        if parent ~= 'main' and __windowType(parent) == nil then
            return nil, "window '" .. tostring(parent) .. "' not found"
        end
        if __windowType(element) == nil and not __isEmbeddedMapper(element) then
            return nil, "element '" .. tostring(element) .. "' not found"
        end
        -- setWindow places the element at its own (x, y) straight in JS, behind
        -- the moveWindow cache's back. Left cached, the moveWindow back to the
        -- old coordinates that Geyser's changeContainer issues right after
        -- looks like a no-op and the widget stays at 0,0.
        __mudlet_forget_geometry(element)
        local result = _rawSetWindow(parent, element, ...)
        -- a move that would make a parent cycle comes back as its message
        if type(result) == 'string' then
            return nil, result
        end
        return result
    end

    -- `what` names argument #1 the way Mudlet's own message does, and the
    -- trailing arguments each carry their own name — the type is checked before
    -- the window is looked up, since a table is a bad argument rather than a
    -- window that is not there.
    --
    -- `emptyMessage`, when given, is the refusal for the empty name, and then a
    -- console of the name that is not a user window (a miniconsole, a buffer)
    -- is refused as that rather than as missing — TMainConsole looks the name
    -- up among all its sub-consoles before asking which kind it found.
    local function userWindowGuard(fn, message, who, what, tailName, tailOptional, emptyMessage)
        return function(name, ...)
            name = __mudlet_check_string(name, who, 1, what)
            local tail = ...
            if select('#', ...) > 0 and not (tailOptional and tail == nil) then
                if __mudlet_str(tail) == nil then
                    error(who .. ': bad argument #2 type (' .. tailName .. ' as string '
                        .. (tailOptional and 'is optional' or 'expected') .. ', got ' .. type(tail) .. '!)', 2)
                end
            end
            if emptyMessage then
                if name == '' then return nil, emptyMessage end
                local kind = __windowType(name)
                if kind == 'miniconsole' or kind == 'buffer' then
                    return nil, '"' .. name .. '" is not a user window'
                end
            end
            if __windowType(name) ~= 'userwindow' then
                return nil, (message:gsub("%%s", tostring(name)))
            end
            fn(name, ...)
            return true
        end
    end
    -- wrapLine([window,] line). A window name has to be text and a line number
    -- a number, so anything else in the first slot is a bad argument rather
    -- than a line that could not be found.
    local _rawWrapLine = wrapLine
    function wrapLine(...)
        local first = ...
        if type(first) ~= 'string' and __mudlet_num(first) == nil then
            error('wrapLine: bad argument #1 type (window name as string expected, got '
                .. __mudlet_typename(first, select('#', ...) > 0) .. '!)', 2)
        end
        -- a name that finds no console is refused, as the console functions'
        -- lookup refuses one, and a wrap that could go ahead answers true
        local window, line = 'main', first
        if type(first) == 'string' then
            local err = __mudlet_console_missing(first)
            if err then return nil, err end
            window, line = __mudlet_console_key(first), (select(2, ...))
        end
        -- So is a line the console does not have. One past the last line is
        -- where deleteLine() leaves a trigger's getLineNumber(), so the
        -- documented deleteLine(), echo(), wrapLine(getLineNumber()) sequence
        -- is not refused (TLuaInterpreter::wrapLine).
        local n = __mudlet_num(line)
        if n ~= nil then
            local isMain = window == nil or window == '' or window == 'main'
            if n < 0 or n > getLastLineNumber(isMain and 'main' or window) + 1 then
                return nil, ('line %d does not exist in window "%s"'):format(n, isMain and 'main' or window)
            end
        end
        if type(first) == 'string' then
            _rawWrapLine(window, select(2, ...))
        else
            _rawWrapLine(...)
        end
        return true
    end

    setUserWindowTitle      = userWindowGuard(setUserWindowTitle,      "user window name '%s' not found",
        'setUserWindowTitle', 'name', 'title', true, "a user window cannot have an empty string as its name")
    setUserWindowStyleSheet = userWindowGuard(setUserWindowStyleSheet, "userwindow name '%s' not found",
        'setUserWindowStyleSheet', 'userwindow name', 'StyleSheet', false)

    -- The read-back half of the pair. Each refuses exactly as its setter does,
    -- so a script that got past the setter can always get past the getter —
    -- including the empty-name case, which the two word differently.
    local function userWindowGetter(fn, who, emptyMessage, message)
        return function(rawName)
            local name = __mudlet_str(rawName)
            if name == nil then
                error(who .. ": bad argument #1 type (window name as string expected, got "
                    .. type(rawName) .. "!)", 2)
            end
            if name == '' then return nil, emptyMessage end
            if __windowType(name) ~= 'userwindow' then
                -- A miniconsole of that name exists but is not a user window;
                -- saying "not found" would tell a script the name is free.
                if __windowType(name) ~= nil then
                    return nil, '"' .. name .. '" is not a user window'
                end
                return nil, (message:gsub("%%s", name))
            end
            return fn(name)
        end
    end
    getUserWindowTitle = userWindowGetter(__getUserWindowTitle, "getUserWindowTitle",
        "a user window cannot have an empty string as its name", "user window name '%s' not found")
    getUserWindowStyleSheet = userWindowGetter(__getUserWindowStyleSheet, "getUserWindowStyleSheet",
        "a userwindow cannot have an empty string as its name", "userwindow name '%s' not found")

    -- resetUserWindowTitle(name) — back to the generated "User window - <profile> - <name>".
    function resetUserWindowTitle(name)
        return setUserWindowTitle(name, nil)
    end
end

-- setCommandForegroundColor / setCommandBackgroundColor([window,] r, g, b [, a]).
-- Mudlet names the offending channel in the range error, and reports a window it
-- can't resolve the same way setBackgroundColor does.
do
    local CHANNEL_NAMES = { "red", "green", "blue", "alpha" }
    local function cmdColorGuard(fn)
        return function(...)
            local args = { ... }
            local hasWindow = type(args[1]) == 'string'
            if hasWindow and args[1] ~= 'main' and __windowType(args[1]) == nil then
                return nil, "window/label '" .. args[1] .. "' not found"
            end
            local first = hasWindow and 2 or 1
            for i = 1, 4 do
                local v = args[first + i - 1]
                if v ~= nil then
                    local n = tonumber(v)
                    if n == nil or n < 0 or n > 255 then
                        return nil, CHANNEL_NAMES[i] .. " value " .. tostring(v)
                            .. " needs to be between 0-255"
                    end
                end
            end
            return fn(...)
        end
    end
    setCommandForegroundColor = cmdColorGuard(setCommandForegroundColor)
    setCommandBackgroundColor = cmdColorGuard(setCommandBackgroundColor)
end

-- These four all require a window name — a missing or non-string one is an
-- error.
--
-- They differ in what they hand back: showWindow reports a boolean, false for
-- a name it cannot show. moveWindow, resizeWindow and hideWindow answer true,
-- and refuse a name no window wears, and the main console, which none of them
-- can act on, with desktop's reasons.
do
    local function named(fn, who, checked)
        return function(rawName, ...)
            local name = __mudlet_str(rawName)
            if name == nil then
                error(who .. ": bad argument #1 type (window name as string expected, got "
                    .. type(rawName) .. "!)", 2)
            end
            if not checked then return fn(name, ...) end
            local kind = __windowType(name)
            if kind == nil then return nil, 'window "' .. name .. '" not found' end
            if kind == 'main' then
                return nil, 'window "main" is of type "main", which this function cannot use'
            end
            fn(name, ...)
            return true
        end
    end
    moveWindow   = named(moveWindow,   "moveWindow",   true)
    resizeWindow = named(resizeWindow, "resizeWindow", true)
    hideWindow   = named(hideWindow,   "hideWindow",   true)
    showWindow   = named(showWindow,   "showWindow")
end

-- enableClickthrough / disableClickthrough(labelName) — true, or (nil, why)
-- for a label that is not there.
do
    local function shaped(raw)
        return function(name)
            local result = raw(name)
            if result == true then return true end
            return nil, result
        end
    end
    enableClickthrough  = shaped(enableClickthrough)
    disableClickthrough = shaped(disableClickthrough)
end

-- Mudlet pasteWindow(windowName) — paste the last copy() into a *named*
-- sub-console and answer true. Same operation as paste(name), but the name is
-- required, and it only ever reaches a mini console, user window or buffer:
-- "main" is refused as a window of type "main", an empty name as one nothing
-- wears, and another kind of window by its kind.
function pasteWindow(windowName)
    local name = __mudlet_str(windowName)
    if name == nil then
        error("pasteWindow: bad argument #1 type (window name as string expected, got "
            .. type(windowName) .. "!)", 2)
    end
    local err = __mudlet_console_refusal(name, true)
    if err then return nil, err end
    __mudlet_paste(name)
    return true
end

-- A command line found by name: none, "" or "main" is the main command bar,
-- and any other name has to be a createCommandLine one or a console's own once
-- enableCommandLine has given it one (#342). nil when found, else the refusal.
function __mudlet_cmdline_missing(name)
    if name == nil or __mudlet_main_name(name) then return nil end
    if __hasCmdLine(tostring(name)) then return nil end
    return 'command line "' .. tostring(name) .. '" not found'
end

-- Mudlet removeCommandLineMenuEvent([cmdLineName,] uniqueName) → true on
-- success, (false, errMsg) when that command line has no entry by that
-- uniqueName, and (nil, errMsg) when there is no such command line.
function removeCommandLineMenuEvent(...)
    local n = select('#', ...)
    local a, b = ...
    if n >= 2 then
        local err = __mudlet_cmdline_missing(a)
        if err then return nil, err end
    end
    if __removeCommandLineMenuEvent(a, b) then return true end
    local name = (n >= 2) and b or a
    return nil, "cannot remove '" .. tostring(name) .. "', menu item does not exist"
end

-- enable/disableCommandLine and the 3-argument addCommandLineMenuEvent all name
-- a command line, and all three answer a name that isn't one with (nil,
-- message). The main command bar is a separate refusal: Mudlet won't let a
-- script hide the thing the player types into.
do
    local MAIN = "this function is not permitted on the main command line"
    -- A command line is either one made with createCommandLine, or the one a
    -- console/user window carries once enableCommandLine has given it one — the
    -- latter is addressed by the console's own name. Accepting only the first
    -- made enableCommandLine() refuse the very windows it exists to enable.
    local function missingCmdLine(name)
        local t = __windowType(name)
        if t == 'commandline' or t == 'miniconsole' or t == 'userwindow' then return nil end
        return 'command line "' .. tostring(name) .. '" not found'
    end

    local function visibilityGuard(fn)
        return function(name, ...)
            if name == nil or __mudlet_main_name(name) then return nil, MAIN end
            local err = missingCmdLine(name)
            if err then return nil, err end
            fn(name, ...)
            return true
        end
    end
    enableCommandLine  = visibilityGuard(enableCommandLine)
    disableCommandLine = visibilityGuard(disableCommandLine)

    local _rawAddMenuEvent = addCommandLineMenuEvent
    function addCommandLineMenuEvent(a, b, c)
        -- Only the three-argument form names a command line; the two-argument
        -- one targets the main bar and has no name to check.
        if c ~= nil then
            local err = __mudlet_cmdline_missing(a)
            if err then return nil, err end
        end
        if _rawAddMenuEvent(a, b, c) then return true end
        return false, "addCommandLineMenuEvent: could not add the menu item"
    end
end

-- Mudlet getBackgroundColor([windowName]) → r, g, b, a on success;
-- (nil, errMsg) when the named window doesn't exist. JS hands back a
-- 0-indexed [r, g, b, a] array or `nil` for the miss case.
function getBackgroundColor(windowName)
    local t = __getBackgroundColor(windowName)
    if t == nil then
        local refusal = __backgroundColorRefusal(windowName, true)
        if refusal then return nil, refusal end
        -- Mudlet's wording here differs from the generic not-found message used
        -- by the console family (single quotes, "does not exist"); UI_spec
        -- asserts it verbatim.
        return nil, "window '" .. tostring(windowName) .. "' does not exist"
    end
    return t[0], t[1], t[2], t[3]
end

-- Mudlet windowType(name) → "main"/"label"/"miniconsole"/"userwindow", or
-- (nil, errMsg) when the named window doesn't resolve, worded as
-- TLuaInterpreter::windowType words it.
function windowType(name)
    local k = __windowType(name)
    if k == nil then
        return nil, "'" .. tostring(name)
            .. "' is not a known label, any type of console, command line, text edit, nor scroll box"
    end
    return k
end

-- Mudlet getScript(name [, pos]) → code, id. Returns the source of the pos-th
-- (1-indexed) script named `name` and that script's own numeric id. A miss —
-- unknown name, or a position outside 1..count — answers (-1, message), which
-- is what makes appendScript fail loudly on a name that doesn't exist instead
-- of concatenating onto nothing.
-- Mudlet enableScript(name) / disableScript(name) → true, or (nil, message)
-- when nothing of that name exists. Both act on EVERY script sharing the name,
-- not just the first.
do
    local function toggle(raw, who)
        return function(rawName)
            local name = __mudlet_str(rawName)
            if name == nil then
                error(who .. ": bad argument #1 type (script name as string expected, got "
                    .. type(rawName) .. "!)", 2)
            end
            if not raw(name) then
                return nil, who .. ': no script named "' .. name .. '" found'
            end
            return true
        end
    end
    enableScript = toggle(__enableScript, "enableScript")
    disableScript = toggle(__disableScript, "disableScript")
end

-- Mudlet setScript(name, luaCode [, pos]) → the id of the script it replaced.
-- Everything is checked before the store is touched, and the new body is run as
-- it is installed — once, by the engine, which hands back what it raised; if it
-- raised, the previous source goes back so a bad edit can't leave a script
-- half-replaced.
do
    local _raw = setScript
    function setScript(name, code, pos)
        local newName = __mudlet_str(name)
        if newName == nil or newName == '' then
            error("setScript: bad argument #1 type (script name as string expected, got "
                .. (newName == '' and 'empty string' or type(name)) .. "!)", 2)
        end
        name = newName
        -- Mudlet checks the body at #2 — before the position at #3 — and the
        -- check is reportInvalidLuaCodeParam, so it both types and compiles.
        code = __mudlet_check_lua_code(code, "setScript", 2)
        if pos ~= nil then
            local newPos = __mudlet_int(pos)
            if newPos == nil then
                error("setScript: bad argument #3 type (script position as number expected, got "
                    .. type(pos) .. "!)", 2)
            end
            pos = newPos
        end
        pos = pos or 1
        -- Read the old body first: it is both the existence check (a miss
        -- answers -1) and the rollback copy.
        local previous = __getScript(name, pos)
        if previous == nil then
            error('setScript: script "' .. name .. '" at position ' .. pos .. ' not found', 2)
        end
        local id = _raw(name, code, pos)
        local rerr = __mudlet_scriptLoadError(id)
        if rerr ~= nil then
            _raw(name, previous.code, pos)
            error("setScript: the new script body raised when it was run: " .. tostring(rerr), 2)
        end
        return id
    end
end

function getScript(name, pos)
    local newName = __mudlet_str(name)
    if newName == nil then
        error("getScript: bad argument #1 type (script name as string expected, got "
            .. type(name) .. "!)", 2)
    end
    name = newName
    if pos ~= nil then
        local newPos = __mudlet_int(pos)
        if newPos == nil then
            error("getScript: bad argument #2 type (script position as number expected, got "
                .. type(pos) .. "!)", 2)
        end
        pos = newPos
    end
    pos = pos or 1
    local r = __getScript(name, pos)
    if r == nil then
        return -1, 'script "' .. name .. '" at position ' .. pos .. ' not found'
    end
    return r.code, r.id
end

-- Mudlet getCurrentLine([window]) → line text, or (nil, errMsg) when the named
-- window doesn't exist. JS returns `nil` only for that miss case (the main
-- window always resolves, may simply have an empty current line).
-- The miss case answers with a STRING, not nil — Mudlet kept that shape for bug
-- compatibility and its own spec pins it ("the next line should be pushnil;
-- compatibility with old bugs and all that").
function getCurrentLine(windowName)
    local v = __getCurrentLine(windowName)
    if v == nil then
        return "ERROR: mini console does not exist",
            "window \"" .. tostring(windowName) .. "\" not found"
    end
    return v
end

-- Mudlet getCustomEnvColor(envID). JS returns nil for unknown IDs (matches
-- Mudlet) and a 0-indexed [r,g,b,a] array otherwise.
function getCustomEnvColor(envId)
    local t = __getCustomEnvColor(envId)
    if t == nil then return nil end
    return t[0], t[1], t[2], t[3]
end

-- Mudlet getRoomCharColor(roomID) → r, g, b, or (nil, errMsg) when the room
-- doesn't exist. JS returns a 0-indexed array, or the message for the miss.
function getRoomCharColor(roomId)
    local t = __getRoomCharColor(roomId)
    if type(t) == 'string' then return nil, t end
    if t == nil then return nil end
    -- Three channels: a symbol colour carries no alpha in Mudlet, unlike the
    -- border colour, which does.
    return t[0], t[1], t[2]
end

-- Mudlet getRoomHidden(roomID) → bool, or (false, errMsg) when the room
-- doesn't exist. JS returns nil for the miss (false is a valid not-hidden
-- value).
function getRoomHidden(roomId)
    local h = __getRoomHidden(roomId)
    if h == nil then return nil, "room with given id not found" end
    return h
end

-- Mudlet getHiddenRooms(areaID) → 1-indexed sequential table of room ids,
-- or (false, errMsg) when the area is missing. JS hands back an array
-- (wasmoon 0-indexed in Lua) or nil; rebuild as a 1-based table (same
-- pattern as getRoomUserDataKeys).
function getHiddenRooms(areaId)
    local raw = __getHiddenRooms(areaId)
    if raw == nil then return nil, "no area with given id found" end
    local out = {}
    if type(raw) == 'table' then
        local i = 0
        while raw[i] ~= nil do
            out[#out + 1] = raw[i]
            i = i + 1
        end
        if #out == 0 then
            for _, v in ipairs(raw) do out[#out + 1] = v end
        end
    end
    return out
end

-- Mudlet getSelection([windowName]) → text, start, length. With no active
-- selection Mudlet returns ("", 0, 0) (not nil) — GUIUtils.lua's replace() and
-- other callers test for exactly that tuple. JS hands back a 0-indexed array,
-- nil for the no-selection case, or the refusal message for a selection that no
-- longer fits the line the cursor is on — which is (nil, errMsg), a third answer
-- and not the same as having no selection.
function getSelection(windowName)
    local t = __getSelection(windowName)
    if t == nil then return "", 0, 0 end
    if type(t) == 'string' then return nil, t end
    return t[0], t[1], t[2]
end

-- Mudlet getFgColor([windowName]) / getBgColor([windowName]) → r, g, b of the
-- character at the current selection's start position. Returns no values when
-- there is no selection (so `r, g, b = getFgColor()` yields three nils, the
-- same shape Mudlet produces for out-of-bounds cursors). A window that is not
-- there is refused as the console functions refuse one.
function getFgColor(windowName)
    local err = __mudlet_console_missing(windowName)
    if err then return nil, err end
    local t = __getFgColor(windowName)
    if t == nil then return end
    return t[0], t[1], t[2]
end

function getBgColor(windowName)
    local err = __mudlet_console_missing(windowName)
    if err then return nil, err end
    local t = __getBgColor(windowName)
    if t == nil then return end
    return t[0], t[1], t[2]
end

-- Mudlet getTextFormat([windowName]) → table describing the display attributes
-- of the character at the current selection's start, or (nil, errMsg) when
-- there is no usable selection. JS returns a flat 0-indexed array of primitives
-- (see __getTextFormat); rebuild the documented table here, with 1-indexed
-- {r, g, b} foreground/background triples.
function getTextFormat(windowName)
    local t = __getTextFormat(windowName)
    if type(t) == 'string' then return nil, t end
    return {
        bold = t[0],
        italic = t[1],
        underline = t[2],
        strikeout = t[3],
        reverse = t[4],
        overline = t[5],
        concealed = t[6],
        alternateFont = t[7],
        blinking = t[8],
        foreground = { t[9], t[10], t[11] },
        background = { t[12], t[13], t[14] },
        -- What is actually drawn under the character: "none", "solid", "wavy",
        -- "dotted" or "dashed". Appended after the colours rather than beside
        -- `underline` so the flat array's existing indices do not shift.
        underlineStyle = t[15],
        -- A key of its own, as desktop's: scripts compare background with
        -- {r, g, b}, so it stays three long.
        backgroundAlpha = t[16],
    }
end

-- Mudlet getMapUserData(key). Returns the stored value on success or
-- (false, errMsg) when the key isn't set.
function getMapUserData(key)
    local v = __getMapUserData(key)
    if v == nil then return nil, "no such map user data key" end
    return v
end

-- Mudlet getRoomUserDataKeys(id) → sequential Lua table of the user-data keys
-- stored on the room, or nil when the room does not exist. JS hands back a
-- 0-indexed array (wasmoon convention) or nil; rebuild as a 1-indexed table.
function getRoomUserDataKeys(id)
    local raw = __getRoomUserDataKeys(id)
    if raw == nil then return nil end
    local out = {}
    if type(raw) == 'table' then
        local i = 0
        while raw[i] ~= nil do
            out[#out + 1] = raw[i]
            i = i + 1
        end
        if #out == 0 then
            for _, v in ipairs(raw) do out[#out + 1] = v end
        end
    end
    return out
end

-- Mudlet getExitStubs1(id) → 1-indexed variant of getExitStubs. The base
-- `getExitStubs` binding hands back a wasmoon array (0-indexed in Lua); walk
-- it and rebuild as a 1-indexed sequence.
function getExitStubs1(id)
    local raw, err = getExitStubs(id)
    if raw == nil then return nil, err end
    local out = {}
    local i = 0
    while raw[i] ~= nil do
        out[i + 1] = raw[i]
        i = i + 1
    end
    return out
end

-- Walk a wasmoon 0-indexed array proxy (Object.keys → 0..n-1) into a 1-indexed
-- Lua sequence. Shared by the 1-indexed mapper wrappers below.
local function reindex1(raw)
    if raw == nil then return nil end
    local out, i = {}, 0
    while raw[i] ~= nil do out[i + 1] = raw[i]; i = i + 1 end
    return out
end

-- Mudlet getAreaRooms1(areaID) → 1-indexed variant of getAreaRooms (which is
-- 0-indexed for legacy reasons).
function getAreaRooms1(areaID)
    return reindex1(getAreaRooms(areaID))
end

-- Mudlet getRoomsByPosition1(areaID, x, y, z) → 1-indexed getRoomsByPosition.
function getRoomsByPosition1(areaID, x, y, z)
    return reindex1(getRoomsByPosition(areaID, x, y, z))
end

-- Mudlet getExitStubsNames(roomID) → 1-indexed direction-name list. The __
-- binding hands back a 0-indexed array, or nil when the room is missing.
function getExitStubsNames(id)
    local raw = __getExitStubsNames(id)
    if raw == nil then
        return nil, "getExitStubsNames: room with id " .. tostring(id) .. " does not exist"
    end
    return reindex1(raw)
end

-- Mudlet getAllRoomEntrances(roomID) → 1-indexed list of rooms with an exit into
-- this one. nil (room missing) → (false, errMsg).
function getAllRoomEntrances(id)
    local raw = __getAllRoomEntrances(id)
    if raw == nil then
        return nil, "getAllRoomEntrances: room with id " .. tostring(id) .. " does not exist"
    end
    return reindex1(raw)
end

-- Mudlet getAreaExits(areaID[, fullData]). Without full data → 1-indexed id
-- array; with → { [fromRoomID] = { [exit] = toRoomID } }, re-keyed to integer
-- room ids (wasmoon stringifies object keys). nil (area missing) →
-- (false, errMsg).
function getAreaExits(areaID, fullData)
    local raw = __getAreaExits(areaID, fullData and true or false)
    if raw == nil then
        return nil, "getAreaExits: area with id " .. tostring(areaID) .. " does not exist"
    end
    if fullData then
        local out = {}
        for k, inner in pairs(raw) do
            local exits = {}
            for cmd, toId in pairs(inner) do exits[cmd] = toId end
            out[tonumber(k) or k] = exits
        end
        return out
    end
    return reindex1(raw)
end

-- Mudlet getCustomLines(roomID). A missing room is desktop's (nil, errMsg),
-- not a bare nil.
function getCustomLines(id)
    local raw = __getCustomLines(id)
    if raw == nil then
        return nil, "getCustomLines: room " .. tostring(__mudlet_int(id) or id) .. " doesn't exist"
    end
    return raw
end

-- Mudlet removeCustomLine(roomID, direction) → true, or (nil, errMsg) when the
-- room, the exit or the line is missing.
function removeCustomLine(id, direction)
    local err = __removeCustomLine(id, direction)
    if err == nil then return true end
    return nil, err
end

-- Mudlet getCustomLines1(roomID) → getCustomLines with 1-indexed point arrays.
-- Rebuilt entirely off the wasmoon proxy so callers hold a plain Lua table.
function getCustomLines1(id)
    local raw = getCustomLines(id)
    if raw == nil then
        return nil, "getCustomLines1: room " .. tostring(id) .. " doesn't exist"
    end
    -- getCustomLines points carry no z; a line lies on its room's level.
    local _, _, z = getRoomCoordinates(id)
    local out = {}
    for dir, line in pairs(raw) do
        local pts, i = {}, 0
        local src = line.points or {}
        while src[i] ~= nil do
            local p = src[i]
            -- Positional, not keyed: the "1" variant hands back {x, y, z}
            -- triples the way addCustomLine takes them, so a line read here can
            -- be drawn straight into another room. getCustomLines keeps the
            -- keyed, 0-indexed form it has always had.
            pts[i + 1] = { p.x, p.y, z }
            i = i + 1
        end
        local a = line.attributes or {}
        local c = a.color or {}
        out[dir] = {
            -- The colour is a LIST here, not a keyed table: Mudlet hands back
            -- {r, g, b} positionally, which is also the shape addCustomLine
            -- takes, so a line can be read from one room and drawn into another
            -- without being taken apart in between.
            attributes = { color = { c.r, c.g, c.b }, style = a.style, arrow = a.arrow },
            points = pts,
        }
    end
    return out
end

-- Mudlet searchRoom(roomID|name[, caseSensitive[, exactMatch]]). By id → name
-- string (false on miss). By name → { [roomID] = name } with integer ids
-- (wasmoon stringifies the keys).
function searchRoom(...)
    local top = select('#', ...)
    local arg, caseSensitive, exactMatch = ...
    -- A room is named by a string or numbered by an integer; anything else is
    -- a type error rather than a search that finds nothing. The two optional
    -- flags are booleans, and a string in either slot is the mistake that
    -- silently turned an inexact search exact.
    if type(arg) ~= 'string' and __mudlet_num(arg) == nil then
        error('searchRoom: bad argument #1 ("room name" as string expected, got '
            .. type(arg) .. '!)', 2)
    end
    if top > 1 and caseSensitive ~= nil and type(caseSensitive) ~= 'boolean' then
        error('searchRoom: bad argument #2 type ("case sensitive" as boolean is optional, got '
            .. type(caseSensitive) .. '!)', 2)
    end
    if top > 2 and exactMatch ~= nil and type(exactMatch) ~= 'boolean' then
        error('searchRoom: bad argument #3 type ("exact match" as boolean is optional, got '
            .. type(exactMatch) .. '!)', 2)
    end
    local raw = __searchRoom(arg, caseSensitive and true or false, exactMatch and true or false)
    if type(raw) == 'table' then
        local out = {}
        for k, v in pairs(raw) do out[tonumber(k) or k] = v end
        return out
    end
    return raw
end

-- Mudlet searchRoomUserData / searchAreaUserData ([key[, value]]) → 1-indexed
-- list: all keys (no value arg & no key), all values for a key, or matching ids.
function searchRoomUserData(key, value)
    return reindex1(__searchRoomUserData(key, value))
end
function searchAreaUserData(key, value)
    return reindex1(__searchAreaUserData(key, value))
end

-- Mudlet lockSpecialExit(fromID, toID, command, lockIfTrue) and
-- hasSpecialExitLock(fromID, toID, command). The toID argument is accepted for
-- signature compatibility and ignored — locks are resolved via the command.
function lockSpecialExit(fromID, _toID, command, lockIfTrue)
    local r = __lockSpecialExit(fromID, command, lockIfTrue and true or false)
    if r == true then return true end
    return nil, r
end
function hasSpecialExitLock(fromID, _toID, command)
    local r = __hasSpecialExitLock(fromID, command)
    if type(r) == 'boolean' then return r end
    return nil, r
end

-- Mudlet connectExitStub(fromID, direction) | (fromID, toID[, direction]) →
-- true, or (false, errMsg) on any failure.
function connectExitStub(fromID, a2, a3)
    local r = __connectExitStub(fromID, a2, a3)
    if r == true then return true end
    return nil, r
end

-- Mudlet getRoomUserData(id, key [, fullErr]). Default form returns "" when
-- either the room or the key is missing (so scripts can safely concatenate
-- the result). With `fullErr=true` the two miss cases are distinguishable:
--   room missing → (false, "room with given id not found")
--   key missing  → (false, "no such room user data key")
function getRoomUserData(id, key, fullErr)
    local r = __getRoomUserData(id, key)
    if type(r) == 'table' then
        if r.value ~= nil then return r.value end
        if fullErr then
            if r.miss == 'room' then
                return nil, "room with given id ('" .. tostring(r.id or id) .. "') not found"
            end
            return nil, "no such room user data key ('" .. tostring(r.key or key) .. "')"
        end
        return ""
    end
    return r or ""
end

-- Mudlet getAllRoomUserData(id) → { key = value } table, or (false, errMsg)
-- when the room is missing. JS hands the dict over with its string keys intact
-- (and `nil` for the miss), so we only shape the miss case.
function getAllRoomUserData(id)
    local raw = __getAllRoomUserData(id)
    if raw == nil then return nil, "room with given id not found" end
    return raw
end

-- Mudlet clearRoomUserData(id) → true when data was cleared, false when the
-- room had none, (false, errMsg) when the room is missing (JS hands back nil).
function clearRoomUserData(id)
    local r = __clearRoomUserData(id)
    if r == nil then return nil, "room with given id not found" end
    return r
end

-- Mudlet clearRoomUserDataItem(id, key) → true when the key existed, false
-- when it didn't, (false, errMsg) when the room is missing.
function clearRoomUserDataItem(id, key)
    local r = __clearRoomUserDataItem(id, key)
    if r == nil then return nil, "room with given id not found" end
    return r
end

-- Mudlet resetRoomArea(id) → true on success, (false, errMsg) when the room is
-- missing. Moves the room to the void area (-1).
function resetRoomArea(id)
    local r = __resetRoomArea(id)
    if r == nil then return nil, "room with given id not found" end
    return r
end

-- Mudlet getAreaTableSwap() → { [areaID] = name }. JS hands the record over
-- with numeric ids stringified (wasmoon convention); re-key via tonumber so
-- scripts can index by integer area id.
function getAreaTableSwap()
    local raw = __getAreaTableSwap()
    local out = {}
    if type(raw) == 'table' then
        for k, v in pairs(raw) do
            local id = tonumber(k)
            if id then out[id] = v end
        end
    end
    return out
end

-- Mudlet getAreaUserData(areaID, key) → the stored value, or (false, errMsg)
-- distinguishing a missing area from a missing key (mirrors getRoomUserData's
-- fullErr branch — area data has no short-circuit "" default in Mudlet).
function getAreaUserData(areaId, key)
    local r = __getAreaUserData(areaId, key)
    if type(r) == 'table' then
        if r.value ~= nil then return r.value end
        if r.miss == 'area' then
            return nil, "no area with id " .. tostring(r.id or areaId) .. " found"
        end
        return nil, "no user data with key '" .. tostring(r.key or key) .. "' in area"
    end
    return nil, "no area user data"
end

-- Mudlet getAllAreaUserData(areaID) → { key = value }, or (false, errMsg) when
-- the area is missing.
function getAllAreaUserData(areaId)
    local raw = __getAllAreaUserData(areaId)
    if raw == nil then return nil, "no area with given id found" end
    return raw
end

-- Mudlet clearAreaUserData(areaID) → true/false, or (false, errMsg) when the
-- area is missing. clearAreaUserDataItem(areaID, key) mirrors it for one key.
function clearAreaUserData(areaId)
    local r = __clearAreaUserData(areaId)
    if r == nil then return nil, "no area with given id found" end
    return r
end

function clearAreaUserDataItem(areaId, key)
    local r = __clearAreaUserDataItem(areaId, key)
    if r == nil then return nil, "no area with given id found" end
    return r
end

-- Mudlet getGridMode(areaID) → bool, or (false, errMsg) when the area is
-- missing (JS hands back nil for the miss; false is a valid grid-mode value).
function getGridMode(areaId)
    local r = __getGridMode(areaId)
    if r == nil then return nil, "no area with given id found" end
    return r
end

-- Mudlet getAreaGraph() → { areas = { [areaID] = {name, x, y, rooms, radius,
-- pinned} }, links = { {from, to, exits}, ... } }: the areas as a graph, each
-- placed in a world layout that is kept in the map's user data.
function getAreaGraph()
    local raw = __getAreaGraph()
    local areas, links = {}, {}
    local i = 0
    while raw.areas[i] ~= nil do
        local a = raw.areas[i]
        areas[a.id] = { name = a.name, x = a.x, y = a.y, rooms = a.rooms, radius = a.radius, pinned = a.pinned }
        i = i + 1
    end
    i = 0
    while raw.links[i] ~= nil do
        local l = raw.links[i]
        links[#links + 1] = { from = l.from, to = l.to, exits = l.exits }
        i = i + 1
    end
    return { areas = areas, links = links }
end

-- Mudlet setAreaGraphPosition(areaID, x, y) → true, pinning the area there;
-- (nil, errMsg) for an unknown area or a coordinate out of range.
function setAreaGraphPosition(areaId, x, y)
    local r = __setAreaGraphPosition(areaId, x, y)
    if r ~= true then return nil, r end
    return true
end

-- Mudlet resetAreaGraphLayout([keepPinned]) → true, laying the areas out
-- afresh, keeping the pinned ones where they are when asked.
function resetAreaGraphLayout(keepPinned)
    return __resetAreaGraphLayout(keepPinned == true)
end

-- Mudlet getMapEnvironmentKit(envID) → kit name, and whether the map names
-- it (true) rather than it being guessed from the environment's colour.
function getMapEnvironmentKit(environmentId)
    local r = __getMapEnvironmentKit(environmentId)
    return r[0], r[1]
end

-- Mudlet getMapEnvColor(envID) → r, g, b, a, and whether the map gives the
-- environment a colour rather than the mapper falling back to its red.
function getMapEnvColor(environmentId)
    local c = __getMapEnvColor(environmentId)
    return c[0], c[1], c[2], c[3], c[4]
end

-- Mudlet unsetCustomEnvColor(envID) → true, or (nil, errMsg) when the
-- environment is one of the 16 defaults, has no custom colour, or a room is
-- still drawn in it.
function unsetCustomEnvColor(environmentId)
    local r = __unsetCustomEnvColor(environmentId)
    if r ~= true then return nil, r end
    return true
end

-- Mudlet getMapEnvironmentKits() → { [envID] = kit } for the kits the map
-- names, keyed by number as desktop's lua_pushnumber keys them.
function getMapEnvironmentKits()
    local kits = {}
    for id, kit in pairs(__getMapEnvironmentKits()) do
        kits[tonumber(id)] = kit
    end
    return kits
end

-- Mudlet setMapEnvironmentKit(envID [, kit]) → true; nil or "" clears the
-- name. A kit it does not know, or saved kits that are not a JSON object, is
-- (nil, errMsg) — warnArgumentValue's message alone.
function setMapEnvironmentKit(environmentId, kit)
    local r = __setMapEnvironmentKit(environmentId, kit)
    if r ~= true then return nil, r end
    return true
end

-- Mudlet getRoomName(id) → name string on success, (false, errMsg) on miss.
function getRoomName(id)
    local n = __getRoomName(id)
    if n == nil then return nil, "room with given id not found" end
    return n
end

-- Mudlet getRoomHashByID(id) → hash string on success, (false, errMsg) when
-- the room is missing or has no hash assigned.
function getRoomHashByID(id)
    local h = __getRoomHashByID(id)
    if h == nil then return nil, "no hash for given room id" end
    return h
end

-- Mudlet deleteLabel(name) → true on success, (false, errMsg) when the label
-- doesn't exist.
function deleteLabel(name)
    if name == '' then return false, "a label cannot have an empty string as its name" end
    __mudlet_forget_geometry(name)
    if __deleteLabel(name) then return true end
    return false, "label name '" .. tostring(name) .. "' not found"
end

-- deleteMiniConsole/deleteCommandLine/deleteScrollBox mirror deleteLabel: true on
-- success, (false, errMsg) when the target doesn't exist. The main command line
-- is protected (Mudlet refuses to delete it).
function deleteMiniConsole(name)
    if name == '' then return false, "a miniconsole cannot have an empty string as its name" end
    __mudlet_forget_geometry(name)
    if __deleteMiniConsole(name) then return true end
    return false, "miniconsole name '" .. tostring(name) .. "' not found"
end

function deleteCommandLine(name)
    __mudlet_forget_geometry(name)
    if name == "main" then
        return false, "the main command line cannot be deleted"
    end
    if __deleteCommandLine(name) then return true end
    return false, "command line \"" .. tostring(name) .. "\" does not exist"
end

-- Mudlet setMainCommandLineGeometry([window,] x, y, width, height[, maxHeight]):
-- takes the main command line out of the footer row and places it in the main
-- window, a user window or a scroll box. true, or nil and why it was refused.
-- See MainCommandLinePlacement.ts.
function setMainCommandLineGeometry(...)
    local fname = "setMainCommandLineGeometry"
    local window, x, y, width, height, maxHeight
    local base = 0
    if type((...)) == "string" then
        window, x, y, width, height, maxHeight = ...
        base = 1
    else
        window = "main"
        x, y, width, height, maxHeight = ...
    end
    local function int(v, n, optional)
        if v == nil and optional then return nil end
        if type(v) ~= "number" then
            error("bad argument #" .. (base + n) .. " type (" .. ({"x", "y", "width", "height", "maximum height"})[n]
                .. " as number expected, got " .. type(v) .. "!)", 3)
        end
        return v >= 0 and math.floor(v) or -math.floor(-v)
    end
    x, y, width, height = int(x, 1), int(y, 2), int(width, 3), int(height, 4)
    maxHeight = int(maxHeight, 5, true)
    local ok = __setMainCommandLineGeometry(window, x, y, width, height, maxHeight)
    if ok == true then return true end
    return nil, ok
end

-- Mudlet getMainCommandLineGeometry() → x, y, width, height, window, maxHeight
-- (six values, the last nil when there is no maximum), or nil while the line is
-- in the footer row.
function getMainCommandLineGeometry()
    local g = __getMainCommandLineGeometry()
    if not g then return nil end
    return g.x, g.y, g.width, g.height, g.window, g.maxHeight
end

-- Mudlet resetMainCommandLineGeometry() → true: the main command line back in
-- the footer row.
function resetMainCommandLineGeometry()
    return __resetMainCommandLineGeometry()
end

function deleteScrollBox(name)
    if name == '' then return false, "a scrollbox cannot have an empty string as its name" end
    __mudlet_forget_geometry(name)
    if __deleteScrollBox(name) then return true end
    return false, "scroll box \"" .. tostring(name) .. "\" does not exist"
end

-- Mudlet setLabelStyleSheet(name, css) → true on success, (nil, errMsg) for an
-- empty name or a label that doesn't exist.
function setLabelStyleSheet(name, css)
    if name == "" then
        return nil, "a label name cannot have an empty string as the name"
    end
    if __setLabelStyleSheet(name, css) then return true end
    return nil, "label name '" .. tostring(name) .. "' not found"
end

-- The label functions all report a miss as (nil, message), but Mudlet's wordings
-- genuinely differ between them — "label '%s' does not exist" for the readback
-- pair, "label name '%s' not found" for the setters, "label '%s' not found" for
-- the link-style trio. UI_spec asserts each verbatim, so they are grouped by
-- wording here rather than funnelled through one message.
-- Name collisions across the widget namespace. Labels, miniconsoles, user
-- windows, scroll boxes and command lines all share one set of names in Mudlet,
-- and each creator reports a clash its own way: createLabel refuses outright and
-- leaves the existing label untouched, while createMiniConsole/createScrollBox
-- move and resize what is already there and say so. UI_spec asserts each
-- wording, and that a refused createLabel really did not move anything.
do
    local _rawCreateLabel = createLabel
    function createLabel(...)
        local argc = select('#', ...)
        local a = { ... }
        -- Two leading strings mean the parented form, which shifts every
        -- coordinate one place right — hence the two argument-number bases.
        local parented = type(a[1]) == 'string' and type(a[2]) == 'string'
        local name = parented and a[2] or a[1]
        local base = parented and 3 or 2
        local labels = { "x-coordinate", "y-coordinate", "width", "height" }
        for i = 1, 4 do
            local v = __mudlet_int(a[base + i - 1])
            if v == nil then
                error("createLabel: bad argument #" .. (base + i - 1) .. " type (label "
                    .. labels[i] .. " as number expected, got "
                    .. type(a[base + i - 1]) .. "!)", 2)
            end
            a[base + i - 1] = v
        end
        -- fillBackground and clickthrough are flags given as a boolean or as a
        -- number (0/1) — lua_isnumber, so a numeric string counts too. The
        -- clickthrough flag is optional.
        local flags = { "fillBackground", "clickthrough" }
        for i = 1, 2 do
            local at = base + 3 + i
            local v = a[at]
            if not (i == 2 and v == nil) and type(v) ~= 'boolean' and tonumber(v) == nil then
                error("createLabel: bad argument #" .. at .. " type (label " .. flags[i]
                    .. " as boolean/number (0/1) expected, got " .. type(v) .. "!)", 2)
            end
        end
        -- The delete functions refuse the empty name, so a label made under it
        -- could never go (Host::createLabel refuses it first).
        if name == '' then
            return false, "a label cannot have an empty string as its name"
        end
        -- The parent has to be a window that can hold a label: a user window or
        -- a scroll box. Naming anything else used to put the label in the MAIN
        -- window instead, which is nowhere the caller asked for and left them
        -- hunting for a label that was on screen all along (Host::createLabel).
        if parented then
            local parent = a[1]
            local parentKind = __windowType(parent)
            if parent ~= '' and parent ~= 'main'
                and parentKind ~= 'userwindow' and parentKind ~= 'scrollbox' then
                return false, "window '" .. tostring(parent) .. "' not found"
            end
        end
        local kind = __windowType(name)
        if kind == 'label' then
            return false, "label '" .. tostring(name) .. "' already exists"
        end
        -- A buffer lives in the same console map as a miniconsole on desktop,
        -- so it blocks the name just the same (mudlet-web#380).
        if kind == 'miniconsole' or kind == 'userwindow' or kind == 'buffer' then
            return false, "a miniconsole/userwindow with the name '" .. tostring(name)
                .. "' already exists"
        end
        if kind == 'scrollbox' or kind == 'commandline' or kind == 'textedit' then
            return false, "a scroll box, command line or text edit with the name '" .. tostring(name)
                .. "' already exists"
        end
        __mudlet_forget_geometry(name)
        return _rawCreateLabel(unpack(a, 1, argc))
    end

    -- These two are not refusals: the existing widget IS moved and resized, and
    -- the false is only how Mudlet says "I reused what was there".
    --
    -- createMiniConsole also meets the other consoles desktop keeps in the same
    -- maps (TMainConsole::createMiniConsole): a buffer of that name is moved and
    -- resized like a miniconsole and stays a buffer, while a user window is
    -- refused outright and left as it was (mudlet-web#380).
    local function reuseReporter(raw, kind, noun, alsoReuses, refuses)
        return function(...)
            local a = { ... }
            local parented = type(a[1]) == 'string' and type(a[2]) == 'string'
            local name = parented and a[2] or a[1]
            -- Refused as the delete functions refuse it: a widget made under the
            -- empty name could never be deleted again.
            if name == '' then
                return false, "a " .. kind .. " cannot have an empty string as its name"
            end
            -- Desktop keeps the main console apart from the sub-consoles it
            -- names, so it can make one called "main"; here "main" IS the main
            -- console in every registry a widget is kept in, and a second
            -- widget under it would be taken for it (e2e/knownDivergences.ts).
            if name == 'main' then
                return false, "a " .. kind .. " cannot be named 'main', the main console's name"
            end
            local found = __windowType(name)
            if refuses and found == refuses then
                return false, "miniconsole/userwindow '" .. tostring(name) .. "' already exists"
            end
            local existed = found == kind or (alsoReuses ~= nil and found == alsoReuses)
            __mudlet_forget_geometry(name)
            local r = raw(...)
            if existed then
                return false, noun .. " '" .. tostring(name) .. "' already exists, moving/resizing '"
                    .. tostring(name) .. "'"
            end
            return r
        end
    end
    createMiniConsole = reuseReporter(createMiniConsole, 'miniconsole', 'miniconsole', 'buffer', 'userwindow')
    createScrollBox   = reuseReporter(createScrollBox,   'scrollbox',   'scrollBox')

    -- openUserWindow(name [, loadLayout [, autoDock [, area]]]). Every argument
    -- is type-checked before the window is touched, so a refused call leaves no
    -- window behind — UI_spec proves that by asking windowType() afterwards.
    --
    -- The two spaces after "openUserWindow:" on the first one are Mudlet's own
    -- typo (#10418), and the spec pins the message verbatim, so they stay.
    local _rawOpenUserWindow = openUserWindow
    function openUserWindow(...)
        local top = select('#', ...)
        local name, loadLayout, autoDock, area = ...
        if type(name) ~= 'string' then
            error('openUserWindow: bad argument #1 type (name as string expected, got '
                .. __mudlet_typename(name, top >= 1) .. '!)', 2)
        end
        if top > 1 and loadLayout ~= nil and type(loadLayout) ~= 'boolean' then
            error('openUserWindow: bad argument #2 type (loadLayout as boolean is optional, got '
                .. type(loadLayout) .. '!)', 2)
        end
        if top > 2 and autoDock ~= nil and type(autoDock) ~= 'boolean' then
            error('openUserWindow: bad argument #3 type (autoDock as boolean is optional, got '
                .. type(autoDock) .. '!)', 2)
        end
        if top > 3 and type(area) ~= 'string' then
            error('openUserWindow: bad argument #4 type (area as string expected, got '
                .. type(area) .. '!)', 2)
        end
        -- Host::openWindow, in its order: the empty name, a label of that name,
        -- then a console of that name that is not a user window (a miniconsole
        -- or a buffer) — the user window would have to be a second widget
        -- under the same name.
        if name == '' then
            return nil, "an userwindow cannot have an empty string as its name"
        end
        local kind = __windowType(name)
        if kind == 'label' then
            return nil, "label with the name '" .. tostring(name) .. "' already exists"
        end
        if kind == 'miniconsole' or kind == 'buffer' then
            return nil, "userwindow '" .. name .. "' already exists"
        end
        -- An area Mudlet does not know is refused only AFTER the window is
        -- open: Host::openWindow creates and shows it first, then finds no
        -- side to dock it on, so the window stays where a new one goes.
        local knownArea = true
        if top > 3 and area ~= '' then
            local a = area:lower()
            knownArea = a == 't' or a == 'top' or a == 'b' or a == 'bottom'
                or a == 'r' or a == 'right' or a == 'l' or a == 'left'
                or a == 'f' or a == 'floating'
        end
        __mudlet_forget_geometry(name)
        if not knownArea then
            _rawOpenUserWindow(unpack({ ... }, 1, 3))
            return nil, 'docking option "' .. area:lower() .. '" not available. available docking options are'
                .. ' "t" top, "b" bottom, "r" right, "l" left and "f" floating'
        end
        -- A string is Host::openWindow's refusal for a window a handler the
        -- call ran deleted, or put another in the place of, as it opened.
        local r = _rawOpenUserWindow(...)
        if type(r) == 'string' then return nil, r end
        return r
    end

    -- Both take the widget name as argument #1 and have nothing sensible to do
    -- without it.
    local function requireName(raw, who)
        return function(rawName, ...)
            local name = __mudlet_str(rawName)
            if name == nil then
                error(who .. ": bad argument #1 type (name as string expected, got "
                    .. type(rawName) .. "!)", 2)
            end
            __mudlet_forget_geometry(name)
            return raw(name, ...)
        end
    end
    createTextEdit    = requireName(createTextEdit,    "createTextEdit")
    createCommandLine = requireName(createCommandLine, "createCommandLine")
end

-- Mudlet setTextFormat(window, r1,g1,b1, r2,g2,b2, bold, underline, italics
-- [, strikeout [, overline [, reverse [, blinkMode]]]]).
--
-- Everything is validated before the console is touched. Mudlet #9576 was
-- exactly this function building its objects first and validating after, so a
-- rejected call leaked them; UI_spec asserts both the messages and that nothing
-- was left behind. Note the odd one out: an unknown window reports **false**
-- here, not the nil the rest of the UI API uses.
do
    local _raw = setTextFormat
    -- Each checker returns the converted value; the coerced list is what gets
    -- forwarded, so the JS binding never sees the raw "255".
    local function checkNumber(v, argN)
        local num = __mudlet_num(v)
        if num == nil then
            error("setTextFormat: bad argument #" .. argN .. " type (number expected, got "
                .. type(v) .. "!)", 3)
        end
        return num
    end
    -- Mudlet takes a boolean OR a number for the format flags (non-zero
    -- enables), and lua_isnumber counts a numeric string among the numbers.
    local function checkFlag(v, argN)
        if type(v) == 'boolean' then return v end
        local num = __mudlet_num(v)
        if num == nil then
            error("setTextFormat: bad argument #" .. argN .. " type (boolean expected, got "
                .. type(v) .. "!)", 3)
        end
        return num
    end
    function setTextFormat(win, ...)
        local n = select('#', ...)
        local a = { ... }
        -- #1 is type-checked with the rest, before the window is looked for.
        -- An empty name, like an omitted one, is the main console.
        if win ~= nil then
            local name = __mudlet_str(win)
            if name == nil then
                error("setTextFormat: bad argument #1 type (window name as string expected, got "
                    .. type(win) .. "!)", 2)
            end
            win = name ~= '' and name or 'main'
        end
        -- #2..#7 are the two colour triples, #8..#10 the required attributes.
        for i = 1, 6 do a[i] = checkNumber(a[i], i + 1) end
        for i = 7, 9 do a[i] = checkFlag(a[i], i + 1) end
        -- #11..#13 are optional attributes, #14 the optional blink mode.
        for i = 10, 12 do
            if a[i] ~= nil then a[i] = checkFlag(a[i], i + 1) end
        end
        if a[13] ~= nil then
            -- lua_isstring, so a number reaches the value check below and is
            -- rejected there as a bad blink mode rather than as a bad type.
            local blink = __mudlet_str(a[13])
            if blink == nil then
                error("setTextFormat: bad argument #14 type (string expected, got "
                    .. type(a[13]) .. "!)", 2)
            end
            a[13] = blink
            if blink ~= 'none' and blink ~= 'slow' and blink ~= 'fast' then
                return nil, __mudlet_must_be_one_of("blink mode", { "none", "slow", "fast" }, blink)
            end
        end
        if win ~= nil and win ~= 'main' and __windowType(win) == nil then
            return false, "window '" .. tostring(win) .. "' does not exist"
        end
        return _raw(win, unpack(a, 1, n))
    end
end

-- Existence is checked with __windowType rather than by trusting each binding's
-- return value: several of these answer nothing at all on success (JS `void`
-- arrives as nil), so "falsy" cannot distinguish "worked" from "no such label".
__mudlet_label_missing = function(name, message)
    if name == "" then return "label name cannot be an empty string" end
    if __windowType(name) == 'label' then return nil end
    return (message:gsub("%%s", tostring(name)))
end

do
    local function labelGuard(fn, message)
        return function(name, ...)
            name = __mudlet_str(name) or name
            local err = __mudlet_label_missing(name, message)
            if err then return nil, err end
            fn(name, ...)
            return true
        end
    end
    setLabelToolTip   = labelGuard(setLabelToolTip,   "label name '%s' not found")
    -- TLuaInterpreter::setLabelCursor. GUIUtils.lua's wrapper turns every name
    -- in mudlet.cursor into its number, so a name still arriving here is one it
    -- does not know — refused, but only once the label itself has been found,
    -- the order a number out of range is refused in too. A numeric string is
    -- that number, as Lua's own coercion reads it.
    do
        local raw = setLabelCursor
        setLabelCursor = function(name, shape)
            if type(name) ~= 'string' and type(name) ~= 'number' then
                error("setLabelCursor: bad argument #1 type (label name as string expected, got "
                    .. type(name) .. "!)", 2)
            end
            local cursorIsName = type(shape) == 'string' and tonumber(shape) == nil
            local num
            if not cursorIsName then
                num = __mudlet_int(shape)
                if num == nil then
                    error("setLabelCursor: bad argument #2 type (cursortype as number expected, got "
                        .. type(shape) .. "!)", 2)
                end
            end
            name = tostring(name)
            if name == "" then return nil, "a label cannot have an empty string as its name" end
            if __windowType(name) ~= 'label' then
                return nil, "label name '" .. name .. "' not found"
            end
            if cursorIsName then
                return nil, "cursor shape '" .. shape .. "' not found. see https://wiki.mudlet.org/w/CursorShapes"
            end
            -- The shapes the layer below knows: -1 (no cursor of its own) up to
            -- Qt::LastCursor, which is every value in mudlet.cursor.
            if num < -1 or num > 21 then
                return nil, "cursor shape '" .. num .. "' not found. see https://doc.qt.io/qt-5/qt.html#CursorShape-enum"
            end
            raw(name, num)
            return true
        end
    end
    setLinkStyle      = labelGuard(setLinkStyle,      "label '%s' not found")
    resetLinkStyle    = labelGuard(resetLinkStyle,    "label '%s' not found")
    clearVisitedLinks = labelGuard(clearVisitedLinks, "label '%s' not found")

    -- getLabelToolTip: same lookup as the setter, so a label the setter accepts
    -- always reads back.
    function getLabelToolTip(name)
        local labelName = __mudlet_str(name)
        if labelName == nil then
            error("getLabelToolTip: bad argument #1 type (label name as string expected, got "
                .. type(name) .. "!)", 2)
        end
        name = labelName
        local err = __mudlet_label_missing(name, "label name '%s' not found")
        if err then
            -- the setter's wording for the empty case, which is not the
            -- "cannot be an empty string" phrasing the shared helper uses
            if name == '' then return nil, "a label cannot have an empty string as its name" end
            return nil, err
        end
        return __getLabelToolTip(name)
    end

    -- TLuaInterpreter's label accessibility functions. The argument types are
    -- checked (and raised on) by argContracts.ts; what is left is desktop's
    -- order of refusals: an empty name, then a value it does not know, then a
    -- label that is not there - each as (nil, message).
    do
        local EMPTY = "a label cannot have an empty string as its name"
        local function lookup(name)
            if name == "" then return EMPTY end
            if __windowType(name) ~= 'label' then
                return "label name '" .. name .. "' not found"
            end
        end
        local function setter(raw, check)
            return function(name, value)
                name, value = __mudlet_str(name) or name, __mudlet_str(value) or value
                if name == "" then return nil, EMPTY end
                local bad = check and check(value)
                if bad then return nil, bad end
                local err = lookup(name)
                if err then return nil, err end
                raw(name, value)
                return true
            end
        end
        local function getter(raw)
            return function(name)
                name = __mudlet_str(name) or name
                local err = lookup(name)
                if err then return nil, err end
                return raw(name)
            end
        end
        setLabelAccessibleName = setter(__mudlet_setLabelAccessibleName)
        getLabelAccessibleName = getter(__mudlet_getLabelAccessibleName)
        setLabelAccessibleRole = setter(__mudlet_setLabelAccessibleRole, function(role)
            if role ~= "button" and role ~= "text" and role ~= "" then
                return "'" .. role .. "' is not a valid role - use 'button', 'text', or '' to decide by the label's callbacks"
            end
        end)
        getLabelAccessibleRole = getter(__mudlet_getLabelAccessibleRole)
        setLabelLiveRegion = setter(__mudlet_setLabelLiveRegion, function(mode)
            if mode ~= "polite" and mode ~= "assertive" and mode ~= "off" then
                return "'" .. mode .. "' is not a valid live region - use 'polite', 'assertive' or 'off'"
            end
        end)
        getLabelLiveRegion = getter(__mudlet_getLabelLiveRegion)

        -- A reading for a screen reader to give, as for a gauge's back label;
        -- the role becomes "progressbar" while it is set (a button stays one).
        local function finite(x) return x == x and x ~= math.huge and x ~= -math.huge end
        function setLabelAccessibleValue(name, value, minimum, maximum)
            name = __mudlet_str(name) or name
            if name == "" then return nil, EMPTY end
            value, minimum, maximum = tonumber(value), tonumber(minimum) or 0, tonumber(maximum) or 100
            if not (finite(value) and finite(minimum) and finite(maximum)) then
                return nil, "the value, minimum and maximum must be finite numbers"
            end
            if minimum >= maximum then
                return nil, string.format("the minimum (%s) must be less than the maximum (%s)", minimum, maximum)
            end
            local err = lookup(name)
            if err then return nil, err end
            __mudlet_setLabelAccessibleValue(name, value, minimum, maximum)
            return true
        end
        function getLabelAccessibleValue(name)
            name = __mudlet_str(name) or name
            local err = lookup(name)
            if err then return nil, err end
            local reading = __mudlet_getLabelAccessibleValue(name)
            if not reading then return nil end
            return reading.value, reading.min, reading.max
        end
        function clearLabelAccessibleValue(name)
            name = __mudlet_str(name) or name
            local err = lookup(name)
            if err then return nil, err end
            __mudlet_clearLabelAccessibleValue(name)
            return true
        end
    end

    -- getLabelStyleSheet answers "" for a label that exists but has no CSS, so
    -- the miss has to be told apart by asking whether the label is there.
    local _rawGetLabelStyleSheet = getLabelStyleSheet
    function getLabelStyleSheet(name)
        local err = __mudlet_label_missing(name, "label '%s' does not exist")
        if err then return nil, err end
        return _rawGetLabelStyleSheet(name)
    end
end

-- ── Text edit widgets (Mudlet createTextEdit) ─────────────────────────────
-- deleteTextEdit → true, or (false, errMsg). getTextEditText → text, or
-- (nil, errMsg). The set/property functions → true, or (nil, errMsg) when the
-- named text edit doesn't exist. The __* primitives return value-or-false.
function deleteTextEdit(name)
    __mudlet_forget_geometry(name)
    if __deleteTextEdit(name) then return true end
    return false, "text edit name '" .. tostring(name) .. "' not found"
end

function getTextEditText(name)
    local t = __getTextEditText(name)
    if t == false then
        return nil, "text edit name '" .. tostring(name) .. "' not found"
    end
    return t
end

do
    local function teSetter(raw)
        return function(name, ...)
            if raw(name, ...) then return true end
            return nil, "text edit name '" .. tostring(name) .. "' not found"
        end
    end
    setTextEditText          = teSetter(__setTextEditText)
    clearTextEdit            = teSetter(__clearTextEdit)
    setTextEditReadOnly      = teSetter(__setTextEditReadOnly)
    setTextEditPlaceholder   = teSetter(__setTextEditPlaceholder)
    setTextEditStyleSheet    = teSetter(__setTextEditStyleSheet)
    setTextEditTabMovesFocus = teSetter(__setTextEditTabMovesFocus)

    -- The font and its size are refused as setFont and setFontSize refuse them,
    -- before the text edit is looked for.
    local setFontRaw, setSizeRaw = teSetter(__setTextEditFont), teSetter(__setTextEditFontSize)
    function setTextEditFont(name, font, ...)
        if type(font) == 'string' and font:find("\0", 1, true) then
            return nil, "font name must not contain a NUL character"
        end
        return setFontRaw(name, font, ...)
    end
    function setTextEditFontSize(name, size, ...)
        local points = tonumber(size)
        if points ~= nil then
            if points <= 0 then return nil, "size cannot be 0 or negative" end
            if points > 1000 then
                return nil, "size " .. tostring(points) .. " is too large, it cannot be more than 1000"
            end
        end
        return setSizeRaw(name, size, ...)
    end
end

-- Mudlet HTTP APIs: every call dispatches a fire-and-forget background
-- request and immediately returns (true, url). Completion/failure is
-- reported via sysXxxHttp* events. The wrappers below add the (true, url)
-- tuple over the `__`-prefixed JS primitives.
-- Mudlet's C++ bindings validate every argument up front (getVerifiedString and
-- validateHttpHeaders in TLuaInterpreterNetworking.cpp) and raise before any
-- request is built; only then is the url checked for validity, which is a
-- (nil, errMsg) return rather than a raise. Mudlet Web's JS primitives coerce
-- instead, so the checks live here. Level 3 puts the error on the caller's line,
-- past this helper and the wrapper that called it.
-- Both checkers COERCE, and both return the converted value — assign it back
-- (`x = __mudlet_check_string(x, ...)`) rather than calling them for effect.
-- Mudlet's checkStringArg is lua_isstring and its checkIntArg/checkNumberArg are
-- lua_isnumber, and in Lua 5.1 those follow the language's own string<->number
-- coercion: a number is a valid string argument and a numeric string is a valid
-- number one. Scripts rely on it — trigger captures are always strings, so
-- `tempLineTrigger(matches[2], matches[3], code)` is ordinary Mudlet code — and a
-- strict type() test here rejected calls that work in Mudlet.
function __mudlet_check_string(value, funcName, index, what, present)
    local str = __mudlet_str(value)
    if str == nil then
        error(funcName .. ": bad argument #" .. index .. " type (" .. what
            .. " as string expected, got " .. __mudlet_typename(value, present) .. "!)", 3)
    end
    return str
end

-- Mudlet's reportInvalidLuaCodeParam (TLuaInterpreter.cpp): the body of a perm*
-- object is read with lua_isstring — so a number is an acceptable *argument* —
-- and is then COMPILED before anything is created. That second half is what
-- rejects permAlias(name, "", "^x$", 999): not the type, but the fact that "999"
-- is not a chunk. Checking only the type accepts it and files a dead body under
-- an alias that can never run, which is precisely the state Mudlet refuses to
-- leave the tree in. Wording is Mudlet's ("bad argument #N (...)", no `type`
-- word, and the raw loadstring message after "invalid Lua code: ").
function __mudlet_check_lua_code(value, funcName, index)
    local str = __mudlet_str(value)
    if str == nil then
        error(funcName .. ": bad argument #" .. index
            .. " (lua script as string expected, got " .. type(value) .. "!)", 3)
    end
    local compiled, cerr = loadstring(str)
    if not compiled then
        error(funcName .. ": bad argument #" .. index
            .. " (invalid Lua code: " .. tostring(cerr) .. ")", 3)
    end
    return str
end

-- Why a timer's body does not compile, or nil. TTimer::compileScript compiles
-- it as the body of a function of its own, under the chunk name "Timer: <name>",
-- so what a plain chunk allows and a function does not - `...` - is refused,
-- and the reason names the timer.
function __mudlet_timer_compile_error(code, name)
    local compiled, err = loadstring("function Timer() " .. code .. "\nend", "Timer: " .. name)
    if compiled then return nil end
    return tostring(err)
end

-- `present` is optional and only matters when the caller counted its own
-- arguments: false makes an absent one report as "no value" the way
-- luaL_typename does, rather than as the "nil" a named parameter degrades to.
function __mudlet_check_number(value, funcName, index, what, present)
    local num = tonumber(value)
    if num == nil then
        error(funcName .. ": bad argument #" .. index .. " type (" .. what
            .. " as number expected, got " .. __mudlet_typename(value, present) .. "!)", 3)
    end
    return num
end

-- getVerifiedInt in full: the type check above, then the range check Mudlet has
-- to make because lua_tointeger hands back a 64-bit value where the C++ side
-- wants an int. Returns the truncated integer.
function __mudlet_check_int(value, funcName, index, what, present)
    __mudlet_check_number(value, funcName, index, what, present)
    local num = __mudlet_int(value)
    -- NaN compares false both ways, so it is tested for rather than let through
    if num ~= num or num < -2147483648 or num > 2147483647 then
        error(funcName .. ": integer over/under-flow in argument #" .. index .. " (" .. what
            .. " as an integer, provided value " .. tostring(value)
            .. " is outside of valid range -2147483648 to 2147483647!)", 3)
    end
    return num
end

-- lua_isnumber + lua_tointeger, the pair behind Mudlet's getVerifiedInt: a
-- numeric string passes the check and is converted, and the result is truncated
-- toward zero rather than rounded. Returns nil when the value is not a number
-- at all, so callers can raise their own Mudlet-worded error.
function __mudlet_int(value)
    local num = tonumber(value)
    if num == nil then return nil end
    if num >= 0 then return math.floor(num) end
    return -math.floor(-num)
end

-- Whether a key code is one Qt has: 0 up to Qt::Key_unknown (0x01FFFFFF).
function __mudlet_valid_key_code(keyCode)
    return keyCode >= 0 and keyCode <= 0x01FFFFFF
end

-- lua_isnumber + lua_tonumber, behind getVerifiedDouble/getVerifiedFloat. Same
-- acceptance as __mudlet_int without the truncation.
function __mudlet_num(value)
    return tonumber(value)
end

-- lua_isstring + lua_tostring, behind getVerifiedString/checkStringArg. A number
-- is a string argument; nothing else is. Lua's tostring uses the same "%.14g"
-- as lua_tostring, so the rendering matches Mudlet's.
function __mudlet_str(value)
    local t = type(value)
    if t == 'string' then return value end
    if t == 'number' then return tostring(value) end
    return nil
end

-- The refusal Mudlet gives a value outside a fixed set of words, in the one
-- wording its API settled on: `<what> must be "a", "b" or "c", got "x"` — no
-- function-name prefix, double quotes, no comma before the "or". The TS twin is
-- mustBeOneOf in src/utils/mustBeOneOf.ts; keep the two in step.
function __mudlet_must_be_one_of(what, values, got)
    local quoted = {}
    for i = 1, #values do quoted[i] = '"' .. tostring(values[i]) .. '"' end
    local list
    if #quoted <= 1 then
        list = quoted[1] or ''
    else
        list = table.concat(quoted, ', ', 1, #quoted - 1) .. ' or ' .. quoted[#quoted]
    end
    return what .. ' must be ' .. list .. ', got "' .. tostring(got) .. '"'
end

-- The item types the tree-walking APIs (isActive, exists, findItems, ancestors,
-- isAncestorsActive...) take, in the order Mudlet names them when refusing one.
__mudlet_ITEM_TYPES = { "alias", "button", "script", "keybind", "timer", "trigger" }
function __mudlet_bad_item_type(got)
    return __mudlet_must_be_one_of("item type", __mudlet_ITEM_TYPES, got)
end

-- luaL_typename, which every Mudlet bad-argument message ends with. It reads
-- the *stack slot*, so an argument nobody passed is "no value" and one passed
-- as nil is "nil" — a distinction Lua loses the moment the arguments become
-- named parameters. Callers that care have to count with select('#', ...) and
-- say which they got; callers that do not can leave `present` out and get the
-- plain type. Mudlet's own messages do make the distinction (UI_spec asserts
-- "got no value" on a missing argument), so it is worth carrying.
function __mudlet_typename(value, present)
    if present == false then return 'no value' end
    return type(value)
end

-- ── Binary armoring across the wasmoon bridge ──────────────────────────────
-- wasmoon marshals strings with emscripten's UTF8ToString / stringToUTF8, so a
-- Lua→JS crossing stops at the first NUL and UTF-8-*decodes* the rest. That is
-- fine for text and silently destructive for bytes: feedTelnet("\229\254") does
-- not deliver 0xE5 0xFE to JS, it delivers whatever those bytes plus the next
-- one happen to decode to (0xE5 0xFE 0x0D arrives as U+5F8D). Any binding that
-- carries game bytes rather than text therefore sends them "armored" as pure
-- ASCII: a marker byte (\2 = raw, \1 = encoded) then the payload with NUL, '%'
-- and 0x80-0xFF as %XX escapes. LuaRuntime mirrors the scheme in JS.
--
-- Neither direction may pay a function call per byte — both run over whole-file
-- payloads in VFS.lua, where a multi-megabyte read costs millions of calls and
-- wedges the main thread for minutes. gsub resolves a replacement *table* in C,
-- so both maps are precomputed once here. The decode table carries all four
-- case spellings because the pattern matches %x%x case-insensitively.
--
-- Defined here rather than in VFS.lua (which had them first, and privately)
-- because Bridge.lua runs first and the feed bindings need them too: one scheme
-- with one implementation, since the JS half is shared as well.
do
    local ENC, RAW = string.char(1), string.char(2)
    local char2hex, hex2char = {}, {}
    for b = 0, 255 do
        local c  = string.char(b)
        local up = string.format('%02X', b)
        local lo = string.format('%02x', b)
        char2hex[c] = '%' .. up
        hex2char[up] = c
        hex2char[lo] = c
        hex2char[up:sub(1, 1) .. lo:sub(2, 2)] = c
        hex2char[lo:sub(1, 1) .. up:sub(2, 2)] = c
    end

    function __mudlet_armor(s)
        if s:find('[%z%%\128-\255]') then
            return ENC .. s:gsub('[%z%%\128-\255]', char2hex)
        end
        return RAW .. s
    end

    function __mudlet_unarmor(s)
        local payload = s:sub(2)
        if s:sub(1, 1) == RAW then return payload end
        return (payload:gsub('%%(%x%x)', hex2char))
    end
end

-- Optional headers table: absent/nil is fine, anything else must be a table of
-- string→string. Wording is Mudlet's verbatim — Networking_spec asserts the
-- whole message for customHTTP, including the "as a table" article.
-- Flatten a validated headers table to "k\1v\1k\1v" for the JS side.
--
-- The bindings used to receive the Lua table itself and read it with wasmoon's
-- `$detach`, which traps the whole runtime ("memory access out of bounds") on
-- some call shapes — notably postHTTP with the optional upload-file argument
-- present. Handing over a flat string keeps table traversal on the Lua side,
-- where it is just `pairs`, and matches how the rest of this bridge moves
-- structured values across the boundary. Nil headers stay nil.
function __mudlet_headers_to_string(headers)
    if headers == nil then return nil end
    local parts = {}
    for k, v in pairs(headers) do
        parts[#parts + 1] = k
        parts[#parts + 1] = v
    end
    if #parts == 0 then return nil end
    return table.concat(parts, "\1")
end

function __mudlet_check_headers(headers, funcName, index)
    if headers == nil then return end
    if type(headers) ~= 'table' then
        error(funcName .. ": bad argument #" .. index .. " type (headers as a table expected, got "
            .. type(headers) .. "!)", 3)
    end
    -- The name is checked before its value, so a pair that is wrong on both
    -- counts blames the name (TLuaInterpreter's header loop).
    for k, v in pairs(headers) do
        if type(k) ~= 'string' then
            error(funcName .. ": bad argument #" .. index
                .. " type (custom header names must be strings, got " .. type(k) .. ")", 3)
        end
        if type(v) ~= 'string' then
            error(funcName .. ": bad argument #" .. index
                .. " type (custom header \"" .. k .. "\" must have a string value, got " .. type(v) .. ")", 3)
        end
    end
end

-- Returns (nil, errMsg) when the url can't be used, else nil so the caller
-- proceeds. Runs after the type/header checks, matching Mudlet's order. The
-- message names no function: Mudlet's warnArgumentValue returns the bare text,
-- which installPackageFromUrl folds into a report of its own. downloadFile()
-- alone may also copy a local file.
function __mudlet_http_url_error(url, funcName)
    local reason = __mudlet_url_invalid_reason(url, funcName == "downloadFile")
    if reason then
        return "url is invalid, reason: " .. tostring(reason)
    end
    return nil
end

-- Mudlet waitForEvent(eventName [, timeoutMs]) — block until the named event is
-- raised, returning (eventName, ...eventArgs), or (nil, errMsg) on timeout.
--
-- Test-only, as in Mudlet (which gates it on MUDLET_TEST_MODE): __mudlet_pump is
-- registered by the busted bridge alone, so a production build takes the early
-- return below instead. Mudlet blocks in a nested QEventLoop; a browser can't
-- re-enter its event loop, so we drive Mudlet Web's timer queue by hand — see
-- __mudlet_pump in LuaRuntime.ts and TimerEngine.pumpDue.
--
-- Caveat worth knowing: this cannot observe an event raised from *inside* an
-- event dispatch already in progress, because LuaRuntime.emitEvent queues those
-- until the outer dispatch drains. Calling waitForEvent from an event handler
-- will therefore time out. The specs call it from it() bodies.
function waitForEvent(eventName, timeoutMs)
    if type(__mudlet_pump) ~= 'function' then
        return nil, "waitForEvent: only available in test mode"
    end
    eventName = __mudlet_check_string(eventName, "waitForEvent", 1, "event name")
    if eventName == '' then
        return nil, "waitForEvent: event name cannot be empty"
    end
    local timeout = 3000
    if timeoutMs ~= nil then
        if type(timeoutMs) ~= 'number' then
            error("waitForEvent: bad argument #2 type (timeout in milliseconds as number"
                .. " is optional, got " .. type(timeoutMs) .. "!)", 2)
        end
        timeout = timeoutMs
    end
    -- Same clamp as Mudlet: never negative, never long enough to outlive the
    -- per-spec timeout and take the whole suite down with it.
    if timeout < 0 then timeout = 0 elseif timeout > 30000 then timeout = 30000 end

    -- select('#') rather than a plain table: the payload may contain embedded
    -- or trailing nils, whose positions the caller can inspect.
    local slot = { captured = false, n = 0, args = {} }
    local id = registerAnonymousEventHandler(eventName, function(_, ...)
        if not slot.captured then
            slot.captured = true
            slot.n = select('#', ...)
            slot.args = { ... }
        end
    end)

    local deadline = __mudlet_now() + timeout
    while not slot.captured do
        if __mudlet_pump(deadline) then break end
    end
    killAnonymousEventHandler(id)

    if not slot.captured then
        return nil, "waitForEvent: timed out after " .. tostring(timeout)
            .. "ms waiting for event '" .. eventName .. "'"
    end
    return eventName, unpack(slot.args, 1, slot.n)
end

-- Mudlet rearmLazyGlobals() — test-only. Mudlet leaves "matches",
-- "multimatches" and "line" out of the globals table until a script reads them,
-- and this turns that back on for the specs after busted handed out the globals
-- metatable. Mudlet Web always sets them up front, which is Mudlet with the
-- lazyCaptureGlobals setting off, and there this answers false.
function rearmLazyGlobals()
    if type(__mudlet_pump) ~= 'function' then
        return nil, "rearmLazyGlobals: only available in test mode (set the MUDLET_TEST_MODE environment variable)"
    end
    return false
end

-- Mudlet pumpEvents([durationMs]) — waitForEvent's sibling for when there is no
-- named event to wait on: keep delivering queued work for a while. Test-only for
-- the same reason, and driven the same way (__mudlet_pump fires the timers that
-- have come due, since a browser cannot re-enter its own event loop).
function pumpEvents(durationMs)
    if type(__mudlet_pump) ~= 'function' then
        return nil, "pumpEvents: only available in test mode"
    end
    local timeout = 50
    if durationMs ~= nil then
        if type(durationMs) ~= 'number' then
            error("pumpEvents: bad argument #1 type (duration in milliseconds as number"
                .. " is optional, got " .. type(durationMs) .. "!)", 2)
        end
        timeout = durationMs
    end
    if timeout < 0 then timeout = 0 elseif timeout > 30000 then timeout = 30000 end

    local deadline = __mudlet_now() + timeout
    repeat until __mudlet_pump(deadline)
    return true
end

-- Mudlet wait(msec) — TLuaInterpreter::Wait, an internal blocking sleep. It
-- blocks the whole interpreter there (msleep), and does here too: the loop burns
-- real time without giving the browser its thread back, which is the semantics
-- the callers rely on. Nothing in Mudlet Web's own code calls it; it exists because
-- Mudlet packages do.
function wait(...)
    if select('#', ...) ~= 1 then
        error("wait: wrong number of arguments", 0)
    end
    local raw = ...
    local msec = __mudlet_int(raw)
    if msec == nil then
        error("wait: bad argument #1 type (sleep time in msec as number expected, got "
            .. type(raw) .. "!)", 2)
    end
    local deadline = __mudlet_uptime_ms() + math.max(0, msec)
    while __mudlet_uptime_ms() < deadline do end
end

-- Mudlet receiveMSP(text) — feed an MSP payload as if the server had sent it.
-- Refused unless MSP was actually negotiated on this connection (Mudlet checks
-- ctelnet::isMSPEnabled, which is the negotiated latch and not the profile's
-- enableMSP config). Mudlet tests the gate before the argument type, so a call
-- on a non-MSP connection reports that rather than complaining about arguments.
function receiveMSP(text)
    if not __mudlet_is_msp_enabled() then
        return nil, "receiveMSP: MSP is not currently enabled"
    end
    text = __mudlet_check_string(text, "receiveMSP", 1, "message")
    return __mudlet_receiveMSP(text)
end

-- Mudlet reconnect(). Returns nothing, as TLuaInterpreter::reconnect does —
-- the redial's outcome arrives later, as sysConnectionEvent or
-- sysDisconnectionEvent.
function reconnect()
    __mudlet_reconnect()
end

-- Mudlet getCharacterName(): the login name saved in the profile
-- (Host::getLogin()), or nil + "no character name set" when there is none.
-- Not the profile name — getProfileName() is that.
function getCharacterName()
    local name = __mudlet_getCharacterName()
    if name == nil or name == "" then
        return nil, "no character name set"
    end
    return name
end

-- Mudlet connectToServer(host [, port [, save]]). The port is range-checked and
-- reported as (nil, errMsg) rather than raising, since it's a value problem
-- rather than a type one (TLuaInterpreterNetworking.cpp).
function connectToServer(host, port, save)
    host = __mudlet_check_string(host, "connectToServer", 1, "url")
    if port ~= nil then
        local num = __mudlet_int(port)
        if num == nil then
            error("connectToServer: bad argument #2 type (port number {default = 23} as number is optional, got "
                .. type(port) .. "!)", 2)
        end
        port = num
        if port < 1 or port > 65535 then
            return nil, "connectToServer: invalid port number " .. tostring(port)
                .. " given, if supplied it must be in range 1 to 65535,"
                .. " {defaults to 23 if not provided}"
        end
    end
    -- The save flag is vetted before anything is written or dialled
    -- (getVerifiedBool), so a wrong type leaves the url and port files alone.
    if save ~= nil and type(save) ~= 'boolean' then
        error("connectToServer: bad argument #3 type (save host name and port number as boolean is optional, got "
            .. type(save) .. "!)", 2)
    end
    return __mudlet_connectToServer(host, port, save)
end

-- ── Discord Rich Presence ──────────────────────────────────────────────────
-- Discord's rich presence rides a local IPC socket (a named pipe on Windows, a
-- unix socket elsewhere) to the Discord desktop app. A browser tab cannot open
-- one, so the API is permanently unavailable here — which is a state Mudlet
-- already has a contract for: when discord-rpc will not load,
-- TLuaInterpreter::discordApiEnabled denies every gated call with
-- (nil, "Discord API is not available").
--
-- Answering that rather than a bare nil is the whole point. A script calling
-- getDiscordState() and getting nil cannot tell "no state has been set" from
-- "there is no Discord here"; Mudlet's own contract distinguishes them, and
-- every script that feature-tests Discord reads the second return to do it.
do
    local DENIAL = "Discord API is not available"
    -- Exactly Mudlet's gated set (TLuaInterpreterDiscord.cpp): every function
    -- that routes through discordApiEnabled(). setDiscordGameUrl is deliberately
    -- absent — Mudlet does not gate it, and it writes ordinary profile data.
    for _, name in ipairs({
        "usingMudletsDiscordID", "getDiscordDetail", "getDiscordLargeIcon",
        "getDiscordLargeIconText", "getDiscordParty", "getDiscordSmallIcon",
        "getDiscordSmallIconText", "getDiscordState", "getDiscordTimeStamps",
        "resetDiscordData", "setDiscordApplicationID", "setDiscordDetail",
        "setDiscordElapsedStartTime", "setDiscordGame", "setDiscordLargeIcon",
        "setDiscordLargeIconText", "setDiscordParty", "setDiscordRemainingEndTime",
        "setDiscordSmallIcon", "setDiscordSmallIconText", "setDiscordState",
    }) do
        _G[name] = function() return nil, DENIAL end
    end
end

-- setDiscordGameUrl sets the profile's invite-button url. Mudlet Web has no Discord
-- integration so the action itself is a no-op stub, but the argument contract is
-- still observable, and scripts feature-test with it.
do
    local _raw = setDiscordGameUrl
    function setDiscordGameUrl(url)
        url = __mudlet_check_string(url, "setDiscordGameUrl", 1, "url")
        return _raw(url)
    end
end

-- Mudlet openUrl(url) — the url must be a string; anything else is a raise.
do
    local _raw = openUrl
    function openUrl(url)
        url = __mudlet_check_string(url, "openUrl", 1, "url")
        return _raw(url)
    end
end

function downloadFile(saveTo, url)
    saveTo = __mudlet_check_string(saveTo, "downloadFile", 1, "local filename")
    url = __mudlet_check_string(url, "downloadFile", 2, "remote url")
    local err = __mudlet_http_url_error(url, "downloadFile")
    if err then return nil, err end
    url = __mudlet_normalize_url(url)
    return true, url, __downloadFile(saveTo, url)
end

function getHTTP(url, headers)
    url = __mudlet_check_string(url, "getHTTP", 1, "remote url")
    __mudlet_check_headers(headers, "getHTTP", 2)
    local err = __mudlet_http_url_error(url, "getHTTP")
    if err then return nil, err end
    url = __mudlet_normalize_url(url)
    return true, url, __getHTTP(url, __mudlet_headers_to_string(headers))
end

-- Mudlet opens the upload file before issuing the request and reports
-- (nil, "<fn>: couldn't open ...") when it can't — no request, no error event.
local function __mudlet_upload_error(file, who)
    if file == nil then return nil end
    local reason = __mudlet_upload_file_error(file)
    if reason then return who .. ": " .. reason end
    return nil
end

-- The data argument may be nil when a file is being uploaded instead: the file's
-- contents ARE the body then, and demanding a string as well would mean passing
-- one that is thrown away. Mudlet allows it, and a caller uploading a file has
-- nothing sensible to put there.
function __mudlet_check_upload_data(data, who, what, file)
    if data == nil and type(file) == 'string' and file ~= '' then return end
    data = __mudlet_check_string(data, who, 1, what)
end

function postHTTP(data, url, headers, file)
    __mudlet_check_upload_data(data, "postHTTP", "post data", file)
    url = __mudlet_check_string(url, "postHTTP", 2, "remote url")
    __mudlet_check_headers(headers, "postHTTP", 3)
    local err = __mudlet_http_url_error(url, "postHTTP")
    if err then return nil, err end
    url = __mudlet_normalize_url(url)
    local ferr = __mudlet_upload_error(file, "postHTTP")
    if ferr then return nil, ferr end
    return true, url, __postHTTP(data, url, __mudlet_headers_to_string(headers), file)
end

function putHTTP(data, url, headers, file)
    __mudlet_check_upload_data(data, "putHTTP", "put data", file)
    url = __mudlet_check_string(url, "putHTTP", 2, "remote url")
    __mudlet_check_headers(headers, "putHTTP", 3)
    local err = __mudlet_http_url_error(url, "putHTTP")
    if err then return nil, err end
    url = __mudlet_normalize_url(url)
    local ferr = __mudlet_upload_error(file, "putHTTP")
    if ferr then return nil, ferr end
    return true, url, __putHTTP(data, url, __mudlet_headers_to_string(headers), file)
end

function deleteHTTP(url, headers)
    url = __mudlet_check_string(url, "deleteHTTP", 1, "remote url")
    __mudlet_check_headers(headers, "deleteHTTP", 2)
    local err = __mudlet_http_url_error(url, "deleteHTTP")
    if err then return nil, err end
    url = __mudlet_normalize_url(url)
    return true, url, __deleteHTTP(url, __mudlet_headers_to_string(headers))
end

function customHTTP(method, data, url, headers, file)
    method = __mudlet_check_string(method, "customHTTP", 1, "custom method")
    data = __mudlet_check_string(data, "customHTTP", 2, "post data")
    url = __mudlet_check_string(url, "customHTTP", 3, "remote url")
    __mudlet_check_headers(headers, "customHTTP", 4)
    -- publicType here is "string location", not plain "string", so the message
    -- is built inline rather than through __mudlet_check_string.
    if file ~= nil then
        local path = __mudlet_str(file)
        if path == nil then
            error("customHTTP: bad argument #5 type (file to send as string location expected, got "
                .. type(file) .. "!)", 2)
        end
        file = path
    end
    local err = __mudlet_http_url_error(url, "customHTTP")
    if err then return nil, err end
    url = __mudlet_normalize_url(url)
    local ferr = __mudlet_upload_error(file, "customHTTP")
    if ferr then return nil, ferr end
    return true, url, __customHTTP(method, data, url, __mudlet_headers_to_string(headers), file)
end

-- Mudlet getCustomEnvColorTable() → { [envID] = { r, g, b, a } } with the
-- inner table 1-indexed. JS hands the inner over as { r=, g=, b=, a= }; rebuild
-- as a 4-element 1-indexed array. envID keys cross the wasmoon bridge as
-- numeric strings — coerce back to number so script code that does t[i] works.
function getCustomEnvColorTable()
    local raw = __getCustomEnvColorTable()
    local out = {}
    if type(raw) == 'table' then
        for k, c in pairs(raw) do
            local id = tonumber(k)
            if id and type(c) == 'table' then
                out[id] = { c.r, c.g, c.b, c.a }
            end
        end
    end
    return out
end

-- Mudlet getMapEvents() → { [uniqueName] = { ["event name"]=..., ["parent"]=...,
-- ["display name"]=..., ["arguments"]={...} } }. JS hands back an array of
-- entries (0-indexed); rebuild into Mudlet's exact key/shape so scripts can
-- index by literal string keys.
function getMapEvents()
    local raw = __getMapEvents()
    local out = {}
    if type(raw) == 'table' then
        local i = 0
        while raw[i] ~= nil do
            local e = raw[i]
            local args = {}
            local rawArgs = e.args
            if type(rawArgs) == 'table' then
                local j = 0
                while rawArgs[j] ~= nil do
                    args[#args + 1] = rawArgs[j]
                    j = j + 1
                end
                if #args == 0 then
                    for _, v in ipairs(rawArgs) do args[#args + 1] = v end
                end
            end
            out[e.uniqueName] = {
                ["event name"]   = e.eventName,
                ["parent"]       = e.parent or "",
                ["display name"] = e.displayName,
                ["arguments"]    = args,
            }
            i = i + 1
        end
    end
    return out
end

-- Mudlet getMapMenus() → { [menuName] = parentName }, where a top-level menu's
-- value is the string "top-level". JS hands back an array of entries
-- (0-indexed); rebuild into that keyed shape so scripts can index by menu name.
-- With keyByUniqueName the entries are keyed by their registration name and the
-- value becomes { ["display name"] = ..., parent = ... } instead — that's the
-- form whose keys line up with the `parent` getMapEvents reports, since a menu's
-- display name is what the default form keys by.
function getMapMenus(keyByUniqueName)
    local raw = __getMapMenus()
    local out = {}
    if type(raw) == 'table' then
        local i = 0
        while raw[i] ~= nil do
            local m = raw[i]
            local parent = (m.parent and m.parent ~= "") and m.parent or "top-level"
            if keyByUniqueName then
                out[m.name] = { ["display name"] = m.displayName, parent = parent }
            else
                out[m.displayName] = parent
            end
            i = i + 1
        end
    end
    return out
end

-- Mudlet getHiddenMapMenuItems() → the hidden built-in items, sorted. JS hands
-- back a 0-indexed array.
function getHiddenMapMenuItems()
    local raw = __getHiddenMapMenuItems()
    local out = {}
    if type(raw) == 'table' then
        local i = 0
        while raw[i] ~= nil do
            out[i + 1] = raw[i]
            i = i + 1
        end
    end
    return out
end

-- Mudlet setRoomBorderColor(id, r, g, b [, a]) / setRoomBorderThickness(id, t) →
-- true, or (nil, errMsg) for a bad value or a missing room. The __* binding
-- returns true on success or an error string.
function setRoomBorderColor(id, r, g, b, a)
    local res = __setRoomBorderColor(id, r, g, b, a)
    if res == true then return true end
    return nil, res
end

-- getRoomBorderColor(id) → r, g, b, a (or nil when no custom colour is set). JS
-- hands back a 0-indexed array or nil.
function getRoomBorderColor(id)
    local t = __getRoomBorderColor(id)
    if t == nil then return nil end
    return t[0], t[1], t[2], t[3]
end

function setRoomBorderThickness(id, t)
    local res = __setRoomBorderThickness(id, t)
    if res == true then return true end
    return nil, res
end

-- Mudlet getMapInfo() → { [label] = enabledBool }. JS hands back the contributor
-- array ({ label, enabled, ... } entries, 0-indexed); rebuild the keyed table.
function getMapInfo()
    local raw = __getMapInfo()
    local out = {}
    if type(raw) == 'table' then
        local i = 0
        while raw[i] ~= nil do
            out[raw[i].label] = raw[i].enabled
            i = i + 1
        end
    end
    return out
end

-- Mudlet getStopWatches() → { [watchID] = { name, isRunning, isPersistent,
-- elapsedTime = {...} } }. JS hands ids over as stringified keys (wasmoon
-- convention); re-key via tonumber to integer ids and rebuild each record off
-- the proxy so callers never touch the wasmoon table directly.
function getStopWatches()
    local raw = __getStopWatches()
    local out = {}
    if type(raw) == 'table' then
        for k, v in pairs(raw) do
            local id = tonumber(k) or k
            local e = v.elapsedTime or {}
            out[id] = {
                name = v.name,
                isRunning = v.isRunning,
                isPersistent = v.isPersistent,
                elapsedTime = {
                    negative = e.negative,
                    days = e.days,
                    hours = e.hours,
                    minutes = e.minutes,
                    seconds = e.seconds,
                    milliSeconds = e.milliSeconds,
                    decimalSeconds = e.decimalSeconds,
                },
            }
        end
    end
    return out
end

-- Mudlet getStopWatchBrokenDownTime(watchID|name) → a day/hour/minute/second/
-- millisecond table. The __ binding returns the record (or the refusal's
-- message, which the stopwatch guard below turns into nil, message); rebuild
-- it off the wasmoon proxy. No decimalSeconds: Mudlet builds this one with
-- generateElapsedTimeTable's includeDecimalSeconds off (getStopWatches has it).
function getStopWatchBrokenDownTime(arg)
    local e = __getStopWatchBrokenDownTime(arg)
    if type(e) ~= 'table' then return e end
    return {
        negative = e.negative,
        days = e.days,
        hours = e.hours,
        minutes = e.minutes,
        seconds = e.seconds,
        milliSeconds = e.milliSeconds,
    }
end

-- Mudlet getSpecialExits(roomID [, listAllExits]) → { [exitRoomID] =
-- { [command] = "0"|"1" } }. JS hands the outer table over with stringified
-- numeric room-id keys (wasmoon convention); re-key via tonumber so callers can
-- index by integer destination room id. The inner command→lockState table is
-- rebuilt off the proxy so callers never touch the wasmoon table directly.
function getSpecialExits(roomId, listAllExits)
    local raw = __getSpecialExits(roomId, listAllExits)
    local out = {}
    if type(raw) == 'table' then
        for k, v in pairs(raw) do
            local id = tonumber(k) or k
            local inner = {}
            if type(v) == 'table' then
                for cmd, lock in pairs(v) do inner[cmd] = lock end
            end
            out[id] = inner
        end
    end
    return out
end

-- Mudlet getMapLabels(areaID) → { [labelID] = labelText }. JS hands the
-- per-area label record over with stringified numeric keys (wasmoon
-- convention); re-key via tonumber so scripts can index by integer label id
-- and pass that same id straight back into deleteMapLabel.
function getMapLabels(areaId)
    local raw = __getMapLabels(areaId)
    local out = {}
    if type(raw) == 'table' then
        for k, v in pairs(raw) do
            local id = tonumber(k)
            if id then out[id] = v end
        end
    end
    return out
end

-- Build a fresh Lua table from a JS-side label info proxy so the caller never
-- touches the wasmoon proxy directly (some proxy operations are flaky once the
-- bridge has moved on). Mirrors Mudlet's pushMapLabelPropertiesToLua key set.
local function _buildMapLabelInfo(p)
    if type(p) ~= 'table' then return nil end
    local fg = p.FgColor or {}
    local bg = p.BgColor or {}
    return {
        X = p.X, Y = p.Y, Z = p.Z,
        Width = p.Width, Height = p.Height,
        Text = p.Text,
        Pixmap = p.Pixmap,
        OnTop = p.OnTop,
        Scaling = p.Scaling,
        Temporary = p.Temporary,
        FgColor = { r = fg.r, g = fg.g, b = fg.b },
        BgColor = { r = bg.r, g = bg.g, b = bg.b },
    }
end

-- Mudlet getMapLabel(areaID, labelID|labelText). By-ID returns a flat
-- properties table; by-text returns { [labelID] = properties, ... } for every
-- matching label. Missing area or missing labelID → (false, errMsg) — matching
-- Mudlet's warnArgumentValue convention. An area with no labels at all returns
-- an empty table regardless of the lookup form.
function getMapLabel(areaId, key)
    local kt = type(key)
    if kt ~= 'number' and kt ~= 'string' then
        error('getMapLabel: bad argument #2 type (labelID as number or labelText as string expected, got ' .. kt .. '!)', 2)
    end
    -- A numeric id is read with lua_tointeger, so 0.9 is label 0 (as room
    -- ids truncate, #295).
    if kt == 'number' then key = __mudlet_int(key) end
    if kt == 'number' and key < 0 then
        return nil, 'getMapLabel: labelID ' .. tostring(key) .. ' is invalid, it must be zero or greater'
    end
    local r = __getMapLabel(areaId, key)
    if type(r) ~= 'table' then return nil, 'getMapLabel: unexpected result' end
    if r.ok == false then
        if r.err == 'noarea' then
            return nil, 'getMapLabel: areaID ' .. tostring(areaId) .. ' does not exist'
        end
        if r.err == 'noid' then
            return nil, 'getMapLabel: labelID ' .. tostring(key) .. ' does not exist in area with areaID ' .. tostring(areaId)
        end
        return nil, tostring(r.err or 'getMapLabel: failed')
    end
    if r.single then return _buildMapLabelInfo(r.single) end
    if r.multi then
        local out = {}
        if type(r.multi) == 'table' then
            for k, v in pairs(r.multi) do
                local id = tonumber(k)
                if id then out[id] = _buildMapLabelInfo(v) end
            end
        end
        return out
    end
    return {}
end

-- Mudlet getProfiles() — a table keyed by profile name, one entry per configured
-- connection: { host, port, loaded, connected, description }. `loaded` means the
-- profile is open (in some browser tab — each profile lives in its own tab) and
-- `connected` means it's connected to its game. JS builds the record (Web Locks
-- for `loaded`, cross-tab presence for `connected`); rebuild it into a clean Lua
-- table since wasmoon hands JS objects over as proxies.
function getProfiles()
    local raw = __getProfiles and __getProfiles() or nil
    local out = {}
    if type(raw) == 'table' then
        for name, info in pairs(raw) do
            local loaded = info.loaded and true or false
            out[name] = {
                host        = info.host or '',
                port        = tostring(info.port or ''),
                loaded      = loaded,
                description = info.description or '',
            }
            -- Set only for a profile that is open: an unloaded one has no
            -- connection to report on, and a flat false would claim it is open
            -- and idle. Written as a statement because `loaded and false or nil`
            -- collapses a legitimate false to nil.
            if loaded then
                out[name].connected = info.connected and true or false
            end
        end
    end
    return out
end

-- Mudlet loadProfile(name) / closeProfile(name) → true, or nil + message when
-- the profile does not exist (or, for loadProfile, is already open). The name
-- goes through getVerifiedString there, so a missing one raises.
local function __profile_call(who, raw, name)
    local s = __mudlet_str(name)
    if s == nil then
        error(who .. ": bad argument #1 type (profile name as string expected, got "
            .. type(name) .. "!)", 3)
    end
    local err = raw(s)
    if err then return nil, err end
    return true
end
-- loadProfile's optional second argument says whether to open it offline; nil
-- is the same as leaving it out, anything else has to be a boolean.
function loadProfile(name, offline)
    if offline ~= nil and type(offline) ~= 'boolean' then
        error("loadProfile: bad argument #2 type (offline mode as boolean is optional, got "
            .. type(offline) .. "!)", 2)
    end
    return __profile_call("loadProfile", __loadProfile, name)
end
function closeProfile(name) return __profile_call("closeProfile", __closeProfile, name) end

-- Mudlet auditAreas() — repair area/room membership consistency. Mudlet Web returns
-- a summary report: { checkedAreas, checkedRooms, fixedAreas, orphanRooms={...},
-- danglingRefs={...} }. JS hands the id arrays over 0-indexed; rebuild them as
-- 1-indexed Lua arrays.
function auditAreas()
    local r = __auditAreas()
    local function reindex(a)
        local out = {}
        if type(a) == 'table' then
            local i = 0
            while a[i] ~= nil do out[#out + 1] = a[i]; i = i + 1 end
            if #out == 0 then for _, v in ipairs(a) do out[#out + 1] = v end end
        end
        return out
    end
    if type(r) ~= 'table' then return {} end
    return {
        checkedAreas = r.checkedAreas or 0,
        checkedRooms = r.checkedRooms or 0,
        fixedAreas   = r.fixedAreas or 0,
        orphanRooms  = reindex(r.orphanRooms),
        danglingRefs = reindex(r.danglingRefs),
    }
end

-- lua_isboolean, behind Mudlet's checkBoolArg: strictly true/false, with none
-- of the truthiness Lua itself would apply. Nothing else in this bridge needed
-- it until createMapLabel's four boolean tail arguments.
local function checkBoolArg(value, funcName, index, what)
    if type(value) ~= 'boolean' then
        error(funcName .. ": bad argument #" .. index .. " type (" .. what
            .. " as boolean expected, got " .. type(value) .. "!)", 3)
    end
    return value
end

-- Mudlet createMapLabel(areaID, text, posx, posy, posz, fgRed, fgGreen, fgBlue,
-- bgRed, bgGreen, bgBlue [, zoom, fontSize [, showOnTop [, noScaling [, fontName
-- [, foregroundTransparency [, backgroundTransparency [, temporary
-- [, outlineRed, outlineGreen, outlineBlue]]]]]]]]). → new labelID, or -1 if the
-- area is missing or the text is empty.
--
-- The optional tail is gated on the ARGUMENT COUNT, not on nil, which is what
-- TLuaInterpreter::createMapLabel does: its getVerified* checks are all
-- lua_isnumber/lua_isboolean, and those reject nil even where the argument is
-- documented as optional. So an omitted argument takes the default while an
-- explicit nil in the same position is an error — select('#') is what tells the
-- two apart. The zoom/fontSize pair is gated together (`args > 11`), so passing
-- a zoom without a font size is the error Mudlet raises too.
function createMapLabel(areaID, text, posx, posy, posz, fgR, fgG, fgB, bgR, bgG, bgB, ...)
    local n = select('#', ...) + 11
    areaID = __mudlet_check_int(areaID, 'createMapLabel', 1, 'areaID')
    text = __mudlet_check_string(text, 'createMapLabel', 2, 'text')
    posx = __mudlet_check_number(posx, 'createMapLabel', 3, 'posX')
    posy = __mudlet_check_number(posy, 'createMapLabel', 4, 'posY')
    posz = __mudlet_check_number(posz, 'createMapLabel', 5, 'posZ')
    fgR = __mudlet_check_int(fgR, 'createMapLabel', 6, 'fgRed')
    fgG = __mudlet_check_int(fgG, 'createMapLabel', 7, 'fgGreen')
    fgB = __mudlet_check_int(fgB, 'createMapLabel', 8, 'fgBlue')
    bgR = __mudlet_check_int(bgR, 'createMapLabel', 9, 'bgRed')
    bgG = __mudlet_check_int(bgG, 'createMapLabel', 10, 'bgGreen')
    bgB = __mudlet_check_int(bgB, 'createMapLabel', 11, 'bgBlue')

    local zoom, fontSize, showOnTop, noScaling, fontName
    local fgTransparency, bgTransparency, temporary, olR, olG, olB
    if n > 11 then
        zoom = __mudlet_check_number(select(1, ...), 'createMapLabel', 12, 'zoom')
        fontSize = __mudlet_check_int(select(2, ...), 'createMapLabel', 13, 'fontSize')
    end
    if n > 13 then
        showOnTop = checkBoolArg(select(3, ...), 'createMapLabel', 14, 'showOnTop')
    end
    if n > 14 then
        noScaling = checkBoolArg(select(4, ...), 'createMapLabel', 15, 'noScaling')
    end
    if n > 15 then
        fontName = __mudlet_check_string(select(5, ...), 'createMapLabel', 16, 'fontName')
    end
    if n > 16 then
        fgTransparency = __mudlet_check_int(select(6, ...), 'createMapLabel', 17, 'foregroundTransparency')
    end
    if n > 17 then
        bgTransparency = __mudlet_check_int(select(7, ...), 'createMapLabel', 18, 'backgroundTransparency')
    end
    if n > 18 then
        temporary = checkBoolArg(select(8, ...), 'createMapLabel', 19, 'temporary')
    end
    if n > 19 then
        olR = __mudlet_check_int(select(9, ...), 'createMapLabel', 20, 'outlineRed')
        olG = __mudlet_check_int(select(10, ...), 'createMapLabel', 21, 'outlineGreen')
        olB = __mudlet_check_int(select(11, ...), 'createMapLabel', 22, 'outlineBlue')
    end

    return __createMapLabel(areaID, text, posx, posy, posz, fgR, fgG, fgB, bgR, bgG, bgB,
        zoom, fontSize, showOnTop, noScaling, fontName,
        fgTransparency, bgTransparency, temporary, olR, olG, olB)
end

-- Mudlet createMapImageLabel(areaID, imagePathFileName, posx, posy, posz, width,
-- height, zoom, showOnTop [, temporary]). The tenth argument is `temporary`
-- (TLuaInterpreter::createMapImageLabel), not a scaling flag: an image label
-- always scales with the map. → new labelID, -1 if the area is missing, or
-- (nil, errMsg) for an image that cannot be read.
function createMapImageLabel(areaID, imagePath, posx, posy, posz, width, height, zoom, showOnTop, temporary)
    local r = __createMapImageLabel(areaID, tostring(imagePath or ''), posx, posy, posz, width, height, zoom, showOnTop, temporary == true)
    if type(r) == 'string' then return nil, r end
    return r
end

-- Mudlet addAreaName(name) → areaID on success, or (false, errMsg) on
-- duplicate / empty name. JS hands back either a number or a table
-- { ok=false, err=... } (wasmoon flattens it to numeric keys 0/1 across the
-- bridge — we tolerate both shapes).
function addAreaName(name)
    local r = __addAreaName(name)
    if type(r) == 'number' then return r end
    if type(r) == 'table' then
        local err = r.err or r[1] or r[0] or 'addAreaName: failed'
        return nil, err
    end
    return nil, 'addAreaName: failed'
end

-- Mudlet setAreaName(areaID|areaName, newName) → true on success, or
-- (false, errMsg) on duplicate/missing/empty.
function setAreaName(idOrName, newName)
    -- An area is reached by id or by name; a boolean names neither, and Mudlet
    -- raises rather than reporting it as an area that could not be found.
    if type(idOrName) ~= 'string' and __mudlet_num(idOrName) == nil then
        error('setAreaName: bad argument #1 type (areaID as number or area name as string '
            .. 'expected, got ' .. type(idOrName) .. '!)', 2)
    end
    local r = __setAreaName(idOrName, newName)
    if r == true then return true end
    if type(r) == 'table' then
        local err = r.err or r[1] or r[0] or 'setAreaName: failed'
        return nil, err
    end
    return nil, 'setAreaName: failed'
end

-- Mudlet getPackages() → 1-indexed Lua array of installed package names. JS
-- arrays come in 0-indexed via wasmoon; rebuild as ipairs-friendly.
local function rebuildJsArray(t)
    local out = {}
    if type(t) == 'table' then
        local i = 0
        while t[i] ~= nil do
            out[#out + 1] = t[i]
            i = i + 1
        end
        if #out == 0 then for _, v in ipairs(t) do out[#out + 1] = v end end
    end
    return out
end

function getPackages()
    return rebuildJsArray(__getPackages())
end

-- Mudlet installPackage(path)/installModule(path) → (true) on success,
-- (false, errorMessage) on failure. The JS bridge can only push one Lua value,
-- so it hands back a { ok, error } table; reshape into the documented
-- multi-return so callers like Other.lua's verbosePackageInstall (which does
-- `local ok, err = installPackage(...)`) get the error string instead of nil.
local function installOutcome(r)
    if type(r) == 'table' then
        -- A package that installed with scripts or triggers that do not work
        -- is still installed, and says which alongside the true.
        if r.ok then
            if r.error then return true, r.error end
            return true
        end
        -- nil, not false: Mudlet refuses through warnArgumentValue, which pushes
        -- nil + the message. Both are falsy so an `if installPackage(p) then`
        -- caller could not tell, but the documented contract is nil and scripts
        -- do test for it — Package_spec probes `installPackage("") == nil` to
        -- find out whether a profile save is in flight, and read `false` as
        -- "still saving" forever.
        return nil, r.error
    end
    -- Defensive: an unexpected scalar still resolves to the same shape.
    if r then return true end
    return nil
end

__mudlet_install_outcome = installOutcome

function installPackage(path)
    return installOutcome(__installPackage(path))
end

function installModule(path)
    return installOutcome(__installModule(path))
end

-- Mudlet uninstallPackage(name), setPackageInfo(name, key, value) and
-- setModuleInfo(name, key, value) → true, or (nil, reason) through
-- warnArgumentValue. The JS side hands back the reason, or false once done.
local function refusalOutcome(reason)
    if reason then return nil, reason end
    return true
end

function uninstallPackage(name)
    return refusalOutcome(__uninstallPackage(name))
end

function setPackageInfo(name, key, value)
    return refusalOutcome(__setPackageInfo(name, key, value))
end

function setModuleInfo(name, key, value)
    return refusalOutcome(__setModuleInfo(name, key, value))
end

-- Mudlet getModules() — same shape as getPackages(), but lists modules only.
function getModules()
    return rebuildJsArray(__getModules())
end

-- Mudlet getLines([window,] from, to) → 1-indexed table of line strings.
-- JS hands back a 0-indexed array via wasmoon; rebuild as ipairs-friendly.
-- A window that doesn't exist is (nil, errMsg), in Mudlet's wording.
function getLines(a, b, c)
    local lines = __getLines(a, b, c)
    if lines == nil then
        return nil, "mini console, user window or buffer '" .. tostring(a) .. "' not found"
    end
    return rebuildJsArray(lines)
end

-- Mudlet syncModule(name). The JS side runs the actual write asynchronously;
-- this wrapper kicks it off and returns immediately. sysSyncOnModule fires
-- on completion.
function syncModule(name)
    __mudlet_syncModule(name)
end

-- Mudlet getModuleInfo(name [, key]) — returns the manifest as a table when
-- called with one argument, or a single string when called with a key.
-- Mudlet exposes a fixed set of keys (author, title, description, version,
-- created, package); we forward whatever the manifest carries.
-- A module nobody installed is an empty table, not nil, and a field it does not
-- carry is the empty string — the same shape getPackageInfo answers with, and
-- what a caller indexing the result straight away needs so that a typo'd name
-- reads as "nothing set" rather than crashing on a nil index.
function getModuleInfo(name, key)
    local info = __getModuleInfo(name) or {}
    if key == nil then return info end
    local v = info[key]
    if v == nil then return "" end
    return v
end

-- Mudlet getPackageInfo(name [, key]) — returns the merged info table (manifest
-- fields overlaid with anything set via setPackageInfo) when called with one
-- argument, or a single string when called with a key (empty string when the
-- key is absent, matching Mudlet).
function getPackageInfo(name, key)
    local info = __getPackageInfo(name) or {}
    if key == nil then return info end
    return info[key] or ""
end

-- Mudlet getTime([asString, format]) → table or string.
--   getTime()                    → { year, month, day, hour, min, sec, msec }
--   getTime(true)                → string formatted with "yyyy.MM.dd hh:mm:ss.zzz"
--   getTime(true, fmt)           → string formatted the way QDateTime::toString
--     reads fmt: yyyy/yy, MMMM/MMM/MM/M, dddd/ddd/dd/d, HH/H (24h), hh/h (12h
--     when the format has an AM/PM token, otherwise 24h), mm/m, ss/s, zzz
--     (ms, 3 digits) and zz/z (Qt 6: the same 3 digits as a fraction of a
--     second, trailing zeros dropped — 820 ms is "82", 1 ms "001", 0 ms "0"),
--     AP/A (uppercase), ap/a (lowercase), aP/Ap (the locale's case), and
--     t (zone abbreviation) / tt (+hhmm) / ttt (+hh:mm) / tttt (the zone's
--     long display name, "Coordinated Universal Time").
--     Text inside single quotes is literal, and '' is a quote character, inside
--     quotes or out. Anything else passes through literally.
do
    local DAYS_SHORT   = {"Sun","Mon","Tue","Wed","Thu","Fri","Sat"}
    local DAYS_LONG    = {"Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"}
    local MONTHS_SHORT = {"Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"}
    local MONTHS_LONG  = {"January","February","March","April","May","June","July","August","September","October","November","December"}
    -- Tokens scanned longest-first so "yyyy" beats "yy", "MMMM" beats "MM", etc.
    local TOKENS = {
        "yyyy","yy",
        "MMMM","MMM","MM","M",
        "dddd","ddd","dd","d",
        "HH","H","hh","h",
        "mm","m",
        "ss","s",
        "zzz","zz","z",
        "AP","ap","aP","Ap","A","a",
        "tttt","ttt","tt","t",
    }
    local AMPM = { AP = true, ap = true, aP = true, Ap = true, A = true, a = true }

    -- Split fmt into { literal = text } and { token = name } pieces, the way
    -- Qt's qt_readEscapedFormatString reads it: a quote opens a literal that
    -- runs to the next lone quote (an unterminated one runs to the end), and a
    -- doubled quote is one quote character wherever it appears.
    local function tokenize(fmt)
        local parts, i, n = {}, 1, #fmt
        local function literal(text) parts[#parts+1] = { literal = text } end
        while i <= n do
            local c = fmt:sub(i, i)
            if c == "'" then
                if fmt:sub(i + 1, i + 1) == "'" then
                    literal("'")
                    i = i + 2
                else
                    local buf = {}
                    i = i + 1
                    while i <= n do
                        local q = fmt:sub(i, i)
                        if q == "'" then
                            if fmt:sub(i + 1, i + 1) == "'" then
                                buf[#buf+1] = "'"
                                i = i + 2
                            else
                                i = i + 1
                                break
                            end
                        else
                            buf[#buf+1] = q
                            i = i + 1
                        end
                    end
                    literal(table.concat(buf))
                end
            else
                local matched = false
                for _, tok in ipairs(TOKENS) do
                    local len = #tok
                    if fmt:sub(i, i + len - 1) == tok then
                        parts[#parts+1] = { token = tok }
                        i = i + len
                        matched = true
                        break
                    end
                end
                if not matched then
                    literal(c)
                    i = i + 1
                end
            end
        end
        return parts
    end

    local function formatTime(t, fmt)
        local parts = tokenize(fmt)
        -- h/hh switch to 12-hour when the format has an AM/PM token (Qt's
        -- timeFormatContainsAP). One inside a quoted literal does not count:
        -- "'at' hh" is a 24-hour clock.
        local hasAP = false
        for _, p in ipairs(parts) do
            if p.token and AMPM[p.token] then hasAP = true; break end
        end
        local wdayIdx = (t.wday or 0) + 1
        local isPM = t.hour >= 12
        local h12 = t.hour % 12; if h12 == 0 then h12 = 12 end
        -- Qt 6 treats z/zz as the decimal part of the seconds: zero-padded to
        -- three digits, then up to two trailing zeros chopped.
        local fraction = string.format("%03d", t.msec)
        for _ = 1, 2 do
            if fraction:sub(-1) == "0" then fraction = fraction:sub(1, -2) end
        end
        local R = {
            yyyy = string.format("%04d", t.year),
            yy   = string.format("%02d", t.year % 100),
            MMMM = MONTHS_LONG[t.month] or "",
            MMM  = MONTHS_SHORT[t.month] or "",
            MM   = string.format("%02d", t.month),
            M    = tostring(t.month),
            dddd = DAYS_LONG[wdayIdx] or "",
            ddd  = DAYS_SHORT[wdayIdx] or "",
            dd   = string.format("%02d", t.day),
            d    = tostring(t.day),
            HH   = string.format("%02d", t.hour),
            H    = tostring(t.hour),
            hh   = string.format("%02d", hasAP and h12 or t.hour),
            h    = tostring(hasAP and h12 or t.hour),
            mm   = string.format("%02d", t.min),
            m    = tostring(t.min),
            ss   = string.format("%02d", t.sec),
            s    = tostring(t.sec),
            zzz  = string.format("%03d", t.msec),
            zz   = fraction,
            z    = fraction,
            AP   = isPM and "PM" or "AM",
            A    = isPM and "PM" or "AM",
            ap   = isPM and "pm" or "am",
            a    = isPM and "pm" or "am",
            aP   = isPM and "PM" or "AM",
            Ap   = isPM and "PM" or "AM",
            t    = t.tzAbbr or "",
            tt   = t.tzOffset or "",
            ttt  = t.tzOffsetColon or "",
            tttt = t.tzLong or "",
        }
        local out = {}
        for _, p in ipairs(parts) do
            out[#out+1] = p.literal or R[p.token]
        end
        return table.concat(out)
    end

    function getTime(asString, format)
        -- Both arguments are optional, but a wrong type is not the same as an
        -- absent one: passing a string where the boolean goes used to be read
        -- as "truthy, so give me a string", quietly ignoring the mistake.
        if asString ~= nil and type(asString) ~= 'boolean' then
            error("getTime: bad argument #1 type (return as string as boolean is optional, got "
                .. type(asString) .. "!)", 2)
        end
        if format ~= nil then
            local pattern = __mudlet_str(format)
            if pattern == nil then
                error("getTime: bad argument #2 type (format as string is optional, got "
                    .. type(format) .. "!)", 2)
            end
            format = pattern
        end
        local t = __getTime()
        if not asString then
            return {
                year = t.year, month = t.month, day = t.day,
                hour = t.hour, min   = t.min,   sec = t.sec,
                msec = t.msec,
            }
        end
        -- Mudlet's documented default is the full stamp, not just the clock.
        return formatTime(t, format or "yyyy.MM.dd hh:mm:ss.zzz")
    end
end

-- ── os.date, as glibc's strftime formats it ────────────────────────────────
-- The wasm Lua's os.date is emscripten's strftime, which parts from the glibc
-- one desktop Mudlet on Linux gets in ways a log or chat timestamp shows:
--   %c (and so the no-argument default) zero-pads the day, "Jan 06" where
--     glibc space-pads it, "Jan  6";
--   %Z prints the zone's full name ("Central European Standard Time") where
--     glibc prints its abbreviation ("CET");
--   %z gives a zone's minutes as a fraction of the hour times 100, "+0580"
--     for India's "+0530";
--   %s, the epoch seconds, and the GNU %P / %k / %l are not implemented and
--     come out as themselves.
-- Those are rewritten here before the format reaches it; everything else
-- already matches. Lua 5.1 hands strftime one conversion at a time ("%E", then
-- "c" as plain text), so an %E or %O modifier is never seen with its
-- conversion: glibc prints the pair as written, and so does this.
-- os.clock() is CPU time on desktop (Lua 5.1's clock()) but wall time since
-- start in emscripten; __mudlet_cpu_clock (bindings/session.ts) approximates
-- the CPU clock by counting only the busy tasks that read it.
function os.clock()
    return __mudlet_cpu_clock()
end

do
    local date = os.date

    function os.date(format, time)
        if format == nil then format = "%c" end
        local fmt = __mudlet_str(format)
        if fmt == nil or fmt:find("^!?%*t") or not fmt:find("%", 1, true) then
            local r = date(format, time)
            return r
        end
        local utc = fmt:sub(1, 1) == "!"
        local when = time == nil and os.time() or tonumber(time)
        local fields
        local function field(key)
            if not when then return nil end
            fields = fields or date(utc and "!*t" or "*t", when)
            return fields[key]
        end
        local out, i, n = {}, 1, #fmt
        while i <= n do
            local c = fmt:sub(i, i)
            if c ~= "%" or i == n then
                out[#out+1] = c
                i = i + 1
            else
                local spec = fmt:sub(i + 1, i + 1)
                local rep
                if spec == "E" or spec == "O" then
                    rep = "%%" .. spec
                elseif spec == "c" then
                    rep = "%a %b %e %H:%M:%S %Y"
                elseif spec == "s" and when then
                    -- glibc runs mktime over the broken-down time, so with "!"
                    -- the UTC fields are read back as local time.
                    rep = string.format("%d", utc and os.time(date("!*t", when)) or when)
                elseif spec == "z" and when then
                    rep = utc and "+0000" or __mudlet_tz_offset(when)
                elseif spec == "Z" and not utc and when then
                    rep = __mudlet_tz_abbrev(when):gsub("%%", "%%%%")
                elseif spec == "P" and when then
                    rep = field("hour") >= 12 and "pm" or "am"
                elseif spec == "k" and when then
                    rep = string.format("%2d", field("hour"))
                elseif spec == "l" and when then
                    local h = field("hour") % 12
                    rep = string.format("%2d", h == 0 and 12 or h)
                else
                    rep = "%" .. spec
                end
                out[#out+1] = rep
                i = i + 2
            end
        end
        local r = date(table.concat(out), time)
        return r
    end
end

-- ── os.time, for the years 0 to 99 ─────────────────────────────────────────
-- emscripten's mktime builds a JavaScript Date, which reads a year from 0 to
-- 99 as 1900 plus it, so os.time{year=50, ...} came out in 1950. The Gregorian
-- calendar repeats every 400 years (146097 days, a whole number of weeks), and
-- a year that early is before any zone's rules, so such a date is made 400
-- years later and moved back. Lua 5.1's os.time never writes the normalised
-- fields back to its table, so a copy is passed.
do
    local time = os.time
    local SHIFT = 146097 * 86400

    function os.time(t)
        if type(t) == "table" then
            local year = tonumber(rawget(t, "year"))
            if year and year >= 0 and year < 100 then
                local copy = {}
                for k, v in pairs(t) do copy[k] = v end
                copy.year = year + 400
                local r = time(copy)
                return r and r - SHIFT
            end
        end
        local r = time(t)
        return r
    end
end

-- ── os.setlocale, as glibc answers it ──────────────────────────────────────
-- emscripten's setlocale takes any name at all, and for LC_ALL reports
-- musl's per-category list ("C.UTF-8;C;C;C;C;C"). glibc refuses a locale that
-- isn't installed, returning nil, and names a uniform LC_ALL by its one name.
-- A page has no locales to load: the C locale and its UTF-8 variant, the only
-- ones every Linux has, are what it accepts, and the environment's ("") is
-- C.UTF-8. Nothing is switched by it — the C library here only ever behaves
-- as the C locale — but a script reading the name back sees what it set.
do
    local CATEGORIES = { "LC_CTYPE", "LC_NUMERIC", "LC_TIME", "LC_COLLATE", "LC_MONETARY", "LC_MESSAGES",
        "LC_PAPER", "LC_NAME", "LC_ADDRESS", "LC_TELEPHONE", "LC_MEASUREMENT", "LC_IDENTIFICATION" }
    local OPTIONS = { all = true, collate = "LC_COLLATE", ctype = "LC_CTYPE", monetary = "LC_MONETARY",
        numeric = "LC_NUMERIC", time = "LC_TIME" }
    local KNOWN = { C = true, POSIX = true, ["C.UTF-8"] = true, ["C.utf8"] = true }
    local current = {}
    for _, c in ipairs(CATEGORIES) do current[c] = "C" end

    local function all()
        local first = current[CATEGORIES[1]]
        local parts, same = {}, true
        for _, c in ipairs(CATEGORIES) do
            if current[c] ~= first then same = false end
            parts[#parts + 1] = c .. "=" .. current[c]
        end
        return same and first or table.concat(parts, ";")
    end

    function os.setlocale(locale, category)
        if locale ~= nil and type(locale) ~= "string" and type(locale) ~= "number" then
            error("bad argument #1 to 'setlocale' (string expected, got " .. type(locale) .. ")", 2)
        end
        if category ~= nil and type(category) ~= "string" and type(category) ~= "number" then
            error("bad argument #2 to 'setlocale' (string expected, got " .. type(category) .. ")", 2)
        end
        local option = category == nil and "all" or tostring(category)
        local which = OPTIONS[option]
        if not which then
            error("bad argument #2 to 'setlocale' (invalid option '" .. option .. "')", 2)
        end
        if locale == nil then
            return which == true and all() or current[which]
        end
        local name = tostring(locale)
        if name == "" then name = "C.UTF-8" end
        if not KNOWN[name] then return nil end
        if which == true then
            for _, c in ipairs(CATEGORIES) do current[c] = name end
            return name
        end
        current[which] = name
        return name
    end
end

-- Mudlet-compatible getMudletVersion. Behaviour:
--   no arg / nil      → table { major, minor, revision, build }
--   "string"          → "major.minor.revision[-build]"
--   "major" / "minor" / "revision" / "build" → field value
--   "table"           → major, minor, revision as 3 separate return values
--                       (mudlet-lua's mudletOlderThan relies on this)
-- The style is matched the way Mudlet matches it: lowered, trimmed, and by
-- `contains` rather than equality, so "  MAJOR  " is the major version. The two
-- refusals differ by one word — "takes" for a style it does not know, "only
-- takes" for being handed more than one argument — and both RAISE, so a caller
-- has to pcall to see either. Both are Mudlet's strings verbatim: the list of
-- styles is the only documentation of them a script author gets.
--
-- The level is the Mudlet release whose Lua API this runtime follows: the
-- bundled Lua and the spec corpus are synced from Mudlet's 5.1 line, and every
-- C function 5.1.0 registers beyond 5.0.0's (addCommand and its setters, the
-- Svg transforms, label accessibility, map environment kits and area graphs,
-- media listeners, scrollUp/Down...) is bound here, so a package gating on
-- `mudletOlderThan(5, 1)` gets features that exist. Raise it only after the
-- same check against the next release's registrations. No build suffix —
-- desktop's PTB tag names a desktop build.
do
    local MAJOR, MINOR, REVISION, BUILD = 5, 1, 0, ""
    local STYLES = "\"major\", \"minor\", \"revision\", \"build\", \"string\" or \"table\"."
    function getMudletVersion(...)
        local count = select('#', ...)
        if count > 1 then
            error("getMudletVersion: only takes one (optional) argument: " .. STYLES, 2)
        end
        local mode = ...
        if count == 0 or mode == nil then
            return { major = MAJOR, minor = MINOR, revision = REVISION, build = BUILD }
        end
        local what = tostring(mode):lower():match("^%s*(.-)%s*$")
        if what:find("major", 1, true)    then return MAJOR end
        if what:find("minor", 1, true)    then return MINOR end
        if what:find("revision", 1, true) then return REVISION end
        if what:find("build", 1, true)    then return BUILD end
        if what:find("string", 1, true) then
            if BUILD ~= "" then
                return string.format("%d.%d.%d-%s", MAJOR, MINOR, REVISION, BUILD)
            end
            return string.format("%d.%d.%d", MAJOR, MINOR, REVISION)
        end
        if what:find("table", 1, true) then return MAJOR, MINOR, REVISION, BUILD end
        error("getMudletVersion: takes one (optional) argument: " .. STYLES, 2)
    end
end

-- Mudlet saveProfile([location [, saveName]]) → true, fullPath. Writes the
-- profile out as a Mudlet-format XML save and forces pending VFS writes (and any
-- debounced SQL snapshots) through to storage; the zustand slices auto-save on
-- every mutation regardless. `location` defaults to the profile's own current/,
-- `saveName` to a YYYY-MM-DD#HH-mm-ss stamp, and a saveName without a .xml
-- suffix gains one — TLuaInterpreter::saveProfile appends it before Host ever
-- sees the path. Synchronous failure returns (nil, errMsg); an async flush
-- failure raises `sysSaveProfileError` instead, having no return left to use.
-- Both arguments may be left out, so a wrong one is refused in desktop's words
-- for an optional argument ("... as string is optional, got <type>!").
local function saveProfileArgument(value, index, what)
    local str = __mudlet_str(value)
    if str == nil then
        error("saveProfile: bad argument #" .. index .. " type (" .. what
            .. " as string is optional, got " .. __mudlet_typename(value) .. "!)", 3)
    end
    return str
end

function saveProfile(location, saveName)
    if location ~= nil then
        location = saveProfileArgument(location, 1, 'folder')
    end
    if saveName ~= nil then
        saveName = saveProfileArgument(saveName, 2, 'file name')
    end
    local r = __mudlet_saveProfile(location, saveName)
    if type(r) == 'table' then
        local ok = r[0]; if ok == nil then ok = r[1] end
        local val = r[1]; if r[0] == nil then val = r[2] end
        if ok == false then return nil, val end
        return true, val
    end
    -- Fallback for older runtime shape.
    return true, r or ''
end

-- Mudlet loadReplay(fileName) → true on success, (nil, errMsg) on failure.
-- Plays back a Mudlet binary replay (.dat) from the profile filesystem: the
-- recorded telnet stream is fed through the normal parsing pipeline on its
-- original timeline, so triggers/GMCP/rendering behave as they did live.
function loadReplay(fileName)
    local r = __mudlet_loadReplay(fileName)
    if type(r) == 'table' then
        local ok = r[0]; if ok == nil then ok = r[1] end
        local val = r[1]; if r[0] == nil then val = r[2] end
        if ok == false then return nil, val end
        return true
    end
    if r then return true end
    return nil, 'unable to start replay'
end
-- Mudlet registers loadReplay under this legacy name too.
loadRawFile = loadReplay

-- Mudlet setProfileIcon(path) → (true, path) on success, (nil, errorMessage)
-- on failure. The JS bridge reads the VFS image and inlines it, returning a
-- { ok, path } / { ok=false, error } table (it can only push one Lua value);
-- reshape into the documented multi-return.
function setProfileIcon(path)
    local r = __setProfileIcon(path)
    if type(r) == 'table' then
        if r.ok then return true, r.path end
        return nil, r.error
    end
    if r then return true end
    return nil, "setProfileIcon: could not set the icon"
end

-- The text an error object is reported as. Desktop reports a script's error
-- from C, whatever was thrown, and goes on: a table, nil, false or a function
-- is described rather than refused, and an object whose __tostring itself
-- raises is described too instead of taking the reporter down with it. So
-- nothing here may raise. LuaRuntime reaches it through the registry to turn
-- a failed entry thread's error object into a string before wasmoon reads it
-- (wasmoon calls __tostring unprotected, and a raise there is a Lua panic that
-- ends the WASM module).
function __mudlet_describe_error(err)
    local t = type(err)
    if t == 'string' then return err end
    if t == 'number' then return tostring(err) end
    local ok, text = pcall(tostring, err)
    if ok and type(text) == 'string' then return text end
    return "(error object is a " .. t .. " value)"
end
debug.getregistry()['mudlet.describeError'] = __mudlet_describe_error

-- How LuaRuntime hands a dispatch's scripts `matches` and `multimatches`: an
-- ordinary assignment to the globals table, so a metatable a package put on it
-- (a proxy, a persistence layer, a sandbox) hears about it through __newindex,
-- as it does from desktop's lua_setglobal. A Lua function rather than a write
-- from JS so that LuaRuntime can run it under lua_pcall: a raising __newindex
-- reached from a JS-side lua_setglobal would unwind through wasmoon's C closure
-- and take the lua_State with it.
debug.getregistry()['mudlet.assignGlobal'] = function(globals, name, value)
    globals[name] = value
end

-- Callback registry: stores Lua functions handed to tempTimer/Alias/Trigger/Key
-- so JS only ever sees a numeric ID. JS invokes __mudlet_dispatch_cb(id) via
-- doStringSync, sidestepping wasmoon's broken Lua-function-from-JS proxy.
__mudlet_cb = {}
__mudlet_cb_next = 0
-- LuaRuntime.dispatchCb reaches the table through the registry and makes the
-- callback itself the base of the thread it runs on, so nothing of Mudlet Web's
-- sits under it on the stack — desktop calls it straight from C, and its
-- tracebacks end at the callback.
debug.getregistry()['mudlet.cb'] = __mudlet_cb
function __mudlet_register_cb(fn)
    __mudlet_cb_next = __mudlet_cb_next + 1
    __mudlet_cb[__mudlet_cb_next] = fn
    return __mudlet_cb_next
end
function __mudlet_unregister_cb(id) __mudlet_cb[id] = nil end
-- __mudlet_cb_returned_true records whether the body asked to be kept alive. An
-- expiring temp trigger whose script returns true has its expiry count put back
-- up (TTrigger::execute increments mExpiryCount, TTrigger::match then decrements
-- it, so the two cancel and the trigger lives for another line). The chunk runs
-- through doStringSync, which hands back nothing, so the answer is left here for
-- the caller to read rather than returned.
function __mudlet_dispatch_cb(id)
    local fn = __mudlet_cb[id]
    __mudlet_cb_returned_true = false
    if fn then
        local result = fn()
        __mudlet_cb_returned_true = result == true
        return result
    end
end
-- Variant for callbacks that receive a single argument (label mouse events
-- carry a {button, x, y, ...} table). JS sets __mudlet_cb_arg before invoking.
function __mudlet_dispatch_cb_arg(id)
    local fn = __mudlet_cb[id]
    if fn then return fn(__mudlet_cb_arg) end
end

-- Script entry points run on the main state on desktop, not on a coroutine.
--
-- Mudlet runs every timer, trigger, alias, key, event handler and script body
-- with lua_pcall on the one lua_State, and Other.lua dispatches events with a
-- plain pcall. So there, coroutine.running() is nil in a callback, and a stray
-- coroutine.yield() errors ("attempt to yield across metamethod/C-call
-- boundary") instead of suspending anything. Here every JS→Lua entry runs on a
-- thread of its own (LuaRuntime.execOnThread/runChunkOnThread — so that
-- invokeFileDialog can suspend it), and __mudlet_pcall_co below runs handlers on
-- a private coroutine. Those are the client's threads, not the script's: a
-- script must not be able to see them or yield out of them. Left visible,
-- helpers of the `if coroutine.running() then f() else coroutine.wrap(f)() end`
-- kind take the wrong branch, and a handler that captured the private coroutine
-- and yielded silently lost the rest of the coroutine that raised the event.
--
-- So coroutine.running() reports what desktop would, and coroutine.yield()
-- refuses to leave one of those threads. The only yield that may is
-- invokeFileDialog's, which uses the raw one.
local __mudlet_raw_yield = coroutine.yield
do
    local rawCreate, rawResume, rawRunning, rawStatus =
        coroutine.create, coroutine.resume, coroutine.running, coroutine.status
    -- Threads LuaRuntime made to run an entry point on. Marked from JS through
    -- the registry, which a script's setfenv(0, t) cannot move.
    local entryThreads = setmetatable({}, {__mode = 'k'})
    debug.getregistry()['mudlet.entryThreads'] = entryThreads
    -- __mudlet_pcall_co's private coroutines → the coroutine the code it runs
    -- would be on under desktop's pcall (false: the main state).
    local standIns = setmetatable({}, {__mode = 'k'})

    function coroutine.running()
        local t = rawRunning()
        if t == nil or entryThreads[t] then return nil end
        local standIn = standIns[t]
        if standIn == nil then return t end
        return standIn or nil
    end

    function coroutine.yield(...)
        local t = rawRunning()
        if t ~= nil and (entryThreads[t] or standIns[t] ~= nil) then
            error("attempt to yield across metamethod/C-call boundary", 0)
        end
        return __mudlet_raw_yield(...)
    end

    -- Debug hooks belong to the main state on desktop, which every script
    -- entry runs on, so a hook a callback sets is still set in the next one
    -- (the "start profiling, play, stop profiling" pattern). Lua 5.1 keeps a
    -- hook per thread, and here each entry runs on a thread of its own, so a
    -- hook set on one was gone when it returned (mudlet-web#330).
    --
    -- So a hook set on what a script sees as the main state — no thread
    -- argument, outside any coroutine of its own — is recorded, set on every
    -- client thread that is still around, and set by LuaRuntime on each entry
    -- thread it makes from then on (and by __mudlet_pcall_co on its private
    -- ones). debug.gethook reads the record back. A script's own coroutines
    -- keep their own hooks, as they do on desktop.
    local rawSethook, rawGethook = debug.sethook, debug.gethook
    local registry = debug.getregistry()
    registry['mudlet.rawSethook'] = rawSethook
    local function onMainState(t)
        return t == nil or entryThreads[t] ~= nil or standIns[t] ~= nil
    end
    local function applyHook(t, hook)
        if hook then rawSethook(t, hook[1], hook[2], hook[3]) else rawSethook(t) end
    end
    -- A hook runs under a filter that leaves out the events of the frames a
    -- script cannot see (__mudlet_hookVisible): inside Mudlet Web's own Lua,
    -- which on desktop is C that fires no hook, and whose plumbing would hand
    -- the hook a stack with nothing at the level it asks for. Count events all
    -- go through, so a hook set as a watchdog still stops a loop wherever it
    -- runs. debug.gethook hands back the function the script gave.
    local filtered = setmetatable({}, { __mode = 'k' })
    local unfiltered = setmetatable({}, { __mode = 'k' })
    local makeFilter = loadstring([[
        local visible = ...
        return function(f)
            return function(event, line)
                if event == 'count' or visible() then f(event, line) end
            end
        end
    ]], __mudlet_HIDDEN)(__mudlet_hookVisible)
    local function filterHook(f)
        if type(f) ~= 'function' or unfiltered[f] then return f end
        local wrapper = filtered[f]
        if wrapper == nil then
            wrapper = makeFilter(f)
            filtered[f] = wrapper
            unfiltered[wrapper] = f
        end
        return wrapper
    end
    local function unfilterHook(f, ...)
        if f ~= nil and unfiltered[f] then return unfiltered[f], ... end
        return f, ...
    end
    function debug.sethook(...)
        if type((...)) == 'thread' or not onMainState(rawRunning()) then
            rawSethook(...)
            local co = type((...)) == 'thread' and (...) or nil
            local f, mask, count
            if co then f, mask, count = rawGethook(co) else f, mask, count = rawGethook() end
            if type(f) == 'function' and not unfiltered[f] then
                if co then rawSethook(co, filterHook(f), mask, count) else rawSethook(filterHook(f), mask, count) end
            end
            return
        end
        -- The stock function checks the arguments and hooks the running thread.
        rawSethook(...)
        local f, mask, count = rawGethook()
        if type(f) == 'function' and not unfiltered[f] then
            f = filterHook(f)
            rawSethook(f, mask, count)
        end
        local hook = nil
        if f ~= nil then hook = { f, mask, count } end
        registry['mudlet.hook'] = hook
        for t in pairs(entryThreads) do
            if rawStatus(t) ~= 'dead' then applyHook(t, hook) end
        end
        for t in pairs(standIns) do
            if rawStatus(t) ~= 'dead' then applyHook(t, hook) end
        end
    end
    function debug.gethook(...)
        if type((...)) == 'thread' or not onMainState(rawRunning()) then
            return unfilterHook(rawGethook(...))
        end
        local hook = registry['mudlet.hook']
        if hook then return unfilterHook(hook[1], hook[2], hook[3]) end
        return unfilterHook(rawGethook())
    end
    local function inheritHook(co)
        local hook = registry['mudlet.hook']
        if hook then applyHook(co, hook) end
    end

    -- Yield-transparent pcall. Runs `fn` on a private coroutine so a runtime
    -- error is caught like pcall, but invokeFileDialog's yield inside `fn` is
    -- forwarded outward to the JS resume boundary instead of erroring — in Lua
    -- 5.1 pcall is a C frame and yielding across it raises "attempt to yield
    -- across metamethod/C-call boundary". Values fed back by the next outer
    -- resume are passed straight into the inner coroutine, so `fn` observes a
    -- plain yield/resume round trip. Any other yield errors, as it would inside
    -- desktop's pcall (see coroutine.yield above). Used by __exec (Exec.lua) and
    -- the event-dispatch loops below wherever plain pcall would sit between the
    -- JS entry point and user code.
    --
    -- A thread's globals table is its own in Lua 5.1, and Mudlet runs every
    -- script on the one thread: a `setfenv(0, t)` the script made is the
    -- interpreter's globals table once it returns. So the table the private
    -- coroutine finished with is handed to the thread that called this
    -- (LuaRuntime carries it on from there — see resumeAsRunning).
    function __mudlet_pcall_co(fn, ...)
        -- coroutine.create rejects C functions (JS-bound API globals). Those can't
        -- yield across the C boundary anyway, so plain pcall is equivalent.
        if type(fn) ~= 'function' or __mudlet_rawGetinfo(fn, 'S').what == 'C' then return pcall(fn, ...) end
        local finalGlobals
        local function finish(...)
            finalGlobals = getfenv(0)
            return ...
        end
        local co = rawCreate(function(...) return finish(fn(...)) end)
        standIns[co] = coroutine.running() or false
        inheritHook(co)
        local function step(ok, ...)
            if not ok then return false, ... end
            if rawStatus(co) == 'suspended' then
                return step(rawResume(co, __mudlet_raw_yield(...)))
            end
            if finalGlobals ~= nil and finalGlobals ~= getfenv(0) then setfenv(0, finalGlobals) end
            return true, ...
        end
        return step(rawResume(co, ...))
    end
end

-- Mudlet invokeFileDialog(fileOrFolder, dialogTitle[, dialogLocation]).
-- fileOrFolder = true → pick a file, false → pick a folder (Mudlet's arg
-- shape: QFileDialog::getOpenFileName vs getExistingDirectory). The picker
-- browses the profile VFS — Mudlet's default dialog location is the profile
-- home dir, which is exactly getMudletHomeDir() here, and a native OS path
-- would be useless to the VFS-backed io.*/lfs anyway. Returns the picked
-- absolute VFS path, or '' when cancelled (Mudlet returns '' too).
--
-- Mudlet blocks inside QFileDialog; a browser can't block, but every JS→Lua
-- entry runs on its own coroutine (execInner/runChunk in LuaRuntime.ts), so
-- we yield a sentinel plus the request args to the JS resume boundary. JS
-- parks this thread, shows the picker, and resumes it with the chosen path —
-- from the calling script's perspective the function simply returns it.
-- matches/multimatches are globals shared with any trigger that
-- fires while the picker is open, so snapshot and restore them around the
-- suspension.
do
    local SENTINEL = '\1__mudlet_file_dialog'
    function invokeFileDialog(fileOrFolder, dialogTitle, dialogLocation)
        -- Checked before the yield: suspending first would open a picker for a
        -- call that was never going to be valid, and the error would surface at
        -- the resume boundary rather than at the caller.
        if type(fileOrFolder) ~= 'boolean' then
            error("invokeFileDialog: bad argument #1 type (file or folder as boolean expected, got "
                .. type(fileOrFolder) .. "!)", 2)
        end
        local title = __mudlet_str(dialogTitle)
        if title == nil then
            error("invokeFileDialog: bad argument #2 type (dialog title as string expected, got "
                .. type(dialogTitle) .. "!)", 2)
        end
        dialogTitle = title
        local m, mm = matches, multimatches
        local path = __mudlet_raw_yield(SENTINEL,
            fileOrFolder and true or false,
            dialogTitle == nil and '' or tostring(dialogTitle),
            dialogLocation == nil and '' or tostring(dialogLocation))
        matches, multimatches = m, mm
        return type(path) == 'string' and path or ''
    end
end

-- Mirrors Mudlet's TLuaInterpreter::parseJSON gmcp-table walk: descend
-- gmcp.<part1>.<part2>... creating intermediate tables on demand and
-- replace only the leaf, so siblings under the same parent survive.
-- Mudlet setMergeTables(...): collects GMCP keys (dotted, e.g. "Char.Status")
-- whose incoming payloads should be merged into the existing gmcp sub-table on
-- update instead of wholesale-replaced. Mirrors Host::mGMCP_merge_table_keys —
-- pure Lua, no host call. The accumulated list is visible as mudlet.mergeTables.
-- Seeded with "Char.Status" like Host.cpp's mGMCP_merge_table_keys, so IRE-style
-- partial Char.Status updates keep name/level/class from the first full one.
mudlet = mudlet or {}
mudlet.mergeTables = mudlet.mergeTables or { "Char.Status" }
function setMergeTables(...)
    -- Re-assert at call time: bundled Lua (LuaGlobal/Other) may reinitialise the
    -- `mudlet` table after this file loads, so don't rely on the load-time init.
    mudlet = mudlet or {}
    mudlet.mergeTables = mudlet.mergeTables or { "Char.Status" }
    for _, name in ipairs({...}) do
        name = tostring(name)
        local dup = false
        for _, existing in ipairs(mudlet.mergeTables) do
            if existing == name then dup = true; break end
        end
        if not dup then mudlet.mergeTables[#mudlet.mergeTables + 1] = name end
    end
end

function __mudlet_set_gmcp(key, value)
    if type(gmcp) ~= 'table' then gmcp = {} end
    if key == '' then return end
    -- Split keeping empty segments, as parseJSON's QString::split('.') does:
    -- "A..B" lands in gmcp.A[""].B and "A." in gmcp.A[""], not both in gmcp.A.
    local parts, start = {}, 1
    while true do
        local dot = string.find(key, '.', start, true)
        if not dot then
            parts[#parts + 1] = string.sub(key, start)
            break
        end
        parts[#parts + 1] = string.sub(key, start, dot - 1)
        start = dot + 1
    end
    local node = gmcp
    for i = 1, #parts - 1 do
        local k = parts[i]
        if type(node[k]) ~= 'table' then node[k] = {} end
        node = node[k]
    end
    local leaf = parts[#parts]
    -- Honour setMergeTables: merge the incoming keys into the existing sub-table
    -- rather than replacing it, when this exact dotted key was registered.
    local merge = false
    if type(mudlet) == 'table' and type(mudlet.mergeTables) == 'table' then
        for _, name in ipairs(mudlet.mergeTables) do
            if name == key then merge = true; break end
        end
    end
    if merge and type(node[leaf]) == 'table' and type(value) == 'table' then
        for k, v in pairs(value) do node[leaf][k] = v end
    else
        node[leaf] = value
    end
end

-- A GMCP message's JSON body, decoded as desktop's parseJSON decodes it
-- (Yajl.lua's __mudlet_json_decode) and stored when that succeeds; LuaRuntime
-- reads __mudlet_gmcp_ok to know whether to raise the message's events.
function __mudlet_set_gmcp_text(key, text)
    local ok, value = __mudlet_json_decode(text)
    if ok then
        __mudlet_set_gmcp(key, value)
        __mudlet_gmcp_ok = true
    end
end

-- MSDP equivalent of __mudlet_set_gmcp. MSDP variable names are flat (any
-- nesting lives inside the value), so we replace the single top-level key.
function __mudlet_set_msdp(key, value)
    if type(msdp) ~= 'table' then msdp = {} end
    msdp[key] = value
end

-- MSSP equivalent: flat scalar status fields keyed by variable name, mirroring
-- Mudlet's `mssp` global (mssp.PLAYERS, mssp.UPTIME, ...).
-- Mudlet's `channel102` table (LuaGlobal.lua declares it upstream; this
-- client does not vendor the file that holds it). Aardwolf's out-of-band
-- channel reports one numbered variable at a time, so a message is a single
-- integer key and an integer value.
channel102 = channel102 or {}

function __mudlet_set_channel102(variable, value)
    if type(channel102) ~= 'table' then channel102 = {} end
    channel102[variable] = value
end

-- Mudlet's `atcp` table (Other.lua declares it): setAtcpTable rawsets one
-- string per inbound ATCP message, keyed by its dotless name.
function __mudlet_set_atcp(name, value)
    if type(atcp) ~= 'table' then atcp = {} end
    rawset(atcp, name, value)
end

function __mudlet_set_mssp(key, value)
    if type(mssp) ~= 'table' then mssp = {} end
    mssp[key] = value
end

-- Mudlet's `mxp` global: each use of a server-defined custom element replaces
-- mxp.<element> wholesale (signalMXPEvent builds a fresh table), with the tag's
-- attributes as lowercased keys plus `text` and an `actions` list. JS flattens
-- the attribute map to "key\2value\1key\2value" because the keys are arbitrary
-- server text and wasmoon's table proxy can't be walked reliably.
function __mudlet_set_mxp(element, flatAttrs, text, flatActions)
    if type(mxp) ~= 'table' then mxp = {} end
    local t = { text = tostring(text or ""), actions = {} }
    for entry in tostring(flatAttrs or ""):gmatch("[^\1]+") do
        local k, v = entry:match("^([^\2]*)\2(.*)$")
        if k and k ~= "" then t[k] = v end
    end
    -- each action ends in \1, and may be empty
    for action in tostring(flatActions or ""):gmatch("([^\1]*)\1") do
        t.actions[#t.actions + 1] = action
    end
    mxp[element] = t
end

-- Mirrors Mudlet's C++ TLuaInterpreter::registerAnonymousEventHandler: stores
-- (event name → list of Lua function names) keyed registrations made by scripts
-- loaded before Other.lua's Lua-side override takes effect (notably
-- GeyserReposition). __mudlet_dispatch reads from here and from
-- dispatchEventToFunctions, just like Mudlet's C++ raiseEvent dispatches both
-- C-side anonymous handlers and the wildcard ("*") Lua dispatcher.
__mudlet_native_handlers = __mudlet_native_handlers or {}
function registerAnonymousEventHandler(event, func)
    event, func = __mudlet_str(event), __mudlet_str(func)
    if event == nil or func == nil then return 0 end
    local list = __mudlet_native_handlers[event] or {}
    for _, existing in ipairs(list) do if existing == func then return 0 end end
    -- Copy-on-write: a dispatch holds the list it started with, so the list is
    -- replaced rather than appended to — that is the snapshot, for free.
    local copy = {}
    for i = 1, #list do copy[i] = list[i] end
    copy[#copy + 1] = func
    __mudlet_native_handlers[event] = copy
    return 0
end

-- Scripts' event-handler lists: Host::mEventHandlerMap. Each event maps to the
-- scripts listing it, in the order they were registered (TScript::
-- setEventHandlerList appends) — tree order for a loaded profile. A list is
-- never changed in place, only replaced, so a dispatch that grabbed it keeps
-- the copy Host::raiseEvent takes without allocating one per event.
--
-- A script stays registered while it is disabled, as on desktop: whether it
-- runs is decided at dispatch time (TScript::callEventHandler checks
-- isActive() && ancestorsActive()), from the record's `active` flag, which
-- ScriptingEngine keeps current. The function is looked up by the script's
-- name on every call, as TLuaInterpreter::callEventHandler does.
__mudlet_script_events = __mudlet_script_events or {}
__mudlet_script_records = __mudlet_script_records or {}

local function __mudlet_script_events_without(event, rec)
    local list = __mudlet_script_events[event]
    if not list then return end
    local copy = {}
    for i = 1, #list do
        if list[i] ~= rec then copy[#copy + 1] = list[i] end
    end
    __mudlet_script_events[event] = (#copy > 0) and copy or nil
end

local function __mudlet_script_events_with(event, rec)
    local list = __mudlet_script_events[event] or {}
    local copy = {}
    for i = 1, #list do copy[i] = list[i] end
    copy[#copy + 1] = rec
    __mudlet_script_events[event] = copy
end

-- Bring scripts' registrations up to date. `flat` is one entry per script,
-- joined by \1: sid \2 name \2 active ("1"/"0") \2 events joined by \3. An
-- entry with no events unregisters the script (also how a deleted script is
-- dropped). A changed event list re-registers the script at the end of each
-- list, as setEventHandlerList does; a name or active change alone keeps its
-- place.
function __mudlet_sync_script_handlers(flat)
    for entry in tostring(flat or ""):gmatch("[^\1]+") do
        local sid, name, active, events = entry:match("^([^\2]*)\2([^\2]*)\2([^\2]*)\2(.*)$")
        if sid then
            local rec = __mudlet_script_records[sid]
            if rec and rec.key ~= events then
                for _, e in ipairs(rec.events) do __mudlet_script_events_without(e, rec) end
                __mudlet_script_records[sid] = nil
                rec = nil
            end
            if events ~= "" then
                if not rec then
                    rec = { key = events, events = {} }
                    local seen = {}
                    for e in events:gmatch("[^\3]+") do
                        -- Host::registerEventHandler lists a script once per event.
                        if not seen[e] then
                            seen[e] = true
                            rec.events[#rec.events + 1] = e
                            __mudlet_script_events_with(e, rec)
                        end
                    end
                    __mudlet_script_records[sid] = rec
                end
                rec.name = name
                rec.active = active == "1"
            end
        end
    end
end

-- Report a handler's error the way Host::raiseEvent does, from C: whatever was
-- thrown is described and the dispatch carries on. Through the unguarded
-- binding — the Lua-visible showHandlerError raises on a non-string message, as
-- desktop's does, and that raise left raiseEvent mid-dispatch: the handlers
-- after it never ran and the caller was unwound (mudlet-web#330).
local __mudlet_rawShowHandlerError = showHandlerError
local function __mudlet_report_handler_error(event, err)
    if type(__mudlet_rawShowHandlerError) ~= 'function' then return end
    pcall(__mudlet_rawShowHandlerError, tostring(event), __mudlet_describe_error(err))
end

local function __mudlet_run_script_handlers(list, event, args, argc)
    for i = 1, #list do
        local rec = list[i]
        if rec.active then
            local f = __mudlet_resolve_handler(rec.name)
            if f then
                local ok, err = __mudlet_pcall_co(f, event, unpack(args, 1, argc))
                if not ok then __mudlet_report_handler_error(event, err) end
            end
        end
    end
end

-- Mudlet's Host::raiseEvent: runs every handler for `event` right now, with
-- `args[1..argc]` as the arguments after the event name. Synchronous at any
-- depth — a raiseEvent from inside a handler has finished, and its handlers'
-- side effects are visible, by the time raiseEvent returns, as in Mudlet.
--
-- Only registered handlers are called. A global function that merely shares
-- the event's name is not one: Mudlet never looks it up, and doing so turned a
-- user's `function connect()` into a handler for Mudlet Web's `connect` event.
--
-- Order is Host::raiseEvent's: every script's event-handler-list handler for
-- the event, then those listing "*", and only then the anonymous handlers
-- (registerAnonymousEventHandler) — never interleaved by registration order.
--
-- Each handler list is snapshotted before the first call (here, and in the
-- dispatchEventToFunctions override installed after Other.lua), so a handler
-- registered while this event is in flight — even by a nested event — waits
-- for the next raise instead of receiving the one that registered it. The
-- anonymous half of that differs from desktop, which walks Other.lua's live
-- table; see PLATFORM_DIVERGENCES in e2e/knownDivergences.ts.
local __mudlet_dispatch_getfenv = getfenv
function __mudlet_dispatch(event, args, argc)
    local scriptList = __mudlet_script_events[event]
    if scriptList then __mudlet_run_script_handlers(scriptList, event, args, argc) end
    scriptList = __mudlet_script_events["*"]
    if scriptList then __mudlet_run_script_handlers(scriptList, event, args, argc) end
    -- Native handlers registered before Other.lua overrode registerAnonymousEventHandler.
    -- Mudlet's C++ raiseEvent passes `event` as the first argument followed by event args.
    -- The list is copy-on-write (see registerAnonymousEventHandler), so holding
    -- it is the snapshot.
    local nativeList = __mudlet_native_handlers[event]
    if nativeList then
        for _, funcName in ipairs(nativeList) do
            local f = _G[funcName]
            if type(f) == 'function' then
                -- __mudlet_pcall_co, not pcall: handlers may suspend via
                -- invokeFileDialog, which needs a pure-Lua path down to the JS
                -- resume boundary.
                local ok, err = __mudlet_pcall_co(f, event, unpack(args, 1, argc))
                if not ok then __mudlet_report_handler_error(event, err) end
            end
        end
    end
    -- Desktop calls Other.lua's dispatcher from C, protected, so an error that
    -- escapes it — showHandlerError refusing a handler's non-string error —
    -- ends that walk of the anonymous handlers and is reported, and raiseEvent
    -- still returns to its caller.
    -- Looked up by name in the running thread's globals for every event, as
    -- desktop's lua_getglobal does — so a dispatcher swapped in with
    -- setfenv(0, ...) is the one called, not the one this chunk's own
    -- environment holds.
    local dispatcher = __mudlet_dispatch_getfenv(0).dispatchEventToFunctions
    if type(dispatcher) == 'function' then
        local ok, err = __mudlet_pcall_co(dispatcher, event, unpack(args, 1, argc))
        if not ok then __mudlet_report_handler_error(event, err) end
    end
end

-- JS event bridge. emitEvent() sets __mudlet_evt_name + __mudlet_evt_args
-- (a JS array, so its keys are 0-indexed) and runs this dispatcher.
function __mudlet_dispatch_event()
    local event = __mudlet_evt_name
    local raw = __mudlet_evt_args
    -- JS arrays push as Lua tables keyed 0..n-1; rebuild as a 1-indexed sequence.
    -- Driven by the count JS reports rather than by walking until a nil, so a
    -- payload containing nil or false keeps every argument in its own position
    -- (an event carrying nil, false, "y" must reach handlers as three values,
    -- not stop dead at the leading nil).
    local args, argc = {}, tonumber(__mudlet_evt_argc) or 0
    if type(raw) == 'table' then
        if argc > 0 then
            for i = 1, argc do args[i] = raw[i - 1] end
        else
            -- Fall back to ipairs in case wasmoon ever pushes 1-indexed.
            for _, v in ipairs(raw) do args[#args + 1] = v end
            argc = #args
        end
    end
    -- Arguments raised as bytes (LuaBytes) arrive armored; their positions
    -- come as a comma list.
    local bytesAt = __mudlet_evt_bytes
    if bytesAt then
        for i in tostring(bytesAt):gmatch('%d+') do
            i = tonumber(i)
            args[i] = __mudlet_unarmor(args[i])
        end
    end
    __mudlet_dispatch(event, args, argc)
end

-- Mudlet raiseEvent(event, ...). Dispatched here in Lua rather than through JS:
-- the arguments never leave the Lua state, so tables (and functions, and nils
-- in any position) reach the handlers as the very values the caller passed.
-- Crossing into JS turned a table into a wasmoon proxy that the trip back
-- clobbered — raiseEvent("e", {a = 1}, "s") arrived as ("e", "s", "s").
-- Returns true, as Mudlet does — even with no usable event name: desktop's
-- TLuaInterpreter::raiseEvent hands whatever it got to Host::raiseEvent and
-- answers true regardless (raiseEvent({}) and raiseEvent() included, #277).
local __mudlet_event_arg_types = { string = true, number = true, boolean = true, table = true, ['function'] = true, ['nil'] = true }
function raiseEvent(...)
    -- An event carries only what a handler can be handed: a thread or a
    -- userdata raises, the name included. Every argument is vetted before any
    -- is taken, as TLuaInterpreter::raiseEvent does, so the first bad one is
    -- named and a refusal holds on to nothing.
    for i = 1, select('#', ...) do
        local t = type((select(i, ...)))
        if not __mudlet_event_arg_types[t] then
            error("raiseEvent: bad argument #" .. i
                .. " type (string, number, boolean, table, function, or nil expected, got a " .. t .. "!)", 2)
        end
    end
    return __mudlet_raise_event(...)
end

function __mudlet_raise_event(event, ...)
    if type(event) ~= 'string' or event == '' then return true end
    local argc = select('#', ...)
    -- Drop getMainWindowSize's cache on a script-raised resize too, as
    -- LuaRuntime.dispatchEventNow does for the one Mudlet Web raises itself.
    if event == 'sysWindowResizeEvent' then __mws_w, __mws_h = nil, nil end
    -- The handlers run as event handlers, not as the alias that may have
    -- raised the event, as desktop's callEventHandler scopes them: only an
    -- alias script has expandAlias() hand its own `command` back. The
    -- yield-transparent pcall, so a handler can still park on invokeFileDialog.
    local wasAliasScript = __mudlet_set_alias_script(false)
    local ok, err = __mudlet_pcall_co(__mudlet_dispatch, event, { ... }, argc)
    __mudlet_set_alias_script(wasAliasScript)
    if not ok then error(err, 0) end
    return true
end

-- Resolve a script's event-handler function from its name.
--
-- TLuaInterpreter::callEventHandler runs `return <name>` and calls whatever
-- comes back, so the name is a Lua expression: `mmp.centerRoominfo` resolves
-- through the `mmp` table, `H[1]` indexes, and a callable table (one with a
-- __call metamethod) is called like a function. A name that is not a valid
-- expression (`Sp ace`) or that raises as it is evaluated resolves to nothing
-- and the handler is skipped, as is one that evaluates to nil.
--
-- Each name's chunk is compiled once and run in the globals table of the
-- moment, which is what desktop's luaL_dostring on the running state sees.
local __mudlet_handler_chunks = {}
local __mudlet_handler_bad = {}
local __mudlet_setfenv, __mudlet_getfenv, __mudlet_loadstring = setfenv, getfenv, loadstring
function __mudlet_resolve_handler(name)
    if __mudlet_handler_bad[name] then return nil end
    local chunk = __mudlet_handler_chunks[name]
    if not chunk then
        chunk = __mudlet_loadstring("return " .. name, name)
        if not chunk then
            __mudlet_handler_bad[name] = true
            return nil
        end
        __mudlet_handler_chunks[name] = chunk
    end
    __mudlet_setfenv(chunk, __mudlet_getfenv(0))
    local ok, target = pcall(chunk)
    if not ok then return nil end
    return target
end

-- Mudlet REGEX_LUA_CODE pattern evaluator: run the body as a Lua chunk on
-- every line. Side effects (raiseEvent, etc.) always execute; the trigger
-- "matches" only when the body's return value is truthy.
function __mudlet_eval_pattern(code)
    __mudlet_pat_result = false
    local fn = loadstring(code)
    if not fn then return end
    local ok, res = pcall(fn)
    if not ok then return end
    __mudlet_pat_result = (res and true) or false
end

-- Mudlet accepts either a function or a Lua code string for temp* callbacks;
-- compile strings to functions so handlers run in a fresh chunk.
--
-- A string that does not compile is NOT a refusal. Mudlet builds the object
-- first and calls TTrigger::setScript() on it afterwards (startTempColorTrigger
-- in TLuaInterpreter.cpp), so a bad body still registers, still takes an ID and
-- still comes back to the caller — it just never fires, and isActive() reports
-- it off, so its caller is told through __mudlet_uncompiled. Raising here
-- instead made every temp* constructor reject a body it should have accepted,
-- which is what LuaApiContracts_spec's "builds nothing when it refuses" reads as
-- a consumed ID. So the compile error is deferred into the handler itself.
-- The stand-ins __mudlet_to_fn hands back for a code string that did not compile
__mudlet_uncompiled = setmetatable({}, {__mode = "k"})

function __mudlet_to_fn(v, who, argN)
    if type(v) == 'function' then return v end
    if type(v) == 'string' then
        local fn, err = loadstring(v)
        if not fn then
            local message = who .. ": failed to compile code string: " .. tostring(err)
            local stub = function() error(message, 0) end
            -- Noted for a caller that makes an item, which has to know its
            -- script never compiled
            __mudlet_uncompiled[stub] = true
            return stub
        end
        return fn
    end
    -- Mudlet's bad-argument format is "<fn>: bad argument #N type (... got X!)";
    -- the "type" token matters — IDManager's extractUpstreamError and scripts that
    -- match on it expect it.
    error(who .. ": bad argument #" .. argN .. " type (function or string expected, got " .. type(v) .. "!)")
end

-- Mudlet's timerDelayFits (TLuaInterpreterMudletObjects.cpp): a timer delay has
-- to survive the trip through the 24 hour clock. A negative delay would silently
-- give a timer firing almost a day later, and a whole-day one no interval at all
-- — firing every event loop turn, were it repeating. It is the *rounded*
-- milliseconds that are bounded, not the delay: 86399.9995s is under the day yet
-- rounds up onto it. Written so a NaN delay is rejected too (every comparison
-- against NaN is false, so `msec >= 0` fails).
local function timerDelayFits(time)
    local msec = math.floor(time * 1000.0 + 0.5)
    return msec >= 0 and msec < 86400000
end

do
    local _raw = __mudlet_tempTimer
    function tempTimer(seconds, fn, repeating)
        -- Validate the delay (arg #1) before the callback (arg #2) so the
        -- reported argument number matches Mudlet — IDManager.registerNamedTimer
        -- relies on this ordering to surface the right "#N" in its own error.
        local delaySeconds = __mudlet_num(seconds)
        if delaySeconds == nil then
            error("tempTimer: bad argument #1 type (time in seconds {maybe decimal} as number expected, got "
                .. type(seconds) .. "!)")
        end
        seconds = delaySeconds
        if not timerDelayFits(seconds) then
            error("tempTimer: bad argument #1 value (time in seconds must be at least 0 and less"
                .. " than 86400, got " .. string.format("%f", seconds) .. ")")
        end
        if repeating ~= nil and type(repeating) ~= 'boolean' then
            error("tempTimer: bad argument #3 type (repeating as boolean expected, got "
                .. type(repeating) .. "!)")
        end
        -- A code string that doesn't compile is a *reported* failure here, not a
        -- raised one: Mudlet hands back (-1, message) so a script can react to a
        -- bad body it built at runtime. Every other bad argument still raises.
        -- The message is startTempTimer's, which names no function and quotes
        -- the code as it is (IDManager passes it on untouched for that reason),
        -- with TLuaInterpreter::compile's reason in compileErrorAsPlainText form.
        local body = fn
        if type(fn) == 'string' then
            local err = __mudlet_timer_compile_error(fn, "tempTimer")
            if err then
                return -1, 'unable to compile "' .. fn .. '", reason: Lua syntax error:' .. err
            end
            body = loadstring(fn)
        end
        return _raw(seconds, __mudlet_register_cb(__mudlet_to_fn(body, "tempTimer", 2)),
            repeating or false)
    end
end

-- killTimer / enableTimer / disableTimer are plain JS globals that coerce
-- whatever they are handed. Mudlet reads each argument with getVerifiedString
-- and raises when it is missing or the wrong type, so a typo'd call fails loudly
-- instead of silently reporting "no such timer".
do
    local _rawKill = killTimer
    local _rawEnable = enableTimer
    local _rawDisable = disableTimer
    function killTimer(idOrName)
        if type(idOrName) ~= 'number' and type(idOrName) ~= 'string' then
            error("killTimer: bad argument #1 type (timerID as number or timer name as"
                .. " string expected, got " .. type(idOrName) .. "!)", 2)
        end
        return _rawKill(idOrName)
    end
    local function named(raw, who)
        return function(rawName)
            local name = __mudlet_str(rawName)
            if name == nil then
                error(who .. ": bad argument #1 type (timer name as string expected, got "
                    .. type(rawName) .. "!)", 2)
            end
            return raw(name)
        end
    end
    enableTimer = named(_rawEnable, "enableTimer")
    disableTimer = named(_rawDisable, "disableTimer")
end

do
    local _raw = __mudlet_tempAlias
    function tempAlias(pattern, fn)
        -- The pattern goes through checkStringArg: a table raises rather than
        -- becoming an alias on its tostring() that nothing could ever match.
        pattern = __mudlet_check_string(pattern, "tempAlias", 1, "regex-type pattern", true)
        -- An uncompilable script still makes an alias, one that never fires
        local compiled = __mudlet_to_fn(fn, "tempAlias", 2)
        -- A pattern that will not compile is refused with desktop's
        -- perlRegexCompileError message (warnArgumentValue: the text alone)
        local bad = __mudlet_regex_compile_error(pattern, false)
        if bad then return nil, bad end
        return _raw(pattern, __mudlet_register_cb(compiled), __mudlet_uncompiled[compiled] == true)
    end
end

do
    -- Mudlet:
    --   tempTrigger(substring, fn[, expirationCount])             — literal substring match
    --   tempRegexTrigger(regex, fn[, expirationCount])            — PCRE match
    --   tempExactMatchTrigger(exact, fn[, expirationCount])       — full-line equality
    --   tempBeginOfLineTrigger(prefix, fn[, expirationCount])     — literal prefix (startsWith, not regex ^)
    -- expirationCount: positive N fires N times then auto-kills; -1/0/omitted = unlimited.
    -- The pattern is checked before the callback is registered: a bad one used
    -- to reach the engine as `tostring(table)` and install a trigger nobody
    -- could ever match, instead of telling the caller (IDManager pcalls these
    -- and reports the failure rather than raising).
    -- A body that does not compile still makes the trigger (see
    -- __mudlet_to_fn), but TTrigger::setScript leaves it unable to fire or to
    -- report active, as tempAlias does — so the engine is told.
    -- The third answer is whether the body is the empty script, which desktop
    -- never calls: such a fire leaves `matches` as the last script left it.
    -- `pattern`, when given, is a perl one: after the body's type is checked
    -- and before anything is registered, one that will not compile is refused
    -- (the second answer is then desktop's message).
    local function body(fn, who, argN, pattern)
        local compiled = __mudlet_to_fn(fn, who, argN)
        if pattern then
            local bad = __mudlet_regex_compile_error(pattern, true)
            if bad then return nil, bad end
        end
        return __mudlet_register_cb(compiled), __mudlet_uncompiled[compiled] == true, fn == ''
    end
    local _sub = __mudlet_tempTrigger
    function tempTrigger(pattern, fn, expirationCount)
        pattern = __mudlet_check_string(pattern, "tempTrigger", 1, "pattern")
        local cb, uncompiled, noScript = body(fn, "tempTrigger", 2)
        return _sub(pattern, cb, expirationCount, uncompiled, noScript)
    end
    local _re = __mudlet_tempRegexTrigger
    function tempRegexTrigger(pattern, fn, expirationCount)
        pattern = __mudlet_check_string(pattern, "tempRegexTrigger", 1, "pattern")
        local cb, uncompiled, noScript = body(fn, "tempRegexTrigger", 2, pattern)
        if cb == nil then return nil, uncompiled end
        return _re(pattern, cb, expirationCount, nil, uncompiled, noScript)
    end
    local _ex = __mudlet_tempExactMatchTrigger
    function tempExactMatchTrigger(pattern, fn, expirationCount)
        pattern = __mudlet_check_string(pattern, "tempExactMatchTrigger", 1, "pattern")
        local cb, uncompiled, noScript = body(fn, "tempExactMatchTrigger", 2)
        return _ex(pattern, cb, expirationCount, uncompiled, noScript)
    end
    local _bol = __mudlet_tempBeginOfLineTrigger
    function tempBeginOfLineTrigger(pattern, fn, expirationCount)
        pattern = __mudlet_check_string(pattern, "tempBeginOfLineTrigger", 1, "pattern")
        local cb, uncompiled, noScript = body(fn, "tempBeginOfLineTrigger", 2)
        return _bol(pattern, cb, expirationCount, uncompiled, noScript)
    end
    -- tempPromptTrigger(fn[, expirationCount]) — fires whenever the server sends
    -- a prompt (no pattern). The callback is arg #1, so __mudlet_to_fn looks there.
    local _prompt = __mudlet_tempPromptTrigger
    function tempPromptTrigger(fn, expirationCount)
        local cb, uncompiled = body(fn, "tempPromptTrigger", 1)
        return _prompt(cb, expirationCount, uncompiled)
    end
    -- tempLineTrigger(from, howMany, code|fn) — position-based, no pattern. Fires
    -- on `howMany` lines starting `from` lines ahead (from=1 = next line), then
    -- self-expires. The code/function to run is arg #3.
    local _line = __mudlet_tempLineTrigger
    function tempLineTrigger(from, howMany, fn)
        local cb, uncompiled = body(fn, "tempLineTrigger", 3)
        return _line(from, howMany, cb, uncompiled)
    end
end

do
    local _raw = __mudlet_tempKey
    -- Mudlet tempKey([modifier,] keyCode, fn). The 2-arg form omits the
    -- modifier (no Ctrl/Shift/Alt/Meta required); we substitute 0 to keep
    -- the JS binding signature uniform.
    -- Source of the caller (script name + line), so a browser-reserved-key
    -- warning can point at what registered the binding. debug.getinfo(2) is the
    -- function that called tempKey; short_src is the chunk name Mudlet Web loads the
    -- script under (see LuaRuntime.exec → loadString('@'..name)).
    local function _callerSource()
        local info = __mudlet_rawGetinfo(3, "Sl")
        if not info then return nil end
        local src = info.short_src or "?"
        if info.currentline and info.currentline > 0 then
            return src .. ":" .. info.currentline
        end
        return src
    end
    -- A body that does not compile makes a key that neither fires nor reports
    -- active (TKey::setScript), like the temp triggers above.
    local function register(fn, argN)
        local compiled = __mudlet_to_fn(fn, "tempKey", argN)
        return __mudlet_register_cb(compiled), __mudlet_uncompiled[compiled] == true
    end
    function tempKey(a, b, c)
        local src = _callerSource()
        -- A numeric code has to be one Qt has, from 0 up to Key_unknown
        local key = c == nil and a or b
        local keyCode = type(key) == "number" and __mudlet_int(key) or nil
        if keyCode and not __mudlet_valid_key_code(keyCode) then
            return nil, keyCode .. " is not a key code"
        end
        -- A code string that does not compile is reported as tempTimer's is,
        -- (-1, why), and no key is left behind: one that can never run would
        -- only shadow the key for whatever else is bound to it.
        local code = c == nil and b or c
        if type(code) == 'string' then
            local compiled, err = loadstring("function Key() " .. code .. "\nend", "Key: tempKey")
            if not compiled then
                return -1, 'unable to compile "' .. code .. '", reason: Lua syntax error:' .. tostring(err)
            end
        end
        if c == nil then
            local cb, uncompiled = register(b, 2)
            return _raw(0, a, cb, src, uncompiled)
        end
        local cb, uncompiled = register(c, 3)
        return _raw(a, b, cb, src, uncompiled)
    end
end

-- Mudlet's perm* bindings raise a Lua error when creation fails — almost always
-- a parent group that doesn't exist — instead of returning the -1 the JS layer
-- reports (TLuaInterpreterMudletObjects.cpp). mudlet-lua's permGroup depends on
-- that: it pcalls each perm* and turns a raise into a `false` return, so without
-- the raise permGroup would claim success for a group it never created. Level 3
-- puts the error on the user's call site, past this helper and the wrapper.
function __mudlet_perm_result(id, funcName, what, parent)
    if id == -1 then
        -- Mudlet spells the reason out — "permTimer: cannot create timer
        -- (parent 'X' not found)" — and permGroup surfaces that text to the
        -- caller, so the missing parent has to be named here too.
        local why = (parent ~= nil and parent ~= "")
            and ("parent '" .. tostring(parent) .. "' not found")
            or "parent not found"
        error(funcName .. ": cannot create " .. what .. " (" .. why .. ")", 3)
    end
    return id
end

-- The pattern list a perm*Trigger was handed, read the way Mudlet reads it:
-- every value lua_next reaches, keyed or not and past any hole, kept only when
-- it is really a string (`lua_type == LUA_TSTRING`, no number coercion). So
-- {k = "x"} is one pattern and {"x", 5} is one pattern, not two. pairs() walks
-- the table with the same next(), so the order is the one desktop sees
-- (mudlet-web#291).
function __mudlet_perm_patterns(t)
    local out = {}
    if type(t) == 'table' then
        for _, v in pairs(t) do
            if type(v) == 'string' then out[#out + 1] = v end
        end
    end
    return out
end

-- Mudlet permScript(name, parent, luaCode). mudlet-lua's permGroup invokes this
-- with a 4th positional arg ("" type filler); Lua naturally drops it.
do
    local _raw = __mudlet_permScript
    function permScript(name, parent, code)
        -- A script's body runs as it is compiled into the tree, so both a body
        -- that won't parse AND one that raises on the way in fail creation
        -- outright — nothing is added in either case. The engine runs the
        -- body, once, as it creates the script, and hands back what it raised
        -- (a non-string error object already described, as desktop does).
        -- checkStringArg on the name and parent first: a table raises.
        name = __mudlet_check_string(name, "permScript", 1, "script name", true)
        parent = __mudlet_check_string(parent, "permScript", 2, "script parent name", true)
        code = __mudlet_check_lua_code(code, "permScript", 3)
        local id = __mudlet_perm_result(
            _raw(tostring(name or ""), tostring(parent or ""), code),
            "permScript", "script", parent)
        local rerr = __mudlet_scriptLoadError(id)
        if rerr ~= nil then
            __mudlet_removeScriptById(id)
            error("permScript: cannot create script (the body raised when it was run: "
                .. tostring(rerr) .. ")", 2)
        end
        return id
    end
end

-- Mudlet permRegexTrigger(name, parent, regexes, luaCode). The 3rd arg is a
-- table of regex pattern strings (see __mudlet_perm_patterns for which of its
-- values count); flatten to \1-delimited so JS can split
-- it back (LuaTable numeric iteration over wasmoon's JS proxy is unreliable).
-- An empty/missing regex table is the documented way to create a trigger
-- folder, and is what `permGroup("name", "trigger")` ends up calling.
do
    local _raw = __mudlet_permRegexTrigger
    local SEP = '\1'
    function permRegexTrigger(name, parent, regexes, code)
        local rs = __mudlet_perm_patterns(regexes)
        -- Every pattern is compiled before the trigger is made, and the first
        -- that will not compile refuses it (TLuaInterpreter::permRegexTrigger)
        for _, pattern in ipairs(rs) do
            local bad = __mudlet_regex_compile_error(pattern, true)
            if bad then return nil, bad end
        end
        return __mudlet_perm_result(
            _raw(tostring(name or ""), tostring(parent or ""), table.concat(rs, SEP), tostring(code or "")),
            "permRegexTrigger", "trigger", parent)
    end
end

-- Mudlet permSubstringTrigger(name, parent, patterns, luaCode). Same
-- flatten convention as permRegexTrigger; each pattern matches by
-- substring (literal `string.find`-style). An empty patterns table makes
-- a trigger group.
do
    local _raw = __mudlet_permSubstringTrigger
    local SEP = '\1'
    function permSubstringTrigger(name, parent, patterns, code)
        local ps = __mudlet_perm_patterns(patterns)
        return __mudlet_perm_result(
            _raw(tostring(name or ""), tostring(parent or ""), table.concat(ps, SEP), tostring(code or "")),
            "permSubstringTrigger", "trigger", parent)
    end
end

-- Mudlet permBeginOfLineStringTrigger(name, parent, patterns, luaCode). Same
-- flatten convention as permSubstringTrigger; each pattern matches only when it
-- appears at the start of the line. An empty patterns table makes a trigger
-- group.
do
    local _raw = __mudlet_permBeginOfLineStringTrigger
    local SEP = '\1'
    function permBeginOfLineStringTrigger(name, parent, patterns, code)
        local ps = __mudlet_perm_patterns(patterns)
        return __mudlet_perm_result(
            _raw(tostring(name or ""), tostring(parent or ""), table.concat(ps, SEP), tostring(code or "")),
            "permBeginOfLineStringTrigger", "trigger", parent)
    end
end

-- Mudlet permExactMatchTrigger(name, parent, patterns, luaCode). Same flatten
-- convention as permSubstringTrigger; each pattern matches only on full-line
-- equality. An empty patterns table makes a trigger group.
do
    local _raw = __mudlet_permExactMatchTrigger
    local SEP = '\1'
    function permExactMatchTrigger(name, parent, patterns, code)
        local ps = __mudlet_perm_patterns(patterns)
        return __mudlet_perm_result(
            _raw(tostring(name or ""), tostring(parent or ""), table.concat(ps, SEP), tostring(code or "")),
            "permExactMatchTrigger", "trigger", parent)
    end
end

-- Mudlet permPromptTrigger(name, parent, luaCode). Persistent trigger that
-- fires on every server prompt line (GA/EOR); no text pattern.
function permPromptTrigger(name, parent, code)
    return __mudlet_perm_result(
        __mudlet_permPromptTrigger(tostring(name or ""), tostring(parent or ""), tostring(code or "")),
        "permPromptTrigger", "trigger", parent)
end

-- Mudlet permAlias(name, parent, regex, luaCode). Persistent alias with a
-- single regex pattern. Returns the new id or -1 if the parent group is
-- missing.
do
    local _raw = __mudlet_permAlias
    function permAlias(name, parent, regex, code)
        -- The pattern is read with getVerifiedString and the body goes through
        -- reportInvalidLuaCodeParam, so a missing or wrongly-typed pattern — and
        -- a body that will not compile — raises instead of being tostring()-ed
        -- into an alias that could never match (or a body of "999").
        name = __mudlet_check_string(name, "permAlias", 1, "alias name", true)
        parent = __mudlet_check_string(parent, "permAlias", 2, "alias group/parent", true)
        regex = __mudlet_check_string(regex, "permAlias", 3, "regex")
        code = __mudlet_check_lua_code(code, "permAlias", 4)
        local bad = __mudlet_regex_compile_error(regex, false)
        if bad then return nil, bad end
        return __mudlet_perm_result(
            _raw(tostring(name or ""), tostring(parent or ""), regex, code),
            "permAlias", "alias", parent)
    end
end

-- Mudlet permTimer(name, parent, seconds, luaCode). Creates a persistent
-- one-shot timer. Returns the new id or -1 if the parent group is missing.
do
    local _raw = __mudlet_permTimer
    function permTimer(name, parent, delay, code)
        -- Mudlet reads the interval with getVerifiedDouble and runs the body
        -- through reportInvalidLuaCodeParam before creating anything, so a
        -- missing interval or a body that won't compile raises rather than
        -- leaving a dead timer in the tree. The name and parent come before
        -- all of it, through checkStringArg.
        name = __mudlet_check_string(name, "permTimer", 1, "timer name", true)
        parent = __mudlet_check_string(parent, "permTimer", 2, "timer parent name", true)
        local delaySeconds = __mudlet_num(delay)
        if delaySeconds == nil then
            error("permTimer: bad argument #3 type (time in seconds as number expected, got "
                .. type(delay) .. "!)", 2)
        end
        delay = delaySeconds
        if not timerDelayFits(delay) then
            error("permTimer: bad argument #3 value (time in seconds must be at least 0 and less"
                .. " than 86400, got " .. string.format("%f", delay) .. ")", 2)
        end
        code = __mudlet_check_lua_code(code, "permTimer", 4)
        local compileErr = __mudlet_timer_compile_error(code, tostring(name or ""))
        if compileErr then
            error("permTimer: bad argument #4 (invalid Lua code: " .. compileErr .. ")", 2)
        end
        return __mudlet_perm_result(
            _raw(tostring(name or ""), tostring(parent or ""), delay, code),
            "permTimer", "timer", parent)
    end
end

-- Mudlet permKey(name, parent [, modifier], key, luaCode). Creates a saved
-- keybinding. `modifier` is the Qt::KeyboardModifier int and is OPTIONAL — with
-- four arguments the third is the key code and no modifier applies (Mudlet
-- decides by argument count, `lua_gettop(L) > 4`). permGroup("name", "key")
-- reaches the five-argument form with -1 to make a key folder. `key` is either a
-- Qt::Key int or a string keycode (KeyboardEvent.code). Returns the new id, and
-- raises when the parent key group is missing.
do
    local _raw = __mudlet_permKey
    function permKey(name, parent, a3, a4, a5)
        name = __mudlet_check_string(name, "permKey", 1, "key name", true)
        parent = __mudlet_check_string(parent, "permKey", 2, "key parent group", true)
        local modifier, key, code
        if a5 == nil then
            modifier, key, code = -1, a3, a4
        else
            modifier, key, code = tonumber(a3) or -1, a4, a5
        end
        -- Mudlet validates the body at ++argIndex — 4 in the four-argument form,
        -- 5 once a modifier has consumed argument 3 — and compiles it there, so
        -- a non-chunk body is refused before the key is created.
        code = __mudlet_check_lua_code(code, "permKey", a5 == nil and 4 or 5)
        -- A numeric code has to be one Qt has; -1 is how permGroup asks for a group
        local keyCode = type(key) == "number" and __mudlet_int(key) or nil
        if keyCode and keyCode ~= -1 and not __mudlet_valid_key_code(keyCode) then
            error(string.format("permKey: bad argument #%d (%d is not a key code)", a5 == nil and 3 or 4, keyCode), 2)
        end
        return __mudlet_perm_result(
            _raw(tostring(name or ""), tostring(parent or ""), modifier, key, code),
            "permKey", "key", parent)
    end
end

-- Mudlet tempButton(toolbar, name, orientation). Makes a button with no
-- command and no script (TLuaInterpreter::tempButton sets an empty one) - the
-- third argument is the orientation, not code. Returns the new id, or nil and
-- desktop's message (warnArgumentValue) when no toolbar of that name exists,
-- when the first action of that name is a plain button, or when a button or
-- toolbar already has the name, so `if tempButton(...) then` is false for
-- them (mudlet-web#238).
do
    local _raw = __mudlet_tempButton
    function tempButton(toolbar, name, orientation)
        toolbar, name = tostring(toolbar or ""), tostring(name or "")
        local id = _raw(toolbar, name, tonumber(orientation) or 0)
        if id == -1 then
            return nil, string.format("toolbar '%s' not found", toolbar)
        elseif id == -2 then
            return nil, string.format("'%s' is a button, not a toolbar or menu", toolbar)
        elseif id == -3 then
            return nil, string.format("a button or toolbar named '%s' already exists", name)
        end
        return id
    end
end

-- Mudlet tempButtonToolbar(name, location, orientation). Creates a transient
-- toolbar group. Returns the new id, or nil and desktop's message if a button
-- or toolbar already has the name.
-- The LOCATION comes first (TLuaInterpreter::tempButtonToolbar reads #2 as
-- location and #3 as orientation), and every location above 0 is shifted up
-- one: TAction::mLocation keeps 1 for a bottom bar Lua cannot ask for, so
-- Lua's 0/1/2/3 are top/left/right/floating (stored 0/2/3/4).
do
    local _raw = __mudlet_tempButtonToolbar
    function tempButtonToolbar(name, location, orientation)
        name = tostring(name or "")
        location = tonumber(location) or 0
        if location < 0 or location > 3 then
            return nil, string.format("location %s is not one a toolbar can be shown at,"
                .. " use 0 (top), 1 (left), 2 (right) or 3 (floating)", tostring(location))
        end
        if location > 0 then location = location + 1 end
        local id = _raw(name, tonumber(orientation) or 0, location)
        if id == -1 then
            return nil, string.format("a button or toolbar named '%s' already exists", name)
        end
        return id
    end
end

-- Mudlet tempColorTrigger(fg, bg, code [, expirationCount]). fg/bg are ANSI
-- palette indices (0..255), or -1 to match any colour. The callback is
-- invoked when any segment of the current rendered line carries the
-- matching foreground/background.
do
    local _raw = __mudlet_tempColorTrigger
    -- A body that does not compile still makes the trigger, inactive, as
    -- the plain temp triggers do (see __mudlet_uncompiled).
    local function body(fn, who)
        local compiled = __mudlet_to_fn(fn, who, 3)
        return __mudlet_register_cb(compiled), __mudlet_uncompiled[compiled] == true
    end
    function tempColorTrigger(fg, bg, fn, expirationCount)
        local cb, uncompiled = body(fn, "tempColorTrigger")
        return _raw(tonumber(fg) or -1, tonumber(bg) or -1, cb, expirationCount, uncompiled)
    end
    -- Mudlet tempAnsiColorTrigger(ansiFg, ansiBg, code [, expirationCount]).
    -- ANSI 256-colour indices (0..255), plus the two sentinels TTrigger declares:
    -- -1 (scmIgnored) leaves that channel out of the match, and -2 (scmDefault)
    -- asks for the console's own default colour, which is a colour to match and
    -- not an "any". Mudlet Web already matches tempColorTrigger against ANSI palette
    -- indices, and the snapshot a colour trigger reads marks a segment left on
    -- the default with the same -2, so both go straight through; anything else
    -- negative is not a sentinel Mudlet defines and reads as ignore.
    function tempAnsiColorTrigger(fg, bg, fn, expirationCount)
        local nf = tonumber(fg)
        local nb = tonumber(bg)
        if not nf or (nf < 0 and nf ~= -2) then nf = -1 end
        if not nb or (nb < 0 and nb ~= -2) then nb = -1 end
        local cb, uncompiled = body(fn, "tempAnsiColorTrigger")
        return _raw(nf, nb, cb, expirationCount, uncompiled)
    end
end

-- Mudlet tempComplexRegexTrigger(name, regex, code, multiline, fgColor,
-- bgColor, filter, matchAll, hlFgColor, hlBgColor, soundFile, fireLength,
-- lineDelta, expireAfter). Mudlet's trigger editor emits this whenever a
-- trigger is built with highlight / sound / fire-length / match-all options,
-- so imported scripts and packages rely on it.
--
-- Mudlet Web backs it with a temporary trigger in the trigger engine's tree
-- (see ScriptingEngine.createTempComplexTrigger), which carries everything a
-- permanent trigger can: multiline AND, filter, match-all, fire length, line
-- delta, colour patterns, and the built-in highlight — painted by the trigger
-- engine, with the colours resolved as Qt colour names on the JS side. This
-- wrapper keeps the callback, the sound and the expireAfter count.
do
    -- The colour argument 5 or 6 names, as a colour pattern spells it, or nil:
    -- scripts pass a number for "no colour" and placeholders such as "fg" to
    -- have the regex read as a colour pattern, so neither names one.
    local function colorArg(value)
        if type(value) ~= "string" then return nil end
        local text = value:match("^%s*(.-)%s*$")
        if text:lower() == "default" then return "DEFAULT" end
        if not text:find("^%+?%d+$") then return nil end
        local ansi = tonumber(text)
        return ansi <= 255 and string.format("%03d", ansi) or nil
    end

    function tempComplexRegexTrigger(name, regex, code, multiline, fgColor, bgColor,
                                     filter, matchAll, hlFgColor, hlBgColor, soundFile,
                                     fireLength, lineDelta, expireAfter)
        local userFn = __mudlet_to_fn(code, "tempComplexRegexTrigger", 3)
        -- A body that does not compile still makes the trigger, but it is
        -- inactive however it is switched: no fire, no highlight.
        local uncompiled = __mudlet_uncompiled[userFn] == true
        local matchAllOn = tonumber(matchAll) == 1

        -- Without a regex, a string naming an ANSI colour ("0".."255") or
        -- "default" in argument 5 or 6 makes a pattern for those colours.
        -- Otherwise the two decide what KIND of pattern argument 2 is, and
        -- their own values are then never used: a number (or a numeric string)
        -- in either means an ordinary perl pattern, and anything else means the
        -- pattern text is a colour pattern ("ANSI_COLORS_F{002}_B{IGNORE}").
        local isColorPattern = __mudlet_num(fgColor) == nil and __mudlet_num(bgColor) == nil
        if regex == '' then
            local fg, bg = colorArg(fgColor), colorArg(bgColor)
            if fg or bg then
                isColorPattern = true
                regex = "ANSI_COLORS_F{" .. (fg or "IGNORE") .. "}_B{" .. (bg or "IGNORE") .. "}"
            end
        end

        local hasSound = type(soundFile) == 'string' and soundFile ~= ''
        local remaining, id = tonumber(expireAfter)
        local expiring = remaining and remaining > 0
        local wrapper = function()
            if hasSound then playSoundFile(soundFile) end
            if not expiring then return userFn() end
            -- As TTrigger::execute(): a script that returns true renews the
            -- expiry (callMultiReturnBool, callReturnBool).
            local result = userFn()
            if result == true then remaining = remaining + 1 end
            return result
        end
        -- The count itself is spent once per line the trigger matched, after
        -- its scripts have run: a match-all trigger runs one per matching
        -- pattern, and all of them returning true renews it only once too
        -- (TTrigger::match). Killing by this call's own id is safe after the
        -- body: a script that re-arms the trigger by name makes a new node with
        -- an id of its own, and this one is already gone by then.
        local lineDoneId
        if expiring then
            local before = remaining
            lineDoneId = __mudlet_register_cb(function()
                if __mudlet_cb_arg then
                    if remaining - 1 > before then remaining = before + 1 end
                    remaining = remaining - 1
                    if remaining <= 0 and id then killTrigger(id) end
                end
                before = remaining
            end)
        end

        local patterns = ''
        if type(regex) == 'string' and regex ~= '' then
            patterns = (isColorPattern and 'colorTrigger\2' or 'regex\2') .. regex
        end
        -- The body is a node's Lua source, so the callback is reached through
        -- the registry the same way a temp trigger's is. `matches` and
        -- `multimatches` are globals by then, which is where a Mudlet trigger
        -- script reads its captures from anyway.
        local cbId = __mudlet_register_cb(wrapper)
        id = __mudlet_tempComplexTrigger(
            type(name) == 'string' and name or '',
            patterns,
            'return __mudlet_dispatch_cb(' .. cbId .. ')',
            tonumber(multiline) == 1,
            tonumber(filter) == 1,
            matchAllOn,
            tonumber(fireLength) or 0,
            tonumber(lineDelta) or 0,
            hlFgColor, hlBgColor, uncompiled, cbId, lineDoneId)
        return id
    end
end

-- Mudlet's label-event setters all share a shape: name + (function | code |
-- nil) + optional trailing args that get baked into the closure. The JS side
-- (LuaRuntime.setLabelCb) tracks the prior cb id per slot and frees it on
-- rebind so handlers don't leak in __mudlet_cb. cb id 0 means "clear".
do
    -- `noEvent`: the callback gets only the trailing args, no event table.
    -- That is TLabel::leaveEvent, which has no mouse position to report.
    local function bindWith(noEvent, name, who, fn, raw, ...)
        if fn == nil then return raw(name, 0) end
        local f = __mudlet_to_fn(fn, who, 2)
        local n = select('#', ...)
        local trailing = {...}
        local inner = f
        if noEvent then
            f = function() return inner(unpack(trailing, 1, n)) end
        elseif n > 0 then
            f = function(event) return inner(event, unpack(trailing, 1, n)) end
        end
        return raw(name, __mudlet_register_cb(f))
    end
    local function bind(name, who, fn, raw, ...)
        return bindWith(false, name, who, fn, raw, ...)
    end

    local _click = __mudlet_setLabelClickCallback
    function setLabelClickCallback(name, fn, ...)
        return bind(name, "setLabelClickCallback", fn, _click, ...)
    end

    local _dblclick = __mudlet_setLabelDoubleClickCallback
    function setLabelDoubleClickCallback(name, fn, ...)
        return bind(name, "setLabelDoubleClickCallback", fn, _dblclick, ...)
    end

    local _release = __mudlet_setLabelReleaseCallback
    function setLabelReleaseCallback(name, fn, ...)
        return bind(name, "setLabelReleaseCallback", fn, _release, ...)
    end

    local _move = __mudlet_setLabelMoveCallback
    function setLabelMoveCallback(name, fn, ...)
        return bind(name, "setLabelMoveCallback", fn, _move, ...)
    end

    local _enter = __mudlet_setLabelOnEnter
    function setLabelOnEnter(name, fn, ...)
        return bind(name, "setLabelOnEnter", fn, _enter, ...)
    end

    local _leave = __mudlet_setLabelOnLeave
    function setLabelOnLeave(name, fn, ...)
        return bindWith(true, name, "setLabelOnLeave", fn, _leave, ...)
    end

    local _wheel = __mudlet_setLabelWheelCallback
    function setLabelWheelCallback(name, fn, ...)
        return bind(name, "setLabelWheelCallback", fn, _wheel, ...)
    end
end

-- The same (nil, message) contract the other label functions get, applied here
-- rather than beside them because these are defined further down the file — the
-- guard has to wrap a function that already exists. `bind` raises on a badly
-- typed callback before this is reached, so the type errors keep their wording.
do
    for _, setter in ipairs({
        "setLabelClickCallback", "setLabelDoubleClickCallback", "setLabelReleaseCallback",
        "setLabelMoveCallback", "setLabelWheelCallback", "setLabelOnEnter", "setLabelOnLeave",
    }) do
        local raw = _G[setter]
        _G[setter] = function(name, ...)
            local err = __mudlet_label_missing(name, "label name '%s' not found")
            if err then return nil, err end
            raw(name, ...)
            return true
        end
    end
end

-- Mudlet setCmdLineAction([cmdLineName,] fn, [args...]). With a cmdLineName
-- the binding targets a userwindow's per-window command line (enabled via
-- enableCommandLine); without one (or "main") it targets the main command
-- bar. The action receives the typed text plus any trailing varargs.
--
-- Mudlet strictly requires a function value, but a long-standing community
-- pattern (visible in older Arkadia / Polish-MUD scripts) is to pass the
-- string name of a global function: `setCmdLineAction("win", "myHandler")`.
-- We treat such a string — a bare Lua identifier whose global resolves to a
-- function — as that function, so those scripts run without modification.
-- A non-identifier string falls through to __mudlet_to_fn's loadstring path.
do
    local _set = __mudlet_setCmdLineAction
    local _reset = __mudlet_resetCmdLineAction
    local function resolveFnArg(v, who, argN)
        if type(v) == 'string' and v:match('^[%w_][%w_%.]*$') then
            local g = _G[v]
            if type(g) == 'function' then return g end
        end
        return __mudlet_to_fn(v, who, argN)
    end
    function setCmdLineAction(...)
        local n = select('#', ...)
        if n == 0 then
            error("setCmdLineAction: missing function argument", 2)
        end
        local first = select(1, ...)
        local windowName, fn, extras
        -- Disambiguate (name, fn, ...) from (fn, ...) by argument count and
        -- second-arg shape: when arg 1 is a string AND arg 2 is also present
        -- and is a function / string, treat arg 1 as the cmdLineName.
        if type(first) == 'string' and n >= 2 then
            windowName = first
            fn = select(2, ...)
            extras = { select(3, ...) }
        else
            fn = first
            extras = { select(2, ...) }
        end
        if fn == nil then
            return _set(0, windowName)
        end
        local f = resolveFnArg(fn, "setCmdLineAction", windowName and 2 or 1)
        if #extras > 0 then
            local trailing = extras
            local inner = f
            f = function(text) return inner(text, unpack(trailing)) end
        end
        return _set(__mudlet_register_cb(f), windowName)
    end
    function resetCmdLineAction(cmdLineName)
        return _reset(cmdLineName)
    end
end

-- ── Command-line mandatory-argument contracts ──────────────────────────────
-- These five take an optional leading command-line name and a mandatory string
-- after it, which Mudlet used to locate at lua_gettop(L). With no arguments at
-- all that index is 0, which Lua 5.1 resolves to the first free stack slot
-- rather than rejecting — so the type check ran against whatever the previous
-- call had left there, and a leftover string made the call quietly succeed on
-- it (upstream #9683). Mudlet Web reached the same place from the other direction:
-- `String(undefined)` put the literal text "undefined" on the command line.
do
    local function requireTail(fn, who, what)
        return function(...)
            local n = select('#', ...)
            if n < 1 then
                error(who .. ": bad argument #1 type (" .. what
                    .. " as string expected, got no value!)", 2)
            end
            local tail = select(n, ...)
            if type(tail) ~= 'string' and type(tail) ~= 'number' then
                error(who .. ": bad argument #" .. n .. " type (" .. what
                    .. " as string expected, got " .. type(tail) .. "!)", 2)
            end
            return fn(...)
        end
    end
    addCmdLineSuggestion    = requireTail(addCmdLineSuggestion,    "addCmdLineSuggestion",    "suggestion text")
    removeCmdLineSuggestion = requireTail(removeCmdLineSuggestion, "removeCmdLineSuggestion", "suggestion text")
    appendCmdLine           = requireTail(appendCmdLine,           "appendCmdLine",           "text")
    printCmdLine            = requireTail(printCmdLine,            "printCmdLine",            "text")
    setCmdLineStyleSheet    = requireTail(setCmdLineStyleSheet,    "setCmdLineStyleSheet",    "style sheet")
end

-- ── Command-line text: naming one that isn't there ─────────────────────────
-- print/append/get/clearCmdLine take an optional command-line name. The
-- bindings resolve a known name to its widget and anything else to the main
-- bar, so a script that named a command line it hadn't created yet overwrote -
-- or read back - whatever the player was typing. Mudlet refuses the name with
-- (nil, 'command line "<name>" not found') instead. print/appendCmdLine name
-- one only in their two-argument form; a lone argument is the text.
do
    -- A console only has a command line once enableCommandLine gave it one;
    -- naming a miniconsole or user window that has none is refused like any
    -- other name that isn't a command line (#342).
    local function cmdLineNotFound(name)
        if type(name) ~= 'string' or name == '' or name == 'main' then return nil end
        if __hasCmdLine(name) then return nil end
        return 'command line "' .. name .. '" not found'
    end

    -- `who` names a function whose text, after the name, is checked before the
    -- name is looked up: desktop reads every argument first, so a bad one
    -- raises even for a command line that is not there.
    local function namedGuard(fn, nameArgs, who)
        return function(...)
            local n = select('#', ...)
            if n >= nameArgs then
                if who then
                    local text = select(n, ...)
                    if __mudlet_str(text) == nil then
                        error(who .. ": bad argument #" .. n .. " type (text as string expected, got "
                            .. type(text) .. "!)", 2)
                    end
                end
                local err = cmdLineNotFound((...))
                if err then return nil, err end
            end
            return fn(...)
        end
    end
    printCmdLine  = namedGuard(printCmdLine,  2, "printCmdLine")
    appendCmdLine = namedGuard(appendCmdLine, 2, "appendCmdLine")
    getCmdLine    = namedGuard(getCmdLine,    1)
    clearCmdLine  = namedGuard(clearCmdLine,  1)
end

-- ── Command-line placeholder ───────────────────────────────────────────────
-- set/get/resetCmdLinePlaceholder([name,] ...): the dimmed hint a command line
-- shows while it is empty. No name, nil, "" and "main" are the main command
-- line; any other name has to be a command line now — one made with
-- createCommandLine, or a console's own once enableCommandLine gave it one —
-- and anything else (a label, a deleted line) answers nil and a message.
do
    local function target(who, name)
        if name == nil or name == '' or name == 'main' then return 'main' end
        if type(name) ~= 'string' then
            error(who .. ": bad argument #1 type (command line name as string expected, got "
                .. type(name) .. "!)", 3)
        end
        if __hasCmdLine(name) then return name end
        return nil, "command-line name '" .. name .. "' not found"
    end

    function setCmdLinePlaceholder(...)
        local n = select('#', ...)
        local name, text
        if n >= 2 then name, text = ... else text = ... end
        if type(text) ~= 'string' and type(text) ~= 'number' then
            error("setCmdLinePlaceholder: bad argument #" .. math.max(n, 1)
                .. " type (text as string expected, got " .. (n == 0 and "no value" or type(text)) .. "!)", 2)
        end
        local line, err = target("setCmdLinePlaceholder", name)
        if not line then return nil, err end
        __setCmdLinePlaceholder(line, tostring(text))
        return true
    end

    function getCmdLinePlaceholder(name)
        local line, err = target("getCmdLinePlaceholder", name)
        if not line then return nil, err end
        return __getCmdLinePlaceholder(line)
    end

    function resetCmdLinePlaceholder(name)
        local line, err = target("resetCmdLinePlaceholder", name)
        if not line then return nil, err end
        __resetCmdLinePlaceholder(line)
        return true
    end
end

-- ── Command-line name contracts ────────────────────────────────────────────
-- Only a command line made with createCommandLine can carry an action, so the
-- main bar is refused in the same words as a name that doesn't exist: from a
-- script's point of view there is no command line by that name to act on. Each
-- of these used to answer a bare false, which a caller cannot tell from "the
-- action was already unset".
do
    local function namedCmdLine(who, name)
        if __mudlet_str(name) == nil then
            error(who .. ": bad argument #1 type (command line name as string expected, got "
                .. type(name) .. "!)", 3)
        end
        if name == '' then return "command line name cannot be an empty string" end
        -- A console's own command line is named for the console, and only
        -- exists once enableCommandLine has made it (#342).
        if not __hasCmdLine(name) then
            return "command line name '" .. name .. "' not found"
        end
        return nil
    end

    -- The main command line hands what is typed to the alias engine, never to
    -- an action, so naming it is its own refusal rather than "not found".
    local MAIN_ACTION = "the main command line's action cannot be changed, use an alias to act on what is typed there"

    local _rawSetCmdLineAction = setCmdLineAction
    function setCmdLineAction(...)
        local n = select('#', ...)
        local first = select(1, ...)
        -- Only the two-argument form names a command line; the one-argument
        -- form is an action for the main bar and has no name to check.
        if n >= 2 or type(first) == 'string' then
            if first == 'main' then return nil, MAIN_ACTION end
            local err = namedCmdLine("setCmdLineAction", first)
            if err then return nil, err end
        end
        return _rawSetCmdLineAction(...)
    end

    local _rawResetCmdLineAction = resetCmdLineAction
    function resetCmdLineAction(cmdLineName)
        if cmdLineName == 'main' then return nil, MAIN_ACTION end
        local err = namedCmdLine("resetCmdLineAction", cmdLineName)
        if err then return nil, err end
        return _rawResetCmdLineAction(cmdLineName)
    end

    -- clearCmdLineSuggestions reports nothing at all on success (there is no
    -- getter for a command line's suggestions), so a missing name is the only
    -- thing it ever has to say.
    local _rawClearCmdLineSuggestions = clearCmdLineSuggestions
    function clearCmdLineSuggestions(cmdLineName)
        if cmdLineName ~= nil and __mudlet_main_name(cmdLineName) then
            cmdLineName = nil
        elseif cmdLineName ~= nil then
            -- Double quotes here, single in setCmdLineAction: the two are
            -- worded differently upstream and the specs assert both verbatim.
            local err = namedCmdLine("clearCmdLineSuggestions", cmdLineName)
            if err then
                return nil, (err:gsub("^command line name '(.*)' not found$",
                    'command line "%1" not found'))
            end
        end
        _rawClearCmdLineSuggestions(cmdLineName)
    end

    -- Mudlet selectCmdLineText([cmdLineName]) — select everything typed so the
    -- next keystroke overtypes it.
    local _rawSelectCmdLineText = selectCmdLineText
    -- "" is the main command line here, as it is to every function that finds
    -- its command line by name, and a miss is worded as theirs are.
    function selectCmdLineText(cmdLineName)
        if cmdLineName ~= nil and not __mudlet_main_name(cmdLineName) then
            local err = namedCmdLine("selectCmdLineText", cmdLineName)
            if err then
                return nil, (err:gsub("^command line name '(.*)' not found$", 'command line "%1" not found'))
            end
        end
        _rawSelectCmdLineText(cmdLineName)
        return true
    end
end

-- ── Links, popups and text put into a console ──────────────────────────────
-- echoLink / insertLink / setLink / echoPopup / insertPopup / setPopup /
-- insertText / replace([window,] ...). A command may be Lua code or a Lua
-- function: a function is stored here and the link carries the code that calls
-- it, so it survives the trip to JS as a string. Every argument is checked, and
-- then the console is looked for (__mudlet_console_refusal), BEFORE any
-- function is stored — a call that is refused or raises keeps no function.
do
    -- Each function is held straight in the registry, as desktop holds a link's
    -- function by a registry reference: ConsoleClipboardByName_spec counts
    -- those references. String keys keep clear of luaL_ref's integer slots.
    local registry = debug.getregistry()
    local _id  = 0
    local function key(id) return 'mudlet-web link ' .. id end
    function __mudlet_call_link(id) registry[key(id)]() end

    -- Store a Lua function and return the Lua code that calls it. tostring()
    -- on the function would give "function: 0x…", which runs as nothing when
    -- clicked.
    function __mudlet_link_ref(fn)
        _id = _id + 1
        registry[key(_id)] = fn
        return '__mudlet_call_link(' .. _id .. ')'
    end

    -- The clipboard holds a reference of its own to every function a link it
    -- copied calls, and lets go of them when it is given something else to
    -- hold (TBuffer's copied link store). copy() always replaces the
    -- clipboard, and cut() is a copy() and a deletion.
    local clipboardHeld = 0
    local function holdClipboardLinks()
        for i = 1, clipboardHeld do
            registry['mudlet-web clipboard link ' .. i] = nil
        end
        clipboardHeld = 0
        for id in __clipboardLinkCommands():gmatch('__mudlet_call_link%((%d+)%)') do
            clipboardHeld = clipboardHeld + 1
            registry['mudlet-web clipboard link ' .. clipboardHeld] = registry[key(tonumber(id))]
        end
    end
    local _rawCopy, _rawCut = copy, cut
    function copy(...)
        local result = _rawCopy(...)
        holdClipboardLinks()
        return result
    end
    -- cut([window]) answers true, or (nil, why) for a name that finds no
    -- console; anything but a string is the main console (TLuaInterpreter::cut).
    function cut(...)
        local name = (...)
        if type(name) == 'string' then
            local err = __mudlet_console_missing(name)
            if err then return nil, err end
            name = __mudlet_console_key(name)
        else
            name = nil
        end
        _rawCut(name)
        holdClipboardLinks()
        return true
    end

    -- A link holds its function only while its text is shown, as desktop's
    -- TLinkStore lets go of a link's registry reference with the text it was
    -- on. `held` is __consoleLinkCommands' answer from before the text went:
    -- each function no console still shows is let go of.
    function __mudlet_release_links(held)
        if held == '' then return end
        local shown = {}
        for command in __linkCommandsShown(held):gmatch('[^\n]+') do shown[command] = true end
        for command in held:gmatch('[^\n]+') do
            local id = not shown[command] and command:match('^__mudlet_call_link%((%d+)%)$')
            if id then registry[key(tonumber(id))] = nil end
        end
    end

    -- A popup or link command is Lua code or a Lua function, as in Mudlet.
    function __mudlet_popup_cmd(c)
        if type(c) == 'function' then return __mudlet_link_ref(c) end
        return tostring(c)
    end

    local function isCommand(v)
        return type(v) == 'function' or __mudlet_str(v) ~= nil
    end

    -- Desktop counts the arguments and looks at the fourth to tell the forms
    -- apart: a window is named when there are more than four, or exactly four
    -- and the fourth is not the useCurrentFormat boolean.
    local function forms(n, fourth)
        local hasWin = n > 4 or (n == 4 and type(fourth) ~= 'boolean')
        local hasFmt = n > 4 or (n == 4 and type(fourth) == 'boolean')
        return hasWin, hasFmt
    end

    local function checkFormat(who, fmt, index, hasFmt)
        if hasFmt and type(fmt) ~= 'boolean' then
            error(who .. ": bad argument #" .. index .. " type (useCurrentFormat as boolean is optional, got "
                .. type(fmt) .. "!)", 3)
        end
    end

    -- What an insertLink / insertPopup (`what` is "link" or "popup") cannot be
    -- put in, checked once the console is found and before any command is
    -- stored: no text — which a leading NUL makes of any, as desktop's QString
    -- ends there — or a cursor that is nowhere text can go.
    local function insertRefusal(key, text, what)
        if text == '' or text:sub(1, 1) == '\0' then return "text is empty - cannot create " .. what end
        if not __cursorInText(key) then return "the cursor is outside the text - cannot create " .. what end
        return nil
    end

    -- What a setLink / setPopup cannot be put on: a selection with no text.
    local function selectionRefusal(key, what)
        if not __hasSelectedText(key) then return "no text is selected - cannot create " .. what end
        return nil
    end

    -- echoLink / insertLink([window,] text, command, hint [, useCurrentFormat])
    local function linkWriter(raw, who, inserts)
        return function(...)
            local n = select('#', ...)
            local hasWin, hasFmt = forms(n, (select(4, ...)))
            local o = hasWin and 1 or 0
            local win
            if hasWin then win = __mudlet_check_string((...), who, 1, "window name") end
            local text, cmd, hint, fmt = select(o + 1, ...)
            text = __mudlet_check_string(text, who, 1 + o, "text", n >= 1 + o)
            if not isCommand(cmd) then
                error(who .. ": bad argument #" .. (2 + o) .. " type (command as string or function expected, got "
                    .. __mudlet_typename(cmd, n >= 2 + o) .. "!)", 2)
            end
            hint = __mudlet_check_string(hint, who, 3 + o, "hint", n >= 3 + o)
            checkFormat(who, fmt, 4 + o, hasFmt)
            local err = __mudlet_console_refusal(win)
                or (inserts and insertRefusal(__mudlet_console_key(win), text, "link"))
            if err then return nil, err end
            if hasWin then
                raw(__mudlet_console_key(win), text, __mudlet_popup_cmd(cmd), hint, fmt == true)
            else
                raw(text, __mudlet_popup_cmd(cmd), hint, fmt == true)
            end
            return true
        end
    end
    echoLink   = linkWriter(echoLink, "echoLink")
    insertLink = linkWriter(insertLink, "insertLink", true)

    -- setLink([window,] command, hint): a window is named when there are three.
    local _rawSetLink = setLink
    function setLink(...)
        local n = select('#', ...)
        local o = n > 2 and 1 or 0
        local win
        if o == 1 then win = __mudlet_check_string((...), "setLink", 1, "window name") end
        local cmd, hint = select(o + 1, ...)
        if not isCommand(cmd) then
            error("setLink: bad argument #" .. (1 + o) .. " type (command as string or function expected, got "
                .. __mudlet_typename(cmd, n >= 1 + o) .. "!)", 2)
        end
        hint = __mudlet_check_string(hint, "setLink", 2 + o, "tooltip", n >= 2 + o)
        local err = __mudlet_console_refusal(win) or selectionRefusal(__mudlet_console_key(win), "link")
        if err then return nil, err end
        if o == 1 then
            _rawSetLink(__mudlet_console_key(win), __mudlet_popup_cmd(cmd), hint)
        else
            _rawSetLink(__mudlet_popup_cmd(cmd), hint)
        end
        return true
    end

    -- The commands and hints of a popup, checked item by item; nothing is
    -- stored yet. `first` is the position of the command table.
    local function checkPopupTables(who, cmds, hints, first, n)
        if type(cmds) ~= 'table' then
            error(who .. ": bad argument #" .. first .. " type (commands/functions as table expected, got "
                .. __mudlet_typename(cmds, n >= first) .. "!)", 3)
        end
        if type(hints) ~= 'table' then
            error(who .. ": bad argument #" .. (first + 1) .. " type (hints as table expected, got "
                .. __mudlet_typename(hints, n >= first + 1) .. "!)", 3)
        end
        -- A bad item is named by where the table walk met it, and the table by
        -- its position (TLuaInterpreter::checkCommandsOrFunctionsTable and
        -- checkHintsTable); the xEcho popups renumber the position when the
        -- script left the window out.
        local nc, nh = 0, 0
        for _, c in pairs(cmds) do
            nc = nc + 1
            if not isCommand(c) then
                error(who .. ": bad item #" .. nc .. " in table argument #" .. first
                    .. " in type (command as string or function expected, got " .. type(c) .. "!)", 3)
            end
        end
        for _, h in pairs(hints) do
            nh = nh + 1
            if __mudlet_str(h) == nil then
                error(who .. ": bad item #" .. nh .. " in table argument #" .. (first + 1)
                    .. " in type (hint as string expected, got " .. type(h) .. "!)", 3)
            end
        end
        return nc, nh
    end

    -- Desktop requires the command and hint tables to line up: equal sizes, or
    -- one extra hint (the trailing hint is the menu's title). A mismatch is a
    -- (nil, errMsg) return rather than a raise, and no popup is created.
    local function sizeError(nc, nh)
        if nh == nc or nh == nc + 1 then return nil end
        return "command table and hint table sizes do not match up (" .. nc .. " and " .. nh
            .. ", either they must be the same or there should be one extra hint) - cannot create popup"
    end

    -- \1-joined, as the JS bindings split them: wasmoon's proxy for a Lua table
    -- does not iterate numeric keys reliably from JS.
    local SEP = '\1'
    local function flatten(cmds, hints)
        local cs, hs = {}, {}
        for _, c in ipairs(cmds) do cs[#cs + 1] = __mudlet_popup_cmd(c) end
        for _, h in ipairs(hints) do hs[#hs + 1] = __mudlet_str(h) end
        return table.concat(cs, SEP), table.concat(hs, SEP)
    end

    -- echoPopup / insertPopup([window,] text, {commands}, {hints} [, useCurrentFormat])
    local function popupWriter(raw, who, inserts)
        return function(...)
            local n = select('#', ...)
            local hasWin, hasFmt = forms(n, (select(4, ...)))
            local o = hasWin and 1 or 0
            local win
            if hasWin then win = __mudlet_check_string((...), who, 1, "window name") end
            local text, cmds, hints, fmt = select(o + 1, ...)
            text = __mudlet_check_string(text, who, 1 + o, "text", n >= 1 + o)
            local nc, nh = checkPopupTables(who, cmds, hints, 2 + o, n)
            checkFormat(who, fmt, 4 + o, hasFmt)
            local err = __mudlet_console_refusal(win) or sizeError(nc, nh)
                or (inserts and insertRefusal(__mudlet_console_key(win), text, "popup"))
            if err then return nil, err end
            local cs, hs = flatten(cmds, hints)
            raw(__mudlet_console_key(win), text, cs, hs, fmt == true)
            return true
        end
    end
    echoPopup   = popupWriter(echoPopup, "echoPopup")
    insertPopup = popupWriter(insertPopup, "insertPopup", true)

    -- setPopup([window,] {commands}, {hints}): a window is named when there
    -- are three.
    local _rawSetPopup = setPopup
    function setPopup(...)
        local n = select('#', ...)
        local o = n > 2 and 1 or 0
        local win
        if o == 1 then win = __mudlet_check_string((...), "setPopup", 1, "window name") end
        local cmds, hints = select(o + 1, ...)
        local nc, nh = checkPopupTables("setPopup", cmds, hints, 1 + o, n)
        local err = __mudlet_console_refusal(win) or sizeError(nc, nh)
            or selectionRefusal(__mudlet_console_key(win), "popup")
        if err then return nil, err end
        local cs, hs = flatten(cmds, hints)
        _rawSetPopup(__mudlet_console_key(win), cs, hs)
        return true
    end

    -- insertText([window,] text) — true once the text is in.
    local _rawInsertText = insertText
    function insertText(...)
        local n = select('#', ...)
        if n >= 2 then
            local win = __mudlet_check_string((...), "insertText", 1, "window name")
            local text = __mudlet_check_string((select(2, ...)), "insertText", 2, "text")
            local err = __mudlet_console_refusal(win)
            if err then return nil, err end
            _rawInsertText(__mudlet_console_key(win), text)
            return true
        end
        _rawInsertText(__mudlet_check_string((...), "insertText", 1, "text", n >= 1))
        return true
    end

    -- replace([window,] text) — desktop's, which answers true once the
    -- selection is replaced. GUIUtils.lua wraps it to add the keepcolor argument,
    -- which it hands on as the third, so that has to reach the binding too.
    local _rawReplace = replace
    function replace(...)
        local n = select('#', ...)
        if n >= 2 then
            local win = __mudlet_check_string((...), "replace", 1, "window name")
            local text = __mudlet_check_string((select(2, ...)), "replace", 2, "with")
            local err = __mudlet_console_refusal(win)
            if err then return nil, err end
            _rawReplace(__mudlet_console_key(win), text, (select(3, ...)) and true or false)
            return true
        end
        _rawReplace(__mudlet_check_string((...), "replace", 1, "with", n >= 1))
        return true
    end
end

-- sendMSDP(variable [, value, ...]): pack the variadic values into a \x01
-- string so the JS binding gets a stable shape regardless of wasmoon's
-- vararg handling. The count goes along with it: an empty list and a single
-- empty value both concat to "", but only the second gets an MSDP_VAL.
do
    local _raw = __mudlet_sendMSDP
    function sendMSDP(variable, ...)
        variable = __mudlet_check_string(variable, "sendMSDP", 1, "variable")
        local vals = {...}
        local parts = {}
        for i = 1, select('#', ...) do
            -- Mudlet validates every variadic value up front rather than
            -- tostring()-ing whatever arrives.
            vals[i] = __mudlet_check_string(vals[i], "sendMSDP", i + 1, "value")
            parts[i] = vals[i]
        end
        if not __mudlet_is_connected() then
            return nil, "sendMSDP: not connected to game server - connect first before sending MSDP"
        end
        return _raw(variable, table.concat(parts, '\1'), select('#', ...))
    end
end

-- Mudlet sendATCP(message [, what]) / sendTelnetChannel102(msg) / sendSocket(data [, parse]).
-- Each validates its arguments (raising, as Mudlet's C++ bindings do) and then
-- reports a refusal as (nil, errMsg) rather than a bare false. Messages are
-- Mudlet's verbatim — Networking_spec asserts several of them in full.
function sendATCP(message, what)
    message = __mudlet_check_string(message, "sendATCP", 1, "message")
    if what ~= nil then
        local payload = __mudlet_str(what)
        if payload == nil then
            error("sendATCP: bad argument #2 type (what as string is optional, got " .. type(what) .. "!)", 2)
        end
        what = payload
    end
    if not __mudlet_is_connected() then
        return nil, "sendATCP: not connected to game server - connect first before sending ATCP"
    end
    if not __mudlet_sendATCP(message, what) then
        return nil, "sendATCP: ATCP is not currently enabled"
    end
    return true
end

function sendTelnetChannel102(msg)
    msg = __mudlet_check_string(msg, "sendTelnetChannel102", 1, "message")
    if #msg ~= 2 then
        return nil, "sendTelnetChannel102: invalid message of length " .. #msg
            .. " supplied, it should be two bytes (may use lua \\### for each byte"
            .. " where ### is a number between 1 and 254)"
    end
    -- Passed as two numbers rather than as the string: wasmoon marshals
    -- Lua->JS strings through UTF8ToString, which UTF-8-*decodes* them, so a
    -- payload of  arrived in JS as U+0001 U+0200 and went out as bytes
    -- 01 00. Numbers cross the bridge unchanged. The length is already
    -- pinned at 2 above, so there is nothing else to carry.
    if not __mudlet_sendTelnetChannel102(msg:byte(1), msg:byte(2)) then
        return nil, "sendTelnetChannel102: unable to send message as the 102 subchannel"
            .. " support has not been enabled by the game server"
    end
    return true
end

-- Mudlet `echo([consoleName,] text)` (TLuaInterpreter::echo). A lone argument
-- is the text for the main console; with two, the first names the console or
-- label ("" and "main" both mean the main console). Either one of the wrong
-- type is an error, and a name nothing carries answers nil and a message
-- rather than conjuring a console out of the typo.
function echo(...)
    local n = select('#', ...)
    local a, b = ...
    if n < 2 then
        __echo('main', __mudlet_check_string(a, "echo", 1, "text to display", n == 1))
        return true
    end
    if __mudlet_str(a) == nil then
        error("echo: bad argument #1 type (console name as string is optional, got " .. type(a) .. "!)", 2)
    end
    local name = __mudlet_str(a)
    local text = __mudlet_check_string(b, "echo", 2, "text to display")
    if not __echo(name, text) then
        return nil, "console/label '" .. name .. "' does not exist"
    end
    return true
end

-- Mudlet echoUserWindow(windowName, text) — the older name for echo(name, text),
-- kept because packages written against it are still in circulation. It targets
-- labels and miniconsoles alike, which is exactly what echo already does. The
-- echo above rather than the global: desktop's is C and never calls a Lua
-- `echo` a script put in its place (mudlet-web#374). It answers true, and a
-- name nothing carries is refused in the words of desktop's other window
-- functions rather than echo's own.
do
    local stockEcho = echo
    function echoUserWindow(windowName, text)
        if stockEcho(windowName, text) then return true end
        return nil, 'window "' .. tostring(windowName) .. '" not found'
    end
end

-- Mudlet's setServerEncoding (TLuaInterpreter::setServerEncoding): a non-string
-- is an error, and a name cTelnet::setEncoding does not have is refused with
-- nil and a message listing the ones it does.
function setServerEncoding(newEncoding)
    newEncoding = __mudlet_check_string(newEncoding, "setServerEncoding", 1, "newEncoding")
    local result = __mudlet_setServerEncoding(newEncoding)
    if result ~= true then
        return nil, result
    end
    return true
end

-- sendSocket(data [, parseTelnetCodes]) sends the string's own BYTES, so it is
-- armored over the bridge like feedTelnet's data: sent plain, wasmoon decoded
-- the UTF-8 and "é" went out as the one byte e9 rather than c3 a9. Desktop reads
-- it with lua_tostring into a QByteArray, so the data ends at its first NUL. The
-- optional flag decodes the same <T_IAC>-style tags feedTelnet does
-- (TLuaInterpreter::parseTelnetCodes); present and not nil, it has to be a
-- boolean.
function sendSocket(...)
    local data, parse = ...
    local n = select('#', ...)
    data = __mudlet_check_string(data, "sendSocket", 1, "data", n >= 1)
    local parseCodes = false
    if n > 1 and parse ~= nil then
        if type(parse) ~= 'boolean' then
            error("sendSocket: bad argument #2 type (parse telnet codes {default = false} as boolean"
                .. " is optional, got " .. type(parse) .. "!)", 2)
        end
        parseCodes = parse
    end
    data = data:match("^[^%z]*")
    if not __mudlet_sendSocket(__mudlet_armor(data), parseCodes) then
        return nil, "sendSocket: unable to send any/all of the data, is the Server connected?"
    end
    return true
end

-- Shared validator for the media table-argument forms (playSoundFile,
-- playMusicFile, playVideoFile, stopSounds, getPlayingSounds, ...). Mudlet
-- validates each recognised field's type and raises
--   "<fn>: bad argument #1 type (value for <field> as <type> expected, got <T>!)"
-- (TLuaInterpreter::errorArgumentType). The "value for " prefix is part of the
-- field's public name, so it must not be doubled with the type constraint —
-- Networking_spec pins several of these messages in full (upstream #9547).
__mudlet_media_field_types = {
    name = 'string', url = 'string', key = 'string', tag = 'string', caption = 'string',
    volume = 'number', fadein = 'number', fadeout = 'number', start = 'number',
    finish = 'number', loops = 'number', priority = 'number',
    ['continue'] = 'boolean', stream = 'boolean', close = 'boolean', fadeaway = 'boolean',
}
-- The positions in the track that a request may name. All four are offsets
-- or durations in milliseconds, so none of them can be negative.
__mudlet_media_nonnegative = { fadein = true, fadeout = true, start = true, finish = true }

-- A field is read by its name, and the array part is ignored, so a key that is
-- neither cannot mean anything: Mudlet refuses it rather than skip it silently.
function __mudlet_check_media_table_keys(t, funcName)
    for k in pairs(t) do
        local kt = type(k)
        if kt ~= 'string' and kt ~= 'number' then
            error(funcName .. ": bad argument #1 type (table keys as string expected, got "
                .. kt .. "!)", 4)
        end
    end
end

function __mudlet_check_media_table(t, funcName)
    __mudlet_check_media_table_keys(t, funcName)
    for field, expected in pairs(__mudlet_media_field_types) do
        local v = t[field]
        if v ~= nil and type(v) ~= expected then
            error(funcName .. ": bad argument #1 type (value for " .. field .. " as " .. expected
                .. " expected, got " .. type(v) .. "!)", 3)
        end
        if v ~= nil and __mudlet_media_nonnegative[field] and v < 0 then
            -- Mudlet words a range refusal differently from a type one, and
            -- names the field rather than the argument position: the table
            -- form has only one argument, so "#1" says nothing.
            error(funcName .. ": bad argument range for " .. field
                .. " (values must be greater than or equal to 0, got value: "
                .. tostring(v) .. ")", 3)
        end
    end
end

-- The table form must name something to act on; Mudlet raises rather than
-- silently playing nothing.
function __mudlet_check_media_name(t, funcName)
    local n = __mudlet_str(t.name or t.url)
    if n == nil or n == '' then
        -- Not a type error: a table that names nothing has left the one
        -- required field out, and Mudlet says so in those words (and says
        -- which field would fix it).
        error(funcName .. ': missing name (add name = "file to play")', 3)
    end
    -- Write the rendered value back so everything downstream sees a string.
    if t.name ~= nil then t.name = __mudlet_str(t.name) end
    if t.url ~= nil then t.url = __mudlet_str(t.url) end
end

-- loadSoundFile / loadMusicFile / loadVideoFile are one preload request behind
-- three names: they share these parsers, each call stamping its own name on
-- whatever it complains about, so a script is told which load it got wrong.
-- The table form's `name`/`url` are the only fields a load reads.
function __mudlet_check_media_load_table(t, funcName)
    __mudlet_check_media_table_keys(t, funcName)
    for _, field in ipairs({ 'name', 'url' }) do
        local v = t[field]
        if v ~= nil then
            local str = __mudlet_str(v)
            if str == nil then
                error(funcName .. ": bad argument #1 type (value for " .. field
                    .. " as string expected, got " .. type(v) .. "!)", 3)
            end
            t[field] = str
        end
    end
    local n = t.name or t.url
    if type(n) ~= 'string' or n == '' then
        error(funcName .. ": missing name", 3)
    end
end

-- ── Media urls ─────────────────────────────────────────────────────────────
-- A media request may carry a `url` alongside its name: fetch it into the
-- profile's media directory, then act on it from there. That is how a server
-- ships a sound the player doesn't already have, and it is why a load or a play
-- with a url answers true straight away — the work finishes when the download
-- does. A url that isn't http(s) is refused by the download itself, as a
-- sysDownloadError naming the file.
do
    local pending = {}
    local handler
    -- Registered on first use, not at load: registerAnonymousEventHandler comes
    -- from the bundled Lua, which loads after this file.
    local function ensureHandler()
        if handler then return end
        handler = registerAnonymousEventHandler("sysDownloadDone", function(_, path)
            local job = pending[path]
            if not job then return end
            pending[path] = nil
            job.act(job.opts)
        end, true)
    end

    -- Returns true when the caller should stop here and let the download
    -- finish the job.
    function __mudlet_media_deferred(opts, act)
        if type(opts) ~= 'table' or type(opts.url) ~= 'string' or opts.url == '' then
            return false
        end
        local saveTo = __mudlet_media_fetch(opts.name or opts.url, opts.url)
        if saveTo == nil then return false end
        ensureHandler()
        -- The replay drops the url: the file is local by then, and keeping it
        -- would send the request round the same fetch again.
        local replay = {}
        for k, v in pairs(opts) do replay[k] = v end
        replay.url = nil
        pending[saveTo] = { act = act, opts = replay }
        return true
    end
end

-- The ordered forms check each position by the name it carries and its index,
-- as Mudlet's errorArgumentType does:
--   "<fn>: bad argument #<n> type (<field> as <type> expected, got <T>!)"
-- A nil is skipped, so a caller may leave any position out. An entry marked
-- lenient takes a number as well, which Lua renders as a string (a file name
-- of 42 is "42").
function __mudlet_check_media_ordered(funcName, spec, ...)
    for i, entry in ipairs(spec) do
        local v = select(i, ...)
        local t = type(v)
        if v ~= nil and t ~= entry[2] and not (entry[3] and t == 'number') then
            error(funcName .. ": bad argument #" .. i .. " type (" .. entry[1] .. " as "
                .. entry[2] .. " expected, got " .. t .. "!)", 3)
        end
    end
end

__mudlet_media_ordered = {
    playSoundFile = {
        { 'name', 'string', true }, { 'volume', 'number' }, { 'fadein', 'number' },
        { 'fadeout', 'number' }, { 'start', 'number' }, { 'loops', 'number' },
        { 'key', 'string' }, { 'tag', 'string' }, { 'priority', 'number' },
        { 'url', 'string' }, { 'finish', 'number' },
    },
    playMusicFile = {
        { 'name', 'string', true }, { 'volume', 'number' }, { 'fadein', 'number' },
        { 'fadeout', 'number' }, { 'start', 'number' }, { 'loops', 'number' },
        { 'key', 'string' }, { 'tag', 'string' }, { 'continue', 'boolean' },
        { 'url', 'string' }, { 'finish', 'number' },
    },
    load = { { 'name', 'string', true }, { 'url', 'string', true } },
    getPlayingSounds = { { 'name', 'string' }, { 'key', 'string' }, { 'tag', 'string' }, { 'priority', 'number' } },
    getPlayingMusic = { { 'name', 'string' }, { 'key', 'string' }, { 'tag', 'string' } },
    stopSounds = {
        { 'name', 'string' }, { 'key', 'string' }, { 'tag', 'string' },
        { 'priority', 'number' }, { 'fadeaway', 'boolean' }, { 'fadeout', 'number' },
    },
    stopMusic = {
        { 'name', 'string' }, { 'key', 'string' }, { 'tag', 'string' },
        { 'fadeaway', 'boolean' }, { 'fadeout', 'number' },
    },
}

-- The ordered play form, in Mudlet's argument order:
--   name [, volume [, fadein [, fadeout [, start [, loops [, key [, tag
--        [, continue|priority [, url [, finish ]]]]]]]]]]
-- The ninth argument is where the two calls differ: music continues or
-- restarts, so playMusicFile reads a boolean there, while a sound's ninth is
-- its priority (playSoundFileAsOrderedArguments, TLuaInterpreterMedia.cpp).
-- Every position is type-checked, the name included, before the caller looks
-- for a missing name — so a wrong type anywhere is an error even when the name
-- was left out — and the four time fields are refused when negative. Each
-- caller passes its own name through, so the message names the call that was
-- made and not the parser (upstream #9785, where every music range error said
-- playSoundFile).
function __mudlet_ordered_play_args(funcName, ...)
    __mudlet_check_media_ordered(funcName, __mudlet_media_ordered[funcName], ...)
    local name, volume, fadein, fadeout, start, loops, key, tag, ninth, url, finish = ...
    local function range(v, field)
        if v ~= nil and v < 0 then
            error(funcName .. ": bad argument range for " .. field
                .. " (values must be greater than or equal to 0, got value: "
                .. tostring(v) .. ")", 3)
        end
    end
    range(fadein, "fadein")
    range(fadeout, "fadeout")
    range(start, "start")
    range(finish, "finish")
    local continueFlag, priority
    if funcName == 'playMusicFile' then
        continueFlag = ninth
    else
        priority = ninth
    end
    return {
        name = __mudlet_str(name), volume = volume, fadein = fadein, fadeout = fadeout,
        start = start, loops = loops, key = key, tag = tag,
        ["continue"] = continueFlag, priority = priority,
        url = url, finish = finish,
    }
end

-- Arity matters, as it does for the play family: no arguments at all is a
-- raise, while an explicit nil (or empty) file name is the softer
-- (nil, "missing argument 1") return.
function __mudlet_media_load_args(funcName, ...)
    if select('#', ...) == 0 then
        error(funcName .. ": need at least one argument", 3)
    end
    local a, b = ...
    if type(a) == 'table' then
        __mudlet_check_media_load_table(a, funcName)
        return tostring(a.name or a.url or ''), nil
    end
    __mudlet_check_media_ordered(funcName, __mudlet_media_ordered.load, a, b)
    local name = __mudlet_str(a)
    if name == nil or name == '' then
        return nil, funcName .. ": missing argument 1 (file to load)"
    end
    return name, nil
end

-- Mudlet `playSoundFile`. Accepts either:
--   playSoundFile(filename [, volume])     -- positional
--   playSoundFile({name=..., volume=..., fadein=..., fadeout=..., start=...,
--                  loops=..., key=..., tag=...})
-- Volume is 0..100. Filename resolves against the profile VFS (e.g.
-- "media/hit.wav") or may be an absolute http(s):// URL.
-- Arity matters: no arguments at all is a raise, while an explicit nil filename
-- is the softer (nil, "missing argument 1") return. select('#') tells them apart.
-- ── Client.Media 2: where a sound comes from ──────────────────────────────
-- A media table's keys are read in any case (desktop lowercases each one).
function __mudlet_media_get(t, field)
    local v = t[field]
    if v ~= nil then return v end
    for k, val in pairs(t) do
        if type(k) == 'string' and k:lower() == field then return val end
    end
    return nil
end

-- mediaPanArg: a number (lua_isnumber, so a numeric string too) from -100 (left)
-- to 100 (right), held to that range and rounded; NaN is refused.
function __mudlet_media_pan(v, funcName)
    local n = tonumber(v)
    if n == nil or (type(v) ~= 'number' and type(v) ~= 'string') then
        error(funcName .. ": bad argument #1 type (value for pan as number expected, got "
            .. type(v) .. "!)", 3)
    end
    if n ~= n then
        error(funcName .. ": bad argument value for pan (a number from -100 to 100 expected, got nan)", 3)
    end
    n = math.max(-100, math.min(100, n))
    return n >= 0 and math.floor(n + 0.5) or math.ceil(n - 0.5)
end

-- mediaDirectionArg: a word or degrees, spelt as TMedia keeps it.
function __mudlet_media_direction(v, funcName)
    local t = type(v)
    if t ~= 'number' and t ~= 'string' then
        error(funcName .. ": bad argument type for direction (string or number expected, got " .. t .. ")", 3)
    end
    local canonical = __canonicalMediaDirection(v)
    if canonical == nil or canonical == '' then
        error(funcName .. ': bad argument value for direction (a compass direction such as "north" or "ne",'
            .. ' up, down, ahead, behind, left, right or degrees expected, got "' .. tostring(v) .. '")', 3)
    end
    return canonical
end

-- pushMediaDirection: degrees go back as a number and a named way as its word.
function __mudlet_media_direction_out(d)
    if type(d) ~= 'string' or d == '' then return nil end
    return tonumber(d:match('^%d+$')) or d
end

function playSoundFile(...)
    -- Count the caller's real arity: naming the parameters and passing them to
    -- select('#') would count those names, never yielding 0.
    if select('#', ...) == 0 then
        error("playSoundFile: need at least one argument", 2)
    end
    local a = ...
    if type(a) == 'table' then
        __mudlet_check_media_table(a, "playSoundFile")
        __mudlet_check_media_name(a, "playSoundFile")
        local pan, direction = __mudlet_media_get(a, 'pan'), __mudlet_media_get(a, 'direction')
        if pan ~= nil or direction ~= nil then
            -- a copy, so the caller's table keeps what it said
            local opts = {}
            for k, v in pairs(a) do opts[k] = v end
            if pan ~= nil then opts.pan = __mudlet_media_pan(pan, "playSoundFile") end
            if direction ~= nil then opts.direction = __mudlet_media_direction(direction, "playSoundFile") end
            a = opts
        end
        if __mudlet_media_deferred(a, __playSoundFile) then return true end
        return __playSoundFile(a)
    end
    local opts = __mudlet_ordered_play_args("playSoundFile", ...)
    if opts.name == nil or opts.name == '' then
        return nil, "playSoundFile: missing argument 1 (file to play)"
    end
    -- The ordered form's tenth argument is a url, fetched just as the table
    -- form's is.
    if __mudlet_media_deferred(opts, __playSoundFile) then return true end
    return __playSoundFile(opts)
end

-- Mudlet `updateSounds({name|key|tag, volume, pan, direction, duration})`
-- (TLuaInterpreter::updateSounds): move the script's sounds that a key, name or
-- tag picks out to a new volume, pan or direction, gliding over `duration`
-- milliseconds. Naming nothing to choose them by is (nil, message); finding
-- nothing to move is not an error, as stopping nothing is not.
--
-- Mudlet `updateMusic({name|key|tag, volume, duration})`
-- (TLuaInterpreter::updateMusic) is the same for the script's music. Music is
-- never placed, so a pan or direction is a key it does not take and is not
-- checked, and a call with no volume has nothing to change: (nil, message).
local function __mudlet_update_media(t, funcName, music)
    if type(t) ~= 'table' then
        error(funcName .. ": needs to be a table", 3)
    end
    __mudlet_check_media_table_keys(t, funcName)
    local req = {}
    for k, v in pairs(t) do
        local key = tostring(k):lower()
        if key == 'name' or key == 'key' or key == 'tag' then
            local str = __mudlet_str(v)
            if str == nil then
                error(funcName .. ": bad argument #1 type (value for " .. key .. " as string expected, got "
                    .. type(v) .. "!)", 3)
            end
            if str ~= '' then
                req[key] = key == 'name' and (str:gsub('\\', '/')) or str
            end
        elseif key == 'volume' or key == 'duration' then
            local n = tonumber(v)
            if n == nil or (type(v) ~= 'number' and type(v) ~= 'string') then
                error(funcName .. ": bad argument #1 type (value for " .. key .. " as number expected, got "
                    .. type(v) .. "!)", 3)
            end
            n = n >= 0 and math.floor(n) or math.ceil(n)
            if key == 'volume' then
                req.volume = math.max(1, math.min(100, n))
            elseif n < 0 then
                error(funcName .. ": bad argument range for duration (values must be greater than or equal to 0, got value: "
                    .. string.format("%d", n) .. ")", 3)
            else
                req.duration = n
            end
        elseif not music and key == 'pan' then
            req.pan = __mudlet_media_pan(v, funcName)
        elseif not music and key == 'direction' then
            req.direction = __mudlet_media_direction(v, funcName)
        end
    end
    if not (req.name or req.key or req.tag) then
        return nil, "no key, name or tag to choose the " .. (music and "music" or "sounds") .. " to update by"
    end
    if music then
        if req.volume == nil then
            return nil, "nothing to change (give a volume)"
        end
        __updateMusic(req)
    else
        __updateSounds(req)
    end
    return true
end

function updateSounds(t)
    -- not a tail call, so the error levels above still reach the caller
    local ok, err = __mudlet_update_media(t, "updateSounds", false)
    return ok, err
end

function updateMusic(t)
    -- not a tail call, so the error levels above still reach the caller
    local ok, err = __mudlet_update_media(t, "updateMusic", true)
    return ok, err
end

-- Mudlet `setMediaListener({facing = ...})`: the way the player faces, which
-- turns every sound placed by a direction. A facing is a compass direction or
-- degrees: up, down and the words relative to the player are refused.
function setMediaListener(t)
    if type(t) ~= 'table' then
        error("setMediaListener: needs to be a table", 2)
    end
    local facing
    for k, v in pairs(t) do
        if type(k) == 'string' and k:lower() == 'facing' then
            facing = v
            break
        end
    end
    if facing == nil then
        error('setMediaListener: missing facing (add facing = "east" or a number of degrees)', 2)
    end
    local ft = type(facing)
    if ft ~= 'number' and ft ~= 'string' then
        error("setMediaListener: bad argument type for facing (string or number expected, got " .. ft .. ")", 2)
    end
    local canonical = __canonicalMediaDirection(facing)
    if canonical == nil or canonical == '' or not __setMediaListener(canonical) then
        error('setMediaListener: bad argument value for facing (a compass direction or degrees expected, got "'
            .. tostring(facing) .. '")', 2)
    end
    return true
end

-- Mudlet `getMediaListener()` → {facing = "north" | degrees}.
function getMediaListener()
    return { facing = __mudlet_media_direction_out(__getMediaListener()) }
end

-- Mudlet `playVideoFile`. Table form only, like the rest of the video family:
--   playVideoFile({name=..., volume=..., loops=..., width=..., height=...})
-- The file resolves against the profile VFS or may be an http(s):// URL.
function playVideoFile(...)
    if select('#', ...) == 0 then
        error("playVideoFile: need at least one argument", 2)
    end
    local a = ...
    if type(a) ~= 'table' then
        error("playVideoFile: needs to be a table", 2)
    end
    __mudlet_check_media_table(a, "playVideoFile")
    __mudlet_check_media_name(a, "playVideoFile")
    if __mudlet_media_deferred(a, __playVideoFile) then return true end
    return __playVideoFile(a)
end

-- Mudlet `loadVideoFile`. Preloads/caches a video so the first playVideoFile
-- has no fetch latency. Accepts:
--   loadVideoFile(name)            -- positional
--   loadVideoFile({name=...})      -- table
-- name resolves against the profile VFS or may be an http(s):// URL.
function loadVideoFile(...)
    if select('#', ...) == 0 then
        error("loadVideoFile: need at least one argument", 2)
    end
    local a = ...
    -- The video calls take the table form only; a bare filename is the sound
    -- and music shape, and accepting it here would quietly preload nothing.
    if type(a) ~= 'table' then
        error("loadVideoFile: needs to be a table", 2)
    end
    __mudlet_check_media_load_table(a, "loadVideoFile")
    if __mudlet_media_deferred(a, __loadVideoFile) then return true end
    return __loadVideoFile({ name = tostring(a.name or a.url or '') })
end

-- Mudlet `playMusicFile`. Table-arg only:
--   playMusicFile({name=..., volume=..., fadein=..., fadeout=..., start=...,
--                  loops=..., key=..., tag=..., ["continue"]=true|false})
-- When `continue=true` and a track with the same key (or name when no key) is
-- already playing, the call is a no-op. Otherwise the previous matching track
-- is stopped and the new one starts.
function playMusicFile(...)
    if select('#', ...) == 0 then
        error("playMusicFile: need at least one argument", 2)
    end
    local opts = ...
    if type(opts) == 'table' then
        __mudlet_check_media_table(opts, "playMusicFile")
        __mudlet_check_media_name(opts, "playMusicFile")
        if __mudlet_media_deferred(opts, __playMusicFile) then return true end
        return __playMusicFile(opts)
    end
    opts = __mudlet_ordered_play_args("playMusicFile", ...)
    if opts.name == nil or opts.name == '' then
        return nil, "playMusicFile: missing argument 1 (file to play)"
    end
    if __mudlet_media_deferred(opts, __playMusicFile) then return true end
    return __playMusicFile(opts)
end

-- The url a load names, in either form, as the table __mudlet_media_deferred
-- takes: the table itself, or the positional (name, url) pair.
function __mudlet_media_load_request(name, ...)
    local a, b = ...
    if type(a) == 'table' then return a end
    return { name = name, url = __mudlet_str(b) }
end

-- Mudlet `loadSoundFile`. Preloads a sound so the first playSoundFile has no
-- decode latency. Accepts:
--   loadSoundFile(name [, url])            -- positional
--   loadSoundFile({name=..., url=...})     -- table
-- `name` resolves against the profile VFS (or is taken as a URL); a `url`, in
-- either form, is the directory to fetch it from into media/ first.
function loadSoundFile(...)
    local name, err = __mudlet_media_load_args("loadSoundFile", ...)
    if err then return nil, err end
    if __mudlet_media_deferred(__mudlet_media_load_request(name, ...), __loadSoundFile) then return true end
    return __loadSoundFile({ name = name })
end

-- Mudlet `loadMusicFile`. Preloads a music track (same decode/cache path as
-- loadSoundFile — the cache is keyed by path, not by sound/music kind). Accepts:
--   loadMusicFile(name [, url])            -- positional
--   loadMusicFile({name=..., url=...})     -- table
function loadMusicFile(...)
    local name, err = __mudlet_media_load_args("loadMusicFile", ...)
    if err then return nil, err end
    if __mudlet_media_deferred(__mudlet_media_load_request(name, ...), __loadMusicFile) then return true end
    return __loadMusicFile({ name = name })
end

-- Mudlet `getPlayingSounds([filter])`. Returns a 1-indexed array of currently
-- playing sound effects: { {name=, key=, tag=, volume=}, ... }. Accepts an
-- optional filter as either positional (name[,key][,tag]) or a table. JS hands
-- back a 0-indexed array (wasmoon convention); re-index to 1-based here.
-- stopSounds / stopVideos are plain JS globals taking no arguments; Mudlet
-- accepts an optional filter table and validates its fields. Capture the
-- primitives before shadowing them (Bridge.lua runs after the bindings are
-- installed, so these definitions win) and return Mudlet's `true`.
do
    local _rawStopSounds = stopSounds
    local _rawStopVideos = stopVideos
    -- Either form: a filter table, or the ordered
    -- (name, key, tag [, priority [, fadeaway [, fadeout]]]). Only the sounds
    -- the filter matches are stopped; no filter stops them all.
    function stopSounds(opts, key, tag, priority, fadeaway, fadeout)
        local filter
        if type(opts) == 'table' then
            __mudlet_check_media_table(opts, "stopSounds")
            filter = { name = opts.name, key = opts.key, tag = opts.tag,
                priority = opts.priority, fadeaway = opts.fadeaway, fadeout = opts.fadeout }
        else
            -- A positional call may leave the name out and filter on the rest.
            __mudlet_check_media_filter_args("stopSounds", opts, key, tag, priority, fadeaway, fadeout)
            filter = { name = opts, key = key, tag = tag, priority = priority,
                fadeaway = fadeaway, fadeout = fadeout }
        end
        _rawStopSounds(filter)
        return true
    end
    -- Table form only, like the rest of the video family.
    function stopVideos(opts)
        __mudlet_check_media_filter_table(opts, "stopVideos")
        _rawStopVideos()
        return true
    end
    local _rawPauseVideos = pauseVideos
    function pauseVideos(opts)
        __mudlet_check_media_filter_table(opts, "pauseVideos")
        _rawPauseVideos()
        return true
    end
end

-- pauseSounds / pauseMusic take no arguments or a filter *table* in Mudlet
-- (TLuaInterpreterMedia.cpp), and reject anything else with this exact wording.
-- Every field the filter sets must match, as for a stop.
do
    local function pause(raw, who, opts)
        if opts == nil then
            raw()
            return true
        end
        if type(opts) ~= 'table' then
            error(who .. ": needs to be a table", 2)
        end
        __mudlet_check_media_table(opts, who)
        raw({ name = opts.name, key = opts.key, tag = opts.tag, priority = opts.priority })
        return true
    end
    function pauseSounds(opts) return pause(__pauseSounds, "pauseSounds", opts) end
    function pauseMusic(opts) return pause(__pauseMusic, "pauseMusic", opts) end
end

-- The query, pause and stop family all take a media filter, and the ones below
-- take it in the *table* form only — Mudlet refuses anything else with this
-- exact wording, so a script handed a number gets told rather than quietly
-- matching everything.
function __mudlet_check_media_filter_table(v, funcName)
    if v == nil then return end
    if type(v) ~= 'table' then
        error(funcName .. ": needs to be a table", 3)
    end
    __mudlet_check_media_table(v, funcName)
end

-- The ordered filter form: (name, key, tag [, priority] [, fadeaway [, fadeout]]),
-- the positions each call takes listed in __mudlet_media_ordered. Each is
-- type-checked by the name it carries and its index.
function __mudlet_check_media_filter_args(funcName, ...)
    __mudlet_check_media_ordered(funcName, __mudlet_media_ordered[funcName], ...)
end

function getPlayingSounds(a, b, c, d)
    local filter
    if type(a) == 'table' then
        __mudlet_check_media_table(a, "getPlayingSounds")
        filter = { name = a.name, key = a.key, tag = a.tag, priority = a.priority }
    else
        __mudlet_check_media_filter_args("getPlayingSounds", a, b, c, d)
        filter = { name = a, key = b, tag = c, priority = d }
    end
    local raw = __getPlayingSounds(filter)
    local out = {}
    if type(raw) == 'table' then
        for _, v in pairs(raw) do
            out[#out + 1] = { name = v.name, key = v.key, tag = v.tag, volume = v.volume,
                priority = v.priority, pan = v.pan, direction = __mudlet_media_direction_out(v.direction) }
        end
    end
    return out
end

-- Mudlet `getPlayingMusic([filter])`. Same filter/shape as getPlayingSounds
-- but for the music channel.
function getPlayingMusic(a, b, c, d)
    local filter
    if type(a) == 'table' then
        __mudlet_check_media_table(a, "getPlayingMusic")
        filter = { name = a.name, key = a.key, tag = a.tag }
    else
        __mudlet_check_media_filter_args("getPlayingMusic", a, b, c)
        filter = { name = a, key = b, tag = c }
    end
    local raw = __getPlayingMusic(filter)
    local out = {}
    if type(raw) == 'table' then
        for _, v in pairs(raw) do
            out[#out + 1] = { name = v.name, key = v.key, tag = v.tag, volume = v.volume }
        end
    end
    return out
end

-- Mudlet `getPausedSounds([filter])` / `getPausedMusic([filter])`: the
-- script-started media pauseSounds / pauseMusic hold, in the shape
-- getPlayingSounds lists.
local function reindexPaused(raw)
    local out = {}
    if type(raw) == 'table' then
        for _, v in pairs(raw) do
            out[#out + 1] = { name = v.name, key = v.key, tag = v.tag, volume = v.volume,
                priority = v.priority, pan = v.pan, direction = __mudlet_media_direction_out(v.direction) }
        end
    end
    return out
end
function getPausedSounds(filter)
    __mudlet_check_media_filter_table(filter, "getPausedSounds")
    return reindexPaused(__getPausedSounds(filter))
end
function getPausedMusic(filter)
    __mudlet_check_media_filter_table(filter, "getPausedMusic")
    return reindexPaused(__getPausedMusic(filter))
end

-- Mudlet `getPlayingVideos([filter])` / `getPausedVideos([filter])`. Returns a
-- 1-indexed array of { name=, path=, volume= } for the videos currently in the
-- requested play state, optionally filtered by name. JS hands back a 0-indexed
-- array; re-index to 1-based here.
local function reindexVideos(raw)
    local out = {}
    if type(raw) == 'table' then
        for _, v in pairs(raw) do
            out[#out + 1] = { name = v.name, path = v.path, volume = v.volume }
        end
    end
    return out
end
function getPlayingVideos(a)
    __mudlet_check_media_filter_table(a, "getPlayingVideos")
    return reindexVideos(__getPlayingVideos({ name = a and a.name or nil }))
end
function getPausedVideos(a)
    __mudlet_check_media_filter_table(a, "getPausedVideos")
    return reindexVideos(__getPausedVideos({ name = a and a.name or nil }))
end

-- Mudlet `ancestors(id, type)`. Re-index the JS 0-indexed array of
-- {id, name, node, isActive} (immediate parent → root) to a 1-based Lua
-- sequence.
--
-- Same contract as isAncestorsActive below, which it did not have: a bad
-- argument TYPE raises, and the three ways of naming no item are told apart
-- rather than all reported as "does not exist". They read very differently to
-- a caller — an id that is not a positive integer is a mistake in the call, a
-- type nothing answers to is a mistake in the name, and an id nothing carries
-- is a real miss.
function ancestors(...)
    local top = select('#', ...)
    local id, itemType = ...
    id = __mudlet_check_number(id, "ancestors", 1, "item ID", top >= 1)
    itemType = __mudlet_check_string(itemType, "ancestors", 2, "item type", top >= 2)
    if id < 1 or id ~= math.floor(id) then
        return nil, "ancestors: item ID as " .. tostring(id)
            .. " does not seem to be parseable as a positive integer"
    end
    if not __isKnownItemType(itemType) then
        return nil, __mudlet_bad_item_type(itemType)
    end
    local raw = __ancestors(id, itemType)
    if not raw then
        return nil, "ancestors: " .. tostring(itemType) .. " item ID " .. tostring(id) .. " does not exist"
    end
    local out = {}
    local i = 0
    while raw[i] ~= nil do
        local v = raw[i]
        out[#out + 1] = { id = v.id, name = v.name, node = v.node, isActive = v.isActive }
        i = i + 1
    end
    return out
end

-- Mudlet `findItems(name, type [, exact [, caseSensitive]])`. Both flags default
-- to true (matching Mudlet). Returns a 1-based array of numeric item ids, or
-- (nil, errMsg) for an item type there is no such family for — which is a
-- caller mistake, and would otherwise be indistinguishable from "nothing
-- matched".
function findItems(name, itemType, exact, caseSensitive)
    name = __mudlet_check_string(name, "findItems", 1, "item name")
    itemType = __mudlet_check_string(itemType, "findItems", 2, "item type")
    if exact == nil then exact = true end
    if caseSensitive == nil then caseSensitive = true end
    local raw = __findItems(name, itemType, exact, caseSensitive)
    if raw == nil then
        return nil, __mudlet_bad_item_type(itemType)
    end
    local out = {}
    local i = 0
    while raw[i] ~= nil do
        out[#out + 1] = raw[i]
        i = i + 1
    end
    return out
end

-- Mudlet `isAncestorsActive(id, type)`. True when every ancestor group of the
-- item is enabled. The three ways of getting it wrong are told apart, because a
-- bare false would read as "an ancestor is disabled" — the one answer that IS a
-- legitimate false:
--   * an id that is not a positive integer,
--   * a type there is no such family for,
--   * a well-formed id no item of that type carries.
function isAncestorsActive(id, itemType)
    id = __mudlet_check_number(id, "isAncestorsActive", 1, "item ID")
    itemType = __mudlet_check_string(itemType, "isAncestorsActive", 2, "item type")
    if id < 1 or id ~= math.floor(id) then
        return nil, "isAncestorsActive: item ID as " .. tostring(id)
            .. " does not seem to be parseable as a positive integer"
    end
    if not __isKnownItemType(itemType) then
        return nil, __mudlet_bad_item_type(itemType)
    end
    local raw = __isAncestorsActive(id, itemType)
    if raw == nil then
        return nil, "isAncestorsActive: " .. tostring(itemType) .. " item ID " .. tostring(id) .. " does not exist"
    end
    return raw
end

-- Mudlet `getProfileStats()`. Rebuild the nested counts table off the JS object
-- so the Lua side always sees a clean, fully-populated structure.
function getProfileStats()
    local r = __getProfileStats() or {}
    local function fam(t)
        t = t or {}
        return { total = t.total or 0, temp = t.temp or 0, active = t.active or 0 }
    end
    local triggers = fam(r.triggers)
    local pat = (r.triggers and r.triggers.patterns) or {}
    triggers.patterns = { total = pat.total or 0, active = pat.active or 0 }
    -- Desktop's report on its parallel regex prescan (TriggerMatchPool). A
    -- page matches on its one thread, so the pool has no workers and never
    -- takes a line: the report is there, as desktop's always is, and reads as
    -- a pool that has had nothing to judge.
    triggers.matchPool = {
        threads = 0, pooledLines = 0, sampledLines = 0,
        pooledMicroseconds = 0, sampledMicroseconds = 0, savedMilliseconds = 0,
        verdict = "not enough data",
    }
    local gifs = r.gifs or {}
    return {
        triggers = triggers,
        aliases = fam(r.aliases),
        timers = fam(r.timers),
        keys = fam(r.keys),
        scripts = fam(r.scripts),
        gifs = { total = gifs.total or 0, active = gifs.active or 0 },
    }
end

-- Mudlet registerMapInfo(label, function). The callback runs every time the
-- map widget repaints; its multi-return (text, isBold, isItalic, r, g, b)
-- becomes the rendered line. New contributors land disabled — caller must
-- enableMapInfo() to show them. Re-registering the same label replaces the
-- callback (JS frees the prior __mudlet_cb slot).
do
    local _raw = __mudlet_registerMapInfo
    function registerMapInfo(label, fn)
        local name = __mudlet_str(label)
        if name == nil or name == '' then
            error("registerMapInfo: bad argument #1 type (non-empty string expected, got " .. type(label) .. ")", 2)
        end
        label = name
        if type(fn) ~= 'function' then
            error("registerMapInfo: bad argument #2 type (function expected, got " .. type(fn) .. ")", 2)
        end
        return _raw(label, __mudlet_register_cb(fn))
    end
end

-- Mudlet getMapSelection() → { rooms = {roomIDs}, center = roomID }, or {}
-- when nothing is selected. JS hands
-- the rooms array over 0-indexed (wasmoon convention); rebuild as a 1-indexed
-- Lua sequence so ipairs() / # work the way scripts expect. `center` is null
-- in JS when nothing is selected — surface that as nil on the Lua side.
function getMapSelection()
    local raw = __getMapSelection()
    if type(raw) == 'string' then return nil, raw end
    local rooms = {}
    if type(raw) == 'table' and type(raw.rooms) == 'table' then
        local src = raw.rooms
        local i = 0
        while src[i] ~= nil do
            rooms[#rooms + 1] = src[i]
            i = i + 1
        end
        if #rooms == 0 then
            for _, v in ipairs(src) do rooms[#rooms + 1] = v end
        end
    end
    -- Nothing selected is an empty table, as desktop answers — not one with
    -- an empty `rooms` list in it.
    if #rooms == 0 then return {} end
    local center = nil
    if type(raw) == 'table' and raw.center ~= nil then center = raw.center end
    return { rooms = rooms, center = center }
end

-- Mudlet clearMapSelection() → whether there was a selection to clear, or
-- (nil, errMsg) before a mapper has been made.
function clearMapSelection()
    local r = __clearMapSelection()
    if type(r) == 'string' then return nil, r end
    return r
end

-- Mudlet killMapInfo / enableMapInfo / disableMapInfo. Each returns true on
-- success or (false, errMsg) when the label isn't registered.
function killMapInfo(label)
    if __killMapInfo(label) then return true end
    return nil, "killMapInfo: could not find map info called '" .. tostring(label) .. "'"
end
function enableMapInfo(label)
    if __enableMapInfo(label) then return true end
    return nil, "enableMapInfo: could not find map info called '" .. tostring(label) .. "'"
end
function disableMapInfo(label)
    if __disableMapInfo(label) then return true end
    return nil, "disableMapInfo: could not find map info called '" .. tostring(label) .. "'"
end

-- JS-readable result slots for a single registerMapInfo callback invocation.
-- The MapPanel re-evaluator drives one dispatch per enabled contributor and
-- reads these globals immediately after each call — Lua coroutines share
-- globals, so the chunk run inside runChunk writes to the same _G we read.
__mudlet_mapinfo_text = nil
__mudlet_mapinfo_bold = false
__mudlet_mapinfo_italic = false
__mudlet_mapinfo_r = nil
__mudlet_mapinfo_g = nil
__mudlet_mapinfo_b = nil
function __mudlet_dispatch_mapinfo(id, roomId, selectionSize, areaId, displayedAreaId)
    __mudlet_mapinfo_text = nil
    __mudlet_mapinfo_bold = false
    __mudlet_mapinfo_italic = false
    __mudlet_mapinfo_r = nil
    __mudlet_mapinfo_g = nil
    __mudlet_mapinfo_b = nil
    local fn = __mudlet_cb[id]
    if type(fn) ~= 'function' then return end
    local ok, text, isBold, isItalic, r, g, b = pcall(fn, roomId, selectionSize, areaId, displayedAreaId)
    if not ok then
        if type(showHandlerError) == 'function' then
            showHandlerError("registerMapInfo callback", tostring(text))
        end
        return
    end
    if text == nil or text == '' then return end
    __mudlet_mapinfo_text = tostring(text)
    __mudlet_mapinfo_bold = isBold == true
    __mudlet_mapinfo_italic = isItalic == true
    if type(r) == 'number' then __mudlet_mapinfo_r = r end
    if type(g) == 'number' then __mudlet_mapinfo_g = g end
    if type(b) == 'number' then __mudlet_mapinfo_b = b end
end

-- ── Window state getters ───────────────────────────────────────────────────
-- All three mirror Mudlet: a missing name argument is a hard error (so a typo
-- surfaces immediately rather than silently reporting "not found"), while a
-- name that simply doesn't resolve returns the (nil, errMsg) pair. "main" is
-- excluded for geometry/visibility exactly as moveWindow/resizeWindow exclude
-- it — there is no dock widget behind it to measure.

-- The main window answers to two names: "main" and the empty string, which is
-- what Mudlet's own window-name argument resolves to when a script leaves it
-- out of a call that still passes something. Neither is a window in the
-- registry, so both getters below have to recognise them before the lookup.
local function __mudlet_is_main_window(name)
    return name == 'main' or name == ''
end

-- Mudlet getWindowGeometry(name) → x, y, width, height.
function getWindowGeometry(name)
    if name == nil then
        error('getWindowGeometry: bad argument #1 type (window name as string expected, got nil!)', 2)
    end
    if __mudlet_is_main_window(name) then
        local w, h = getMainWindowSize()
        return 0, 0, w, h
    end
    local g = __getWindowGeometry(name)
    if g == nil then
        return nil, 'getWindowGeometry: window "' .. tostring(name) .. '" not found'
    end
    return g.x, g.y, g.width, g.height
end

-- Mudlet windowVisible(name) → bool. Effective visibility: false when the
-- window itself is hidden OR any ancestor is.
function windowVisible(name)
    if name == nil then
        error('windowVisible: bad argument #1 type (window name as string expected, got nil!)', 2)
    end
    -- The main window is always visible: there is no way to hide it, and it is
    -- the one every other window's visibility is measured against.
    if __mudlet_is_main_window(name) then return true end
    local v = __windowVisible(name)
    if v == nil then
        return nil, 'windowVisible: window "' .. tostring(name) .. '" not found'
    end
    return v.visible
end

-- Mudlet getLabelText(name) → text set via echo()/setLabelText. A name that is
-- not a label (a miniconsole, say) is an error case, not an empty string.
function getLabelText(name)
    if name == nil then
        error('getLabelText: bad argument #1 type (label name as string expected, got nil!)', 2)
    end
    local t = __getLabelText(name)
    if t == nil then
        return nil, 'label "' .. tostring(name) .. '" not found'
    end
    return t
end

-- Mudlet getCollisionLocationsInArea(areaID) — coordinates in the area shared
-- by more than one room, as a 1-indexed list of {x, y, z}. JS hands both levels
-- over 0-indexed (wasmoon convention) and nil for an unknown area.
function getCollisionLocationsInArea(areaID)
    local res = __getCollisionLocationsInArea(areaID)
    if res == nil then
        return nil, "getCollisionLocationsInArea: areaID " .. tostring(areaID) .. " not found"
    end
    local out, i = {}, 0
    while res[i] ~= nil do
        local c = res[i]
        out[i + 1] = { c[0], c[1], c[2] }
        i = i + 1
    end
    return out
end

-- JS-readable result slots for one setExitWeightFilter callback invocation.
-- findPath dispatches once per candidate exit and reads these immediately.
-- Return-value handling mirrors Mudlet's applyExitWeightFilter: boolean false
-- or the string "block" (case-insensitive) blocks the exit, a number is a
-- weight override clamped to [1, 2^31-1], and nil / true / anything else is
-- ignored. A callback that errors is treated as "no opinion" so a broken
-- filter degrades to plain pathfinding instead of breaking every route.
__mudlet_ewf_blocked = false
__mudlet_ewf_weight = nil
__mudlet_ewf_cmd = nil
function __mudlet_dispatch_exit_weight_filter(id, roomId, exitCommand)
    __mudlet_ewf_blocked = false
    __mudlet_ewf_weight = nil
    local fn = __mudlet_cb[id]
    if type(fn) ~= 'function' then return end
    local ok, verdict = pcall(fn, roomId, exitCommand)
    if not ok then
        if type(showHandlerError) == 'function' then
            showHandlerError("setExitWeightFilter callback", tostring(verdict))
        end
        return
    end
    if verdict == false then
        __mudlet_ewf_blocked = true
    elseif type(verdict) == 'number' then
        local w = verdict
        if w < 1 then w = 1 elseif w > 2147483647 then w = 2147483647 end
        __mudlet_ewf_weight = math.floor(w + 0.5)
    elseif type(verdict) == 'string' and verdict:lower() == 'block' then
        __mudlet_ewf_blocked = true
    end
end

-- Mudlet `setExitWeightFilter(fn)` / `setExitWeightFilter(nil)`. Stores the
-- callback in the shared registry and hands JS only its id (wasmoon function
-- proxies must never be held on the JS side). Passing nil clears the filter.
function setExitWeightFilter(fn)
    if fn == nil then
        __setExitWeightFilter(0)
        return true
    end
    if type(fn) ~= 'function' then
        error('setExitWeightFilter: bad argument #1 type (callback as function expected, got '
            .. type(fn) .. '!)', 2)
    end
    __setExitWeightFilter(__mudlet_register_cb(fn))
    return true
end

-- Mudlet `stopMusic([{name=..., key=..., tag=..., fadeout=...}])`.
-- With no filters, stops every music track. fadeout (ms) overrides the
-- per-track fadeout for this stop call.
-- Either form, as with stopSounds — but the music stop's ordered tail is
-- (name, key, tag [, fadeaway [, fadeout]]), with no priority: a music track
-- has no priority to match on.
function stopMusic(opts, key, tag, fadeaway, fadeout)
    if type(opts) == 'table' then
        __mudlet_check_media_table(opts, "stopMusic")
        __stopMusic(opts)
        return true
    end
    __mudlet_check_media_filter_args("stopMusic", opts, key, tag, fadeaway, fadeout)
    if fadeout ~= nil and fadeout < 0 then
        error("stopMusic: bad argument range for fadeout, got " .. tostring(fadeout) .. "!", 2)
    end
    __stopMusic({ name = opts, key = key, tag = tag, fadeaway = fadeaway, fadeout = fadeout })
    return true
end

-- ── Text-to-speech array / nil-returning wrappers ──────────────────────────
-- The simple tts* functions (ttsSpeak, ttsQueue, ttsSetRate, ...) are plain JS
-- globals. The three below need re-shaping: wasmoon pushes JS arrays 0-indexed,
-- so the list returns are walked into a 1-based Lua table, and ttsGetCurrentLine
-- maps its `false` (not speaking) sentinel to Mudlet's (nil, reason) tuple.

local function __tts_to_list(raw)
    local out = {}
    if type(raw) == 'table' then
        local i = 0
        while raw[i] ~= nil do
            out[#out + 1] = raw[i]
            i = i + 1
        end
        if #out == 0 then
            for _, v in ipairs(raw) do out[#out + 1] = v end
        end
    end
    return out
end

-- Mudlet ttsGetVoices() → 1-based table of available voice names.
function ttsGetVoices()
    return __tts_to_list(__ttsGetVoices())
end

-- Mudlet ttsGetQueue([index]) → with an index, the queued text at that 1-based
-- position (or false when out of bounds); without one, the whole queue as a
-- 1-based table.
function ttsGetQueue(index)
    if index ~= nil then
        return __ttsGetQueue(index)
    end
    return __tts_to_list(__ttsGetQueue())
end

-- Mudlet validates the TTS arguments itself and distinguishes two failure kinds:
-- a wrongly *typed* argument is a script bug and raises, while text that is
-- merely empty is a no-op that reports back as (nil, reason). Keeping both here
-- rather than in the JS bindings means the messages read the same as the rest of
-- the Lua API surface.
--
-- "Wrongly typed" is judged the way Mudlet's getVerified* helpers judge it:
-- lua_isnumber and lua_isstring, both of which let Lua's own coercions through.
-- A numeric string is a number argument (`ttsSetRate("0.3")` sets the rate) and
-- a number is a string one, so the check hands back the coerced value for the
-- caller to use in place of the raw one.
local function __tts_check(who, argN, value, expected)
    local coerced
    if expected == "number" then
        coerced = __mudlet_num(value)
    elseif expected == "string" then
        coerced = __mudlet_str(value)
    elseif type(value) == expected then
        coerced = value
    end
    if coerced == nil then
        error(who .. ": bad argument #" .. argN .. " type ("
            .. expected .. " expected, got " .. type(value) .. "!)")
    end
    return coerced
end

-- Mudlet ttsSpeak(text) / ttsQueue(text[, index]) → speak now / append to the
-- queue. Whitespace-only text is skipped rather than spoken: an empty utterance
-- would still occupy the engine and delay everything queued behind it.
local function __tts_say(who, raw, text, index)
    text = __tts_check(who, 1, text, "string")
    -- The engine is handed the text with its angle brackets (and their
    -- &lt;/&gt; spellings) dropped (TtsManager's sanitize), so text that is
    -- nothing but those would reach it empty and stall the queue (#4688).
    if text:gsub("&lt;", ""):gsub("&gt;", ""):gsub("[<>]", ""):match("^%s*$") then
        return nil, who .. ": skipped empty text to speak (TTS)"
    end
    if index ~= nil then
        index = __tts_check(who, 2, index, "number")
        return raw(text, index)
    end
    return raw(text)
end

function ttsSpeak(text) return __tts_say("ttsSpeak", __ttsSpeak, text) end
function ttsQueue(text, index) return __tts_say("ttsQueue", __ttsQueue, text, index) end

-- Mudlet ttsClearQueue([index]) → drop one queued line, or the whole queue. An
-- out-of-range index removes nothing and says so, rather than silently doing
-- what "clear everything" would have done.
function ttsClearQueue(index)
    if index == nil then return __ttsClearQueue() end
    index = __tts_check("ttsClearQueue", 1, index, "number")
    if __ttsClearQueue(index) == false then
        return nil, "index " .. index .. " out of bounds for queue size "
            .. #__tts_to_list(__ttsGetQueue())
    end
    return true
end

function ttsSetVoiceByName(name)
    name = __tts_check("ttsSetVoiceByName", 1, name, "string")
    return __ttsSetVoiceByName(name)
end

function ttsSetVoiceByIndex(index)
    index = __tts_check("ttsSetVoiceByIndex", 1, index, "number")
    return __ttsSetVoiceByIndex(index)
end

-- Mudlet ttsSetRate/ttsSetPitch/ttsSetVolume → true. A value out of range is
-- clamped, but NaN compares false against both bounds and so would slip through
-- the clamp: desktop refuses it with (nil, message) and leaves the setting, and
-- the engine, alone.
local function __tts_set(who, what, low, high, raw, value)
    value = __tts_check(who, 1, value, "number")
    if value ~= value then
        return nil, string.format("%s: bad argument #1 value (%s as a number from %.1f to %.1f expected, got nan)",
            who, what, low, high)
    end
    raw(value)
    return true
end

function ttsSetRate(rate) return __tts_set("ttsSetRate", "rate", -1, 1, __ttsSetRate, rate) end
function ttsSetPitch(pitch) return __tts_set("ttsSetPitch", "pitch", -1, 1, __ttsSetPitch, pitch) end
function ttsSetVolume(volume) return __tts_set("ttsSetVolume", "volume", 0, 1, __ttsSetVolume, volume) end

-- Mudlet ttsGetCurrentLine() → the text being spoken, or (nil, reason) when the
-- engine is idle or errored.
function ttsGetCurrentLine()
    local line = __ttsGetCurrentLine()
    if line == false then
        return nil, "not speaking any text"
    end
    return line
end

-- Mudlet's `mapInfoColor` config key is the map-info widget *background* colour
-- (an {r, g, b[, a]} table, alpha defaulting to 255). wasmoon can't reliably
-- hand a Lua table proxy to JS, so marshal it across the boundary as a plain
-- "r,g,b,a" string: flatten the table on the way in, rebuild it on the way out.
-- These wrappers run before Other.lua re-wraps setConfig/getConfig (Bridge loads
-- first), so its table-form / no-arg-dump paths funnel single keys through here.
--
-- The same block carries getConfig/setConfig's argument contract. Mudlet reads
-- the key with getVerifiedString and each value with the getVerified* helper for
-- its type, so a missing/empty key and a value of the WRONG TYPE raise, while an
-- unknown key or an out-of-range value are (nil, errMsg) returns. Mudlet Web's JS
-- primitives coerce and answer with a bare boolean, so the shaping lives here;
-- __mudlet_config_kind reports the option's value type (or nil when the key names
-- no option) so the two cases can be told apart before calling through.
do
    local _setConfig = setConfig
    local _getConfig = getConfig

    -- Desktop's refusals are bare, as warnArgumentValue hands them back, and
    -- Other.lua's table form puts the key in front of any that does not
    -- already name it. Its own wording for each, which differs by function.
    local emptyKey = { setConfig = "you must provide key", getConfig = "you must provide a key" }
    local function checkKey(key, funcName)
        if __mudlet_str(key) == nil then
            error(funcName .. ": bad argument #1 type (key as string expected, got "
                .. type(key) .. "!)", 3)
        end
        if key == '' then return emptyKey[funcName] end
        return nil
    end

    -- The shorter IRC key spellings Mudlet Web took first (ScriptingAPI's
    -- CONFIG_KEY_ALIASES), so they are vetted as the keys they stand for.
    local ircKeyAliases = {
        ircHost = "ircHostName", ircPort = "ircHostPort", ircSecure = "ircHostSecure", ircNick = "ircNickName",
    }

    -- QString::number's default form, which desktop quotes a refused number in.
    local function qtNumber(n)
        return string.format("%.6g", n)
    end

    -- Numbers desktop reads with getVerifiedInt, truncated toward zero.
    local function int(n)
        n = tonumber(n)
        return n < 0 and math.ceil(n) or math.floor(n)
    end

    -- Each bounded option's own refusal, with the value as desktop reads it.
    -- The comparisons are inverted so that NaN — false against both bounds —
    -- is refused with the infinities rather than slipping through.
    local outOfRange = {
        mapSymbolFontScaling = function(n)
            if not (n >= 0.5 and n <= 2.0) then
                return "mapSymbolFontScaling " .. qtNumber(n) .. " is out of range, it must be between 0.50 and 2.00"
            end
        end,
        mapRoomSize = function(n)
            n = int(n)
            if not (n >= 1) then return "mapRoomSize must be at least 1, got " .. n end
        end,
        mapExitSize = function(n)
            if not (n >= 1 and n < math.huge) then
                return "mapExitSize must be a number of at least 1, got " .. qtNumber(n)
            end
        end,
        mapRoomBorderSize = function(n)
            if not (n >= 1 and n < math.huge) then
                return "mapRoomBorderSize must be a number of at least 1, got " .. qtNumber(n)
            end
        end,
        mapPlayerRoomOuterDiameter = function(n)
            n = int(n)
            if not (n >= 50 and n <= 200) then
                return "mapPlayerRoomOuterDiameter must be from 50 to 200, got " .. n
            end
        end,
        mapPlayerRoomInnerDiameter = function(n)
            n = int(n)
            if not (n >= 0 and n <= 96) then
                return "mapPlayerRoomInnerDiameter must be from 0 to 96, got " .. n
            end
        end,
        undoServerWrapWidth = function(n)
            n = int(n)
            if not (n >= 20 and n <= 500) then
                return "width " .. n .. " is outside of the supported range of 20 to 500"
            end
        end,
        ircHostPort = function(n)
            n = int(n)
            if not (n >= 1 and n <= 65535) then
                return "invalid port number " .. n .. " given, it must be in range 1 to 65535"
            end
        end,
        editorFontSize = function(n)
            n = int(n)
            if not (n >= 1 and n <= 1000) then
                return "editorFontSize " .. n .. " is out of range, it must be between 1 and 1000"
            end
        end,
        commandLineHistorySaveSize = function(n)
            n = int(n)
            if not (n >= 0 and n <= 1000000) then
                return "commandLineHistorySaveSize " .. n .. " is outside of the supported range of 0 to 1000000"
            end
        end,
    }

    for _, colour in ipairs({ "Background", "Grid", "LowerLevel", "UpperLevel", "PlayerRoomOuter", "PlayerRoomInner" }) do
        outOfRange["map" .. colour .. "Alpha"] = function(n)
            n = int(n)
            if not (n >= 0 and n <= 255) then
                return "alpha value " .. n .. " needs to be between 0-255"
            end
        end
    end

    function setConfig(key, value)
        local keyErr = checkKey(key, "setConfig")
        if keyErr then return nil, keyErr end
        local kind = __mudlet_config_kind(key)
        -- getConfig()-only keys are as unknown to desktop's setConfig as any other
        if kind == nil or kind == 'readonly' then
            return nil, "'" .. key .. "' isn't a valid configuration option"
        end
        if kind == 'bool' and type(value) ~= 'boolean' then
            error("setConfig: bad argument #2 type (value as boolean expected, got "
                .. type(value) .. "!)", 2)
        end
        if kind == 'num' and tonumber(value) == nil then
            error("setConfig: bad argument #2 type (value as number expected, got "
                .. type(value) .. "!)", 2)
        end
        -- A bounded option refuses out-of-range values by NAME rather than
        -- through the generic "not a valid value" below, because the bounds are
        -- the useful half of the answer. The comparison is inverted so that NaN
        -- — which is false against both bounds, and would blank every room
        -- symbol if it got through — lands here with the infinities.
        if kind == 'num' then
            local n = tonumber(value)
            local check = outOfRange[ircKeyAliases[key] or key]
            local refusal = check and check(n)
            if refusal then return nil, refusal end
            local range = __mudlet_config_range(key)
            if range ~= nil and not (n >= range[0] and n <= range[1]) then
                return nil, qtNumber(n) .. " is out of range for '"
                    .. key .. "' (" .. tostring(range[0]) .. " to " .. tostring(range[1]) .. ")"
            end
        end
        -- TIrcClient's writers refuse a value its readers would replace or
        -- skip, or that could not go on an IRC line, rather than store it.
        local ircProblem = __mudlet_irc_config_problem(ircKeyAliases[key] or key, value)
        if ircProblem then return nil, ircProblem end
        -- Mudlet reads every string option with getVerifiedString, which raises
        -- on a non-string; an out-of-range *string* is the (nil, errMsg) case
        -- below. Keys taking more than one type report kind 'any' and vet
        -- themselves.
        if kind == 'str' and __mudlet_str(value) == nil then
            error("setConfig: bad argument #2 type (value as string expected, got "
                .. type(value) .. "!)", 2)
        end
        -- A colour is #rrggbb and nothing else, and reads back in lower case
        if __mudlet_config_is_color(key) then
            value = __mudlet_str(value)
            if not value:find("^#%x%x%x%x%x%x$") then
                return nil, key .. " must be a colour as #rrggbb, got '" .. value .. "'"
            end
            value = value:lower()
        end
        -- The server encoding is setServerEncoding()'s, refusal and all
        if key == "serverEncoding" then
            return setServerEncoding(value)
        end
        -- Mudlet vets the colour component by component, naming the first one
        -- that is missing or out of range; a non-table is a refusal rather
        -- than a raise. Components are truncated to integers, as its
        -- static_cast<int> does.
        -- showSentText takes a boolean (the old on/off form) or one of its mode
        -- names; anything else is not a mode at all, and is refused as such
        -- rather than as a mode it does not have.
        if key == "showSentText" and type(value) ~= 'boolean' and __mudlet_str(value) == nil then
            return nil, "showSentText must be a boolean or a string, got " .. type(value)
        end
        if key == "mapInfoColor" then
            if type(value) ~= "table" then
                return nil, "mapInfoColor requires a table {r, g, b} or {r, g, b, a}"
            end
            local channels = {}
            for i, name in ipairs({"red", "green", "blue"}) do
                local n = tonumber(value[i])
                if n == nil then
                    return nil, "mapInfoColor table must have " .. name .. " component at index " .. i
                end
                n = n < 0 and math.ceil(n) or math.floor(n)
                if n < 0 or n > 255 then
                    return nil, name .. " value " .. n .. " needs to be between 0-255"
                end
                channels[i] = n
            end
            local a = tonumber(value[4])
            if a == nil then
                a = 255
            else
                a = a < 0 and math.ceil(a) or math.floor(a)
                if a < 0 or a > 255 then
                    return nil, "alpha value " .. a .. " needs to be between 0-255"
                end
            end
            value = string.format("%d,%d,%d,%d", channels[1], channels[2], channels[3], a)
        end
        if (key == "mapSymbolFont" or key == "editorFont") and not tostring(value):find("%S") then
            return nil, key .. " must not be empty"
        end
        local ok = _setConfig(key, value)
        if ok == false and (key == "mapSymbolFont" or key == "editorFont") then
            return nil, "font '" .. tostring(value) .. "' is not available"
        end
        if ok == false then
            -- The accepted set rides along when the option has one. It is the
            -- only place a script author is told what the option takes — there
            -- is no getter for it — so a refusal that names the rejected value
            -- and nothing else takes the documentation away with it.
            local raw = __mudlet_config_values(key)
            if raw then
                -- 0-indexed on the way over, as every wasmoon array is.
                local accepted = {}
                local i = 0
                while raw[i] ~= nil do accepted[#accepted + 1] = raw[i] i = i + 1 end
                if #accepted > 0 then
                    return nil, __mudlet_must_be_one_of(key, accepted, value)
                end
            end
            return nil, "setConfig: '" .. tostring(value) .. "' is not a valid value for '" .. key .. "'"
        end
        -- An experiment refuses with a message of its own (the name is not one
        -- this build knows), which has to reach the caller intact.
        if type(ok) == 'string' and key:find('^experiment%.') then return nil, ok end
        -- A string answer is the option TAKEN, with something the caller should
        -- know riding along — a symbol font that cannot draw a symbol the map
        -- already uses, for one. The warning travels beside the true rather than
        -- replacing it, because a script has nowhere else to hear it from.
        if type(ok) == 'string' then return true, ok end
        return ok
    end

    function getConfig(key, useStringFormat)
        local keyErr = checkKey(key, "getConfig")
        if keyErr then return nil, keyErr end
        local v = _getConfig(key, useStringFormat and true or false)
        if v == nil then
            -- "<group>.active" answers nil when no experiment in that group is
            -- on, which is an answer rather than a missing key — the only read
            -- in the API whose nil means something.
            if key:find('^experiment%.') and key:find('%.active$') then return nil end
            return nil, "getConfig: '" .. key .. "' isn't a valid configuration option"
        end
        -- Arrays cross the wasmoon boundary 0-indexed; a Lua caller walks them
        -- with ipairs, which starts at 1 and would see an empty list.
        if key == "experiment.list" and type(v) == "table" then
            local list, i = {}, 0
            while v[i] ~= nil do list[#list + 1] = v[i] i = i + 1 end
            return list
        end
        if key == "mapInfoColor" and type(v) == "string" then
            local r, g, b, a = v:match("^(%d+),(%d+),(%d+),(%d+)$")
            if r then
                return { tonumber(r), tonumber(g), tonumber(b), tonumber(a) }
            end
        end
        return v
    end
end

-- ── MMCP (MudMaster Chat Protocol) ─────────────────────────────────────────
-- MMCP is peer-to-peer chat over direct TCP between clients: a client both
-- listens on a port and dials other clients (mmcp.startServer / mmcp.call). A
-- browser tab can't open raw or listening TCP sockets, nor do peer-to-peer
-- networking, so MMCP has no implementation here — same constraint as the IRC
-- client. The mmcp.* table is still bound as warning-emitting no-op stubs so an
-- imported Mudlet package that references it on load doesn't crash with
-- "attempt to index a nil value". Each entry warns once and returns the
-- documented-shape default (false for actions, "" / {} for value getters).
-- mudlet.supports.mmcp is set false (in Other.lua) so feature-detecting scripts
-- skip MMCP gracefully.
-- Because no peer can ever connect here, "no connected clients" / "no client by
-- that name or id" are simply the true state of this client's (empty) peer list
-- — the same answers Mudlet gives before anyone has connected. So rather than
-- silently returning false, each entry reports that state in Mudlet's shape
-- (MMCPServer.cpp), which is what scripts branch on. Argument validation still
-- runs first, so a caller's own mistakes surface identically to Mudlet.
do
    local NO_CLIENTS = "no connected clients"
    local NO_SUCH = "no client by that name or id"
    local warned = false
    local function warnOnce(name)
        if not warned then
            warned = true
            print("[mudlet] mmcp." .. name ..
                " is not available in this client (no peer-to-peer TCP in the browser);"
                .. " MMCP calls report an empty peer list.")
        end
    end
    -- Every peer-directed call needs at least a target/message argument; Mudlet
    -- raises on a missing one before consulting the (empty) client list.
    local function requireArgs(name, count, ...)
        for i = 1, count do
            local v = select(i, ...)
            if __mudlet_str(v) == nil then
                error("mmcp." .. name .. ": bad argument #" .. i
                    .. " type (string expected, got " .. type(v) .. "!)", 3)
            end
        end
    end
    -- Reports the empty-peer-list state: `reason` is NO_CLIENTS for the
    -- broadcast calls and NO_SUCH for the ones that name a specific peer.
    local function noPeers(name, argc, reason)
        return function(...)
            warnOnce(name)
            requireArgs(name, argc, ...)
            return nil, reason
        end
    end
    mmcp = {
        -- Broadcast / list-wide: there is nobody to send to.
        chatAll           = noPeers("chatAll", 1, NO_CLIENTS),
        emoteAll          = noPeers("emoteAll", 1, NO_CLIENTS),
        chatGroup         = noPeers("chatGroup", 2, NO_CLIENTS),
        getClientFlags    = noPeers("getClientFlags", 1, NO_CLIENTS),
        sendSideChannel   = noPeers("sendSideChannel", 2, NO_CLIENTS),
        -- Peer-directed: no client answers to any name or id.
        chatTo            = noPeers("chatTo", 2, NO_SUCH),
        ping              = noPeers("ping", 1, NO_SUCH),
        setPrivate        = noPeers("setPrivate", 1, NO_SUCH),
        serve             = noPeers("serve", 1, NO_SUCH),
        snoop             = noPeers("snoop", 1, NO_SUCH),
        allowSnoop        = noPeers("allowSnoop", 1, NO_SUCH),
        setGroup          = noPeers("setGroup", 2, NO_SUCH),
        disconnect        = noPeers("disconnect", 1, NO_SUCH),
        ignore            = noPeers("ignore", 1, NO_SUCH),
        -- accept / deny / setDoNotDisturb / startServer / stopServer / request
        -- / peek are deliberately absent: their registration is commented out in
        -- Mudlet's TLuaInterpreter.cpp ("Tagging for possible 4.21.1 inclusion"),
        -- so mmcp.accept is nil there too. Stubbing them would be worse than
        -- leaving the gap — a package that feature-detects mmcp.accept would
        -- take a branch real Mudlet never offers it.
        -- An empty peer list is reported as nil, not an empty table.
        getClientList     = function() warnOnce("getClientList") return nil end,
        -- Mudlet prints its client table whether or not anyone is in it, as a
        -- sysMMCPChatMessage from "System" (MMCPServer::clientList): here that
        -- is always the header, no rows, and the flag legend.
        displayClientList = function()
            warnOnce("displayClientList")
            raiseEvent("sysMMCPChatMessage", "System", table.concat({
                "     Name                 Address              Port  Group           Flags   ChatClient",
                "     ==================== ==================== ===== =============== ======= ================",
                "",
                "Flags:  A - Allow Commands, F - Firewall, I - Ignore,  P - Private,   n - Allow Snooping",
                "        N - Being Snooped,  r - Requestor, S - Serving, T - Allows File Transfers",
            }, "\n"))
            return true
        end,
        -- Dialling out: validate the host/port exactly as Mudlet does, then
        -- report that the connection didn't happen.
        call = function(host, port)
            warnOnce("call")
            requireArgs("call", 1, host)
            if port ~= nil then
                local num = __mudlet_int(port)
                if num == nil then
                    error("mmcp.call: bad argument #2 type (port number as number is optional, got "
                        .. type(port) .. "!)", 2)
                end
                port = num
                if port < 1 or port > 65535 then
                    return nil, "mmcp.call: invalid port number " .. tostring(port)
                        .. " given, if supplied it must be in range 1 to 65535"
                end
            end
            return nil, "mmcp.call: unable to connect, MMCP is not available in this client"
        end,
        -- The local chat name is real local state, so it round-trips; only the
        -- character restrictions are enforced.
        chatName = function(name)
            if name == nil then return __mudlet_mmcp_chat_name end
            requireArgs("chatName", 1, name)
            if name:find("~", 1, true) or name:find(",", 1, true) then
                return nil, "mmcp.chatName: invalid chat name: tilde (~) and comma (,) are not allowed"
            end
            -- An empty name would go out in the handshake and in front of every
            -- message, so it puts the default back instead.
            __mudlet_mmcp_chat_name = name ~= "" and name or __MUDLET_MMCP_DEFAULT_CHAT_NAME
            return true
        end,
    }
end
-- Local chat name backing mmcp.chatName. Never empty: a profile that has had
-- no name typed into its preferences chats under the default.
__MUDLET_MMCP_DEFAULT_CHAT_NAME = "Mudlet"
__mudlet_mmcp_chat_name = __MUDLET_MMCP_DEFAULT_CHAT_NAME

-- ── Reading a package's config.lua ─────────────────────────────────────────
-- A manifest is a Lua chunk, and Mudlet reads it by RUNNING it in a fresh
-- lua_State of its own (Host::getPackageConfig), sandboxed by
-- Host::setupSandboxedLuaState: the base, table, string and math libraries,
-- minus everything that reaches outside the state — dofile/loadfile/load/
-- loadstring, require/module/package, io/os/debug, getfenv/setfenv,
-- collectgarbage and the raw* accessors. A config.lua that reaches for `os`
-- raises and the whole manifest above the offending line goes with it. That is
-- a contract packages are written against, and guessing at it with a pattern
-- match reads manifests Mudlet throws away.
--
-- The chunk's function environment stands in for that separate state. It is a
-- table of its own with its own `_G`, and the libraries are copies, so a
-- manifest that rewrites `string.format` or leaves a metatable on its globals
-- (the trickyconfig fixture does both kinds of thing) changes nothing the
-- profile's own scripts see.
--
-- The manifest is collected with next(), never through indexing: desktop reads
-- it back with lua_rawget/lua_next outside the protected call, because a
-- metatable the script left on its globals would raise there. Only string keys
-- holding strings or numbers are kept (lua_isstring), and `_VERSION` is dropped
-- as desktop drops it — a number-named global is not a detail.
-- The answer crosses as JSON in a global rather than as a table: a Lua table
-- read back through the wasmoon proxy is fragile to iterate, and a manifest is
-- a handful of short strings, so the encoding costs nothing.
do
    local function copyOf(library)
        local copy = {}
        for k, v in next, library do copy[k] = v end
        return copy
    end

    local function sandbox()
        local env = {}
        for _, name in ipairs({
            "assert", "error", "ipairs", "next", "pairs", "pcall", "select",
            "setmetatable", "getmetatable", "tonumber", "tostring", "type",
            "unpack", "xpcall", "gcinfo", "newproxy",
        }) do
            env[name] = _G[name]
        end
        -- desktop's print writes to the process's stdout, which no player sees
        env.print = function() end
        env.table = copyOf(table)
        env.string = copyOf(string)
        env.math = copyOf(math)
        env._VERSION = _VERSION
        env._G = env
        return env
    end

    function __mudlet_read_package_config(src)
        __mudlet_cfg_ok, __mudlet_cfg_reason, __mudlet_cfg_info = false, '', '{}'
        local chunk, syntaxError = loadstring(tostring(src or ''), 'config.lua')
        if not chunk then
            __mudlet_cfg_reason = tostring(syntaxError)
            return
        end
        local env = sandbox()
        setfenv(chunk, env)
        -- A manifest that never finishes would hang the page, so it runs on a
        -- thread of its own under the instruction budget desktop gives it (a
        -- real one is a few assignments). Once spent, every instruction
        -- raises, so a pcall() in the manifest cannot swallow it.
        local rawSethook = debug.getregistry()['mudlet.rawSethook']
        local co = coroutine.create(chunk)
        local function outOfTime()
            rawSethook(co, outOfTime, '', 1)
            error('it ran for too long and was stopped', 2)
        end
        rawSethook(co, outOfTime, '', 10000000)
        local ok, runtimeError = coroutine.resume(co)
        if ok and coroutine.status(co) ~= 'dead' then
            ok, runtimeError = false, 'it yielded rather than finishing'
        end
        if not ok then
            __mudlet_cfg_reason = tostring(runtimeError)
            return
        end
        local info = {}
        for key, value in next, env do
            local t = type(value)
            -- A boolean as desktop keeps it, so mobile = true declares as mobile = [[true]] does
            if type(key) == 'string' and key ~= '_VERSION' and (t == 'string' or t == 'number' or t == 'boolean') then
                info[key] = tostring(value)
            end
        end
        __mudlet_cfg_ok = true
        __mudlet_cfg_info = yajl.to_string(info)
    end
end

-- ── JSON map import/export ─────────────────────────────────────────────────
-- Mudlet reads the destination with getVerifiedString, so a path of the wrong
-- TYPE raises where a path that merely cannot be used is a (nil, why) return.
-- Only the type check needs Lua; the reasons come from the binding, which is
-- what knows whether the file was missing, unparseable, or not a map.
function saveJsonMap(location)
    -- Desktop needs a mapper showing the map (Host::mapOpen) before anything else.
    if not __mudlet_mapper_open() then return nil, "no map present or loaded" end
    -- Left out altogether, it saves into the profile's map folder.
    if location ~= nil and __mudlet_str(location) == nil then
        error("saveJsonMap: bad argument #1 type (destination as string expected, got "
            .. type(location) .. "!)", 2)
    end
    local err = __saveJsonMap(location)
    if err then return nil, err end
    return true
end

function loadJsonMap(location)
    if not __mudlet_mapper_open() then return nil, "no map present or loaded" end
    if location ~= nil and __mudlet_str(location) == nil then
        error("loadJsonMap: bad argument #1 type (path as string expected, got "
            .. type(location) .. "!)", 2)
    end
    local err = __loadJsonMap(location or "")
    if err then return nil, err end
    return true
end

-- ── Addon commands (addCommand and friends) ────────────────────────────────
-- The argument contract sits here rather than in JS because every refusal names
-- the LUA type of what it was handed — "surfaces has to be a list of surface
-- names and this one holds a boolean" — and a value's Lua type is exactly what
-- does not survive the trip across wasmoon. Everything needing state or real
-- parsing (ids, the key sequence, who holds a key, what the pulse takes) is on
-- the other side, in bindings/commands.ts.
do
    -- Leaving a field out and giving it the wrong type are different mistakes:
    -- the first asks for nothing, the second asks for something and is ignored.
    -- menuPath is the one that bites, because a path reads as a list and the
    -- sibling surfaces field really does take one, so menuPath = {"a","b"} is
    -- easy to write and used to place the command at the top of the menu
    -- without a word. Numbers are left to the parser on purpose: Lua 5.1 says a
    -- number IS a string, so shortcut = 12345 reaches the sequence reader and is
    -- refused for what it actually is rather than as a type mistake.
    local function stringField(t, field)
        local value = t[field]
        if value == nil then return "" end
        local s = __mudlet_str(value)
        if s == nil then
            return nil, field .. " has to be a string and this one is a " .. type(value)
        end
        return s
    end

    -- surfaces is a list rather than a single word, so a client that grows
    -- another surface takes another entry rather than a new spelling of "both".
    -- A bare string is accepted for the one-surface case.
    local function readSurfaces(value)
        if value == nil then return "both" end
        local wantsMenu, wantsToolbar, named = false, false, false
        local function name(surface)
            named = true
            if surface == "menu" then wantsMenu = true
            elseif surface == "toolbar" then wantsToolbar = true
            else
                return nil, "'" .. surface .. "' is not a surface this client has - use 'menu' or 'toolbar'"
            end
            return true
        end
        if type(value) == "string" then
            local ok, err = name(value)
            if not ok then return nil, err end
        elseif type(value) == "table" then
            for _, entry in pairs(value) do
                -- A list of names, so a keyed table such as {menu = true} is a
                -- mistake worth naming by type: a boolean has no string form,
                -- and quoting it would send the package looking for a surface
                -- named by the empty string.
                if type(entry) ~= "string" then
                    return nil, "surfaces has to be a list of surface names and this one holds a "
                        .. type(entry) .. " - use surfaces = {'menu', 'toolbar'}"
                end
                local ok, err = name(entry)
                if not ok then return nil, err end
            end
            -- An empty list asks for the command to go nowhere, which no package
            -- can have meant — and reading it as "both" would place the command
            -- in the two places it just said it did not want.
            if not named then
                return nil, "surfaces is empty, so there is nowhere to put the command - name 'menu', 'toolbar', or leave surfaces out for both"
            end
        else
            return nil, "surfaces has to be a surface name or a list of them, not a "
                .. type(value) .. " - use 'menu' or 'toolbar'"
        end
        if wantsMenu and wantsToolbar then return "both" end
        if wantsToolbar then return "toolbar" end
        return "menu"
    end

    -- The code that asked for the command, as desktop's addCommand reads it
    -- (packageOfFrame): the nearest frame that is not C — Mudlet Web's own
    -- chunks count as C, as they do for error positions — and whether a main
    -- chunk of the same source calls it with nothing in between. A package's
    -- local function is told from a profile script of the same name by that.
    local function commandCaller()
        local getinfo = __mudlet_stock_getinfo
        local level, info = 2, nil
        repeat
            info = getinfo(level, "S")
            level = level + 1
        until info == nil or info.source ~= "=[C]"
        if info == nil or info.what == "tail" then return nil, false, false end
        local source, isMain, calledFromMain = info.source, info.what == "main", false
        while true do
            local outer = getinfo(level, "S")
            if outer == nil or outer.source ~= source then break end
            if outer.what == "main" then calledFromMain = true break end
            level = level + 1
        end
        return source, isMain, calledFromMain
    end

    -- The Lua half of addCommand; the global itself is the C function in
    -- bindings/commands.ts that hands its arguments on to this.
    function __mudlet_addCommand(request)
        if type(request) ~= "table" then
            return nil, "addCommand needs a table, e.g. addCommand{name = 'Speech', menuPath = 'Speech'}"
        end
        local fields, err = {}, nil
        for _, field in ipairs({"name", "icon", "tooltip", "menuPath", "shortcut"}) do
            fields[field], err = stringField(request, field)
            if err then return nil, err end
        end
        if fields.name == "" then
            return nil, "a command needs a name to show"
        end
        local surfaces, surfaceErr = readSurfaces(request.surfaces)
        if surfaceErr then return nil, surfaceErr end

        local result = __addCommand(fields.name, fields.icon, fields.tooltip,
                                    fields.menuPath, fields.shortcut, surfaces, commandCaller())
        if type(result) == "string" then return nil, result end
        return result
    end

    -- Every setter answers false for an id nobody knows rather than raising:
    -- one sequence covers every command, so an unknown id names nothing at all
    -- rather than something of another kind.
    function removeCommand(id)     return __removeCommand(id) end
    function enableCommand(id)     return __enableCommand(id) end
    function disableCommand(id)    return __disableCommand(id) end
    function setCommandChecked(id, checked) return __setCommandChecked(id, checked) end
    function setCommandIcon(id, icon)       return __setCommandIcon(id, icon) end
    function setCommandTooltip(id, tooltip) return __setCommandTooltip(id, tooltip) end
    function setCommandPinned(id, pinned)   return __setCommandPinned(id, pinned) end

    function setCommandPulse(id, on, colour, altColour, intervalMs)
        local result = __setCommandPulse(id, on, colour, altColour, intervalMs)
        if type(result) == "string" then return nil, result end
        return result
    end

    function getCommands()
        local list, out = __getCommands(), {}
        local i = 0
        while list[i] ~= nil do
            out[#out + 1] = list[i]
            i = i + 1
        end
        return out
    end
end

-- ── Speech to text (stt.*) ─────────────────────────────────────────────────
-- Mudlet's stt.* drives a recogniser on the player's own computer: a native
-- library with a language model from a directory on disk, or on a Mac the
-- system's own, which needs neither. That last shape is the one a browser can
-- have: SttManager.ts runs Web Speech recognition where it can be told to stay
-- on the device. Where it cannot, there is no engine, because the older form
-- sends the microphone's audio to a server.
--
-- So the part of the API that manages a library and its models — getLibraryPath,
-- getPlatformKey (the key an installer downloads a build by), reloadLibrary,
-- unloadLibrary — answers as Mudlet's does with an engine that has no library.
-- Without an engine, everything answers the way STT_spec expects of a machine
-- with none installed: be inert until called, and refuse clearly rather than
-- crash or lie.
--
-- Two kinds of "no" live here and must not be confused, because the spec pins
-- the difference: a script's own mistake (a negative timeout, a sensitivity
-- that does not exist) is returned to the caller and nowhere else, while the
-- engine being missing is also announced on sysSTTError — a package driving the
-- bridge from events alone would otherwise see nothing happen at all and be
-- unable to tell a missing engine from a quiet microphone.
do
    -- Names the LIBRARY as the missing piece, deliberately and as the spec
    -- requires: with no engine loaded there is no backend to choose a model
    -- with, so blaming the models would send the reader looking in the wrong
    -- place however many they already have installed.
    local NO_ENGINE = "the speech recognition library is not available in this client"
    local ENGINE = "Web Speech"

    -- Whether a call has needed the engine yet. Until then none is named, and
    -- none claims to be able to do anything, as on desktop.
    local built = false

    -- Announced as well as returned. Only for engine refusals; see above. Not
    -- from inside a sysSTTError handler: __sttAnnounce says why.
    local function refuse(message)
        __sttAnnounce(message)
        return nil, message
    end

    -- Mudlet's getVerifiedString ends in lua_error(), so a wrong TYPE raises
    -- rather than returning a refusal — and a number is a string to Lua 5.1, so
    -- it reaches the value checks below instead of being caught here.
    local function requireOptionalString(name, value, argn)
        if value == nil then return nil end
        local s = __mudlet_str(value)
        if s == nil then
            error("stt." .. name .. ": bad argument #" .. argn
                .. " type (path as string expected, got " .. type(value) .. "!)", 3)
        end
        return s
    end

    local function capabilities()
        return {
            biasing  = built and __sttCanBias(),
            grammar  = false,
            words    = false,
            sensitivityTuning = false,
            onDevice = built,
        }
    end

    -- Builds the engine if there is one, and answers whether there is.
    local function engine()
        if not __sttAvailable() then return false end
        if not built then
            built = true
            raiseEvent("sysSTTCapabilitiesChanged", yajl.to_string(capabilities()))
        end
        return true
    end

    local function initialized()
        local state = __sttState()
        return state ~= "uninitialized" and state ~= "error"
    end

    -- What the manager's start, stop and cancel answer: why it refuses, or nil.
    local function answer(refusal)
        if refusal then return refuse(refusal) end
        return true
    end

    local function start()
        if not engine() then return refuse(NO_ENGINE) end
        return answer(__sttStart())
    end

    -- Both calls are about a file on disk, and Mudlet refuses them while any
    -- engine is in use.
    local function refuseInUse(verb)
        local _, message = refuse("cannot " .. verb
            .. " the speech recognition library while it is in use, close speech recognition first")
        return false, message
    end

    stt = {
        -- ── state ──────────────────────────────────────────────────────────
        available   = function() return __sttAvailable() end,
        initialized = initialized,
        listening   = function() return __sttState() == "listening" end,

        getInfo = function()
            return {
                -- "" until an engine is built, as on desktop: a package reads
                -- this to decide what it can do.
                backend        = built and ENGINE or "",
                available      = __sttAvailable(),
                initialized    = initialized(),
                listening      = __sttState() == "listening",
                state          = __sttState(),
                -- Always empty: modelPath is what a package reads to decide
                -- whether setup already happened, and no model is loaded from
                -- a path here.
                modelPath      = "",
                searchPaths    = { stt.getModelPath() },
                capabilities   = capabilities(),
                silenceTimeout = __sttSilenceTimeout(),
                audioLevel     = __sttLevel(),
                sensitivity    = "default",
                language       = built and __sttLanguage() or nil,
                -- The browser does not tell its recogniser's.
                version        = built and "" or nil,
            }
        end,

        -- ── installation paths ─────────────────────────────────────────────
        -- Inside the profile, where every other downloadable thing lives. These
        -- answer where a model WOULD belong; nothing here creates them.
        getModelPath   = function() return getMudletHomeDir() .. "/stt/models" end,
        getLibraryPath = function() return getMudletHomeDir() .. "/stt" end,
        listModels     = function() return {} end,

        -- The key an installer would fetch a build by. A static fact about the
        -- platform rather than about this client, so it is answered properly
        -- even though nothing here could use the download: a wrong key is worse
        -- than none. Mudlet ships no ARM64 Windows build, which is the only
        -- platform that legitimately has no key.
        getPlatformKey = function()
            local os, _, third, fourth = getOS()
            -- getOS() inserts an extra osType before the processor on Linux, so
            -- the processor is the last value either way.
            local processor = fourth or third
            local arm = processor == "arm64" or processor == "arm"
            if os == "mac" then return "macos" end
            if os == "linux" then return arm and "linux-aarch64" or "linux-x86_64" end
            if os == "windows" then
                if arm then return nil end
                return processor == "x86 (32-bit)" and "windows-x86" or "windows-x64"
            end
            return nil
        end,

        -- ── lifecycle ──────────────────────────────────────────────────────
        init = function(modelPath)
            local path = requireOptionalString("init", modelPath, 1)
            -- QDir("") is Qt's spelling for the working directory, so Mudlet
            -- refuses an empty path rather than loading whatever it was started
            -- from. It is the caller's mistake, so it is not announced.
            if path == "" then
                return nil, "stt.init: the model path is empty"
            end
            if not engine() then return refuse(NO_ENGINE) end
            if path then
                local message = ENGINE .. " uses no model files, so it cannot load '" .. path
                    .. "' - call stt.init() with no argument to use it"
                -- Only a path that leads nowhere is announced, as on desktop.
                if io.exists(path) then return nil, message end
                return refuse(message)
            end
            __sttInit()
            if not initialized() then
                return refuse("speech recognition was ready, but a handler for one of this call's own events closed it")
            end
            return true
        end,

        start  = start,
        toggle = function()
            local state = __sttState()
            if state ~= "listening" and state ~= "starting" then return start() end
            __sttStop()
            return false
        end,

        -- Stopping, cancelling and closing nothing are not errors.
        stop   = function() return answer(__sttStop()) end,
        cancel = function() return answer(__sttCancel()) end,
        close  = function() __sttClose() return true end,

        -- There is nothing to detect again, so this only answers whether speech
        -- is available, and announces nothing. Mudlet refuses it, with a
        -- message, while the recognizer is in use.
        reloadLibrary = function()
            if initialized() then return refuseInUse("reload") end
            return __sttAvailable()
        end,
        -- Unloading what was never loaded leaves the documented state.
        unloadLibrary = function()
            if initialized() then return refuseInUse("unload") end
            return true
        end,

        -- ── tuning ─────────────────────────────────────────────────────────
        setSilenceTimeout = function(msec)
            local n = __mudlet_num(msec)
            if n == nil then
                error("stt.setSilenceTimeout: bad argument #1 type (timeout as number expected, got "
                    .. type(msec) .. "!)", 2)
            end
            if n < 0 then
                return nil, "stt.setSilenceTimeout: " .. tostring(n) .. " is not a duration"
            end
            if not engine() then return refuse(NO_ENGINE) end
            __sttSetSilenceTimeout(n)
            return true
        end,

        setSensitivity = function(mode)
            local name = __mudlet_str(mode)
            if name ~= "short" and name ~= "default" and name ~= "long" then
                return nil, __mudlet_must_be_one_of("sensitivity", { "short", "default", "long" }, mode)
            end
            if not engine() then return refuse(NO_ENGINE) end
            -- Returned only: getInfo().capabilities says so beforehand.
            return nil, ENGINE .. " cannot tune end-of-speech detection"
        end,

        setVocabulary = function(words)
            if type(words) ~= "table" then
                error("stt.setVocabulary: bad argument #1 type (words as table expected, got "
                    .. type(words) .. "!)", 2)
            end
            if not engine() then return refuse(NO_ENGINE) end
            local usable = {}
            for _, word in ipairs(words) do
                word = type(word) == "string" and word:trim() or ""
                if word ~= "" then usable[#usable + 1] = word end
            end
            return __sttSetVocabulary(yajl.to_string(usable))
        end,
    }
end

-- ── Value-error contracts ──────────────────────────────────────────────────
-- Mudlet reports these as (nil, errMsg) rather than a bare false, so a script
-- can surface the reason. UI_spec asserts every message verbatim, and the
-- wordings genuinely differ between functions (quoting and phrasing included),
-- so they are spelled out here rather than funnelled through a shared helper.
do
    -- isAnsiFgColor / isAnsiBgColor accept Mudlet's 0-16 ANSI range. The two
    -- refusals are not the same kind: a colour number outside the range is a
    -- value mistake and comes back as (nil, message), while something that is
    -- not a number at all never reaches the range check — Mudlet reads it with
    -- getVerifiedInt, which raises. Answering "out of range" to isAnsiFgColor()
    -- told a script its argument was a number that happened to be too big.
    local function ansiGuard(fn, name)
        return function(...)
            local code = ...
            local n = __mudlet_check_int(code, name, 1, "ANSI color", select('#', ...) > 0)
            -- A selection with no character under its start is refused first,
            -- whatever the colour number is.
            if not __ansiSelectionValid() then
                return nil, "current selection invalid in window 'main'"
            end
            if n < 0 or n > 16 then
                return nil, "ANSI color " .. n .. " out of range (0 to 16)"
            end
            return fn(...)
        end
    end
    isAnsiFgColor = ansiGuard(isAnsiFgColor, "isAnsiFgColor")
    isAnsiBgColor = ansiGuard(isAnsiBgColor, "isAnsiBgColor")

    -- setBackgroundColor([win,] r, g, b [, a]) — each component is 0-255 and the
    -- message names the offending one. Without a leading window name the call
    -- targets the main console, which always exists.
    local _rawSetBackgroundColor = setBackgroundColor
    local CHANNELS = { "red", "green", "blue", "alpha" }
    setBackgroundColor = function(...)
        local args = { ... }
        local n = select('#', ...)
        local hasWindow = type(args[1]) == 'string'
        local first = hasWindow and 2 or 1
        for i = first, n do
            local v = tonumber(args[i])
            local channel = CHANNELS[i - first + 1]
            if channel and v ~= nil and (v < 0 or v > 255) then
                return nil, channel .. " value " .. tostring(args[i]) .. " needs to be between 0-255"
            end
        end
        -- The colour is checked before the window is looked for, as desktop
        -- does; then a widget that has no colour of its own says so.
        if hasWindow and args[1] ~= 'main' then
            local kind = __windowType(args[1])
            if kind == nil or kind == 'scrollbox' or kind == 'textedit' or kind == 'commandline' then
                local refusal = __backgroundColorRefusal(args[1], false)
                if refusal then return nil, refusal end
                if kind == nil then return nil, "window/label '" .. args[1] .. "' not found" end
            end
        end
        return _rawSetBackgroundColor(...)
    end
end

-- ── Trigger/automation argument contracts ──────────────────────────────────
-- Mudlet validates these before creating anything and reports the failure the
-- way Trigger_spec asserts: a wrong TYPE raises, while a wrong VALUE (an expiry
-- count below one, an item type that names no collection) is a (nil, errMsg)
-- return. Mudlet Web's JS bindings coerce instead, so the checks live here.
do
    local ITEM_TYPES = {
        alias = true, trigger = true, timer = true,
        key = true, keybind = true, button = true, script = true,
    }

    -- isActive/exists: the item type must name a real collection, and a numeric
    -- id must be positive. Both report a bad argument as (nil, errMsg).
    local function itemLookupGuard(fn, funcName)
        return function(nameOrId, itemType, ...)
            if type(itemType) ~= 'string' or not ITEM_TYPES[itemType] then
                return nil, __mudlet_bad_item_type(itemType)
            end
            if type(nameOrId) == 'number' then
                local id, err = __mudlet_item_id(nameOrId, funcName)
                if not id then return nil, err end
                if id < 1 then
                    return nil, funcName .. ": item id " .. tostring(nameOrId) .. " is not a valid id"
                end
                nameOrId = id
            end
            return fn(nameOrId, itemType, ...)
        end
    end
    isActive = itemLookupGuard(isActive, "isActive")
    exists   = itemLookupGuard(exists, "exists")

    -- Expiry counts: nil means "never expires"; anything non-numeric raises, and
    -- a count below one could never fire so it is refused with (nil, message)
    -- before anything is built. The wording is TLuaInterpreterMudletObjects's,
    -- a "value" error rather than a "type" one.
    -- `pos` is the argument position the expiry occupies for that function.
    -- Returns (errMsg, coercedValue): the caller substitutes the converted
    -- count back into the argument list so a "3" reaches the engine as 3.
    function __mudlet_check_expiry(value, funcName, pos)
        if value == nil then return nil, nil end
        local count = __mudlet_int(value)
        if count == nil then
            error(funcName .. ": bad argument #" .. pos .. " value (trigger expiration count must be"
                .. " nil or a number, got " .. type(value) .. "!)", 3)
        end
        if count < 1 then
            -- warnArgumentValue: the message alone, no function name
            return "trigger expiration count must be nil or greater than zero, got " .. tostring(count)
        end
        return nil, count
    end

    local function expiryGuard(fn, funcName, pos)
        return function(...)
            local n = select('#', ...)
            local args = {...}
            local err, count = __mudlet_check_expiry(args[pos], funcName, pos)
            if err then return nil, err end
            if count ~= nil then args[pos] = count end
            return fn(unpack(args, 1, n))
        end
    end
    -- (pattern, code, expiry)
    tempTrigger             = expiryGuard(tempTrigger, "tempTrigger", 3)
    tempBeginOfLineTrigger  = expiryGuard(tempBeginOfLineTrigger, "tempBeginOfLineTrigger", 3)
    tempExactMatchTrigger   = expiryGuard(tempExactMatchTrigger, "tempExactMatchTrigger", 3)
    tempRegexTrigger        = expiryGuard(tempRegexTrigger, "tempRegexTrigger", 3)
    -- (code, expiry)
    tempPromptTrigger       = expiryGuard(tempPromptTrigger, "tempPromptTrigger", 2)

    -- setTriggerStayOpen(name, lines) — the line count is required and numeric.
    local _rawSetTriggerStayOpen = setTriggerStayOpen
    setTriggerStayOpen = function(name, lines, ...)
        local count = __mudlet_num(lines)
        if count == nil then
            error("setTriggerStayOpen: bad argument #2 type (number of lines as number expected, got "
                .. type(lines) .. "!)", 2)
        end
        return _rawSetTriggerStayOpen(name, count, ...)
    end

    -- feedTelnet(data) injects raw server bytes; anything but a string is a
    -- type error rather than a silent tostring().
    -- Injecting into a socket that is anything but unconnected would interleave
    -- with the live stream, so it is refused with (nil, errMsg).
    -- Armored on the way over: these really are bytes, and most byte sequences
    -- are not valid UTF-8 — which is all the wasmoon bridge will carry. Sent
    -- plain, "\229\254\13" reached JS as a single U+5F8D and the encoding
    -- specs were testing the decoder against data they had never sent.
    -- The refusal names argument #1 as Mudlet's own does, and on ONE line: a
    -- raised error is one string, and the places that carry it onwards work a
    -- line at a time, so a newline inside one hides everything after it
    -- (upstream #10807, which is where the wording comes from).
    feedTelnet = function(...)
        local data = ...
        data = __mudlet_check_string(data, "feedTelnet", 1, "imitation game server data",
            select('#', ...) >= 1)
        local r = __feedTelnet(__mudlet_armor(data), select(2, ...))
        if type(r) == 'string' then return nil, r end
        -- the empty string asks for the byte-tag table's version, feeding nothing
        if type(r) == 'table' then return true, "feedTelnet: using table version " .. r.version end
        return true
    end

    -- setCustomEscapeDelimiters(openSeq, closeSeq [, argSep [, visualCodes]]).
    -- Every refusal is (nil, message), in TLuaInterpreter's words and order;
    -- a number is as good as a string anywhere a string is asked for. Everything
    -- crosses armored, because it is matched against the server's raw bytes.
    setCustomEscapeDelimiters = function(...)
        local n = select('#', ...)
        local openSeq, closeSeq, argSep, visual = ...
        local function stringy(v) return type(v) == 'string' or type(v) == 'number' end
        if not stringy(openSeq) then return nil, "openSeq must be a string" end
        if not stringy(closeSeq) then return nil, "closeSeq must be a string" end
        if n >= 3 and argSep ~= nil and not stringy(argSep) then return nil, "argSep must be a string or nil" end
        if n >= 4 and visual ~= nil and type(visual) ~= 'table' then return nil, "visualCodes must be a table or nil" end
        -- crosses flat: the eight visual codes in order ("" for none), then the
        -- inline codes, as wasmoon hands a table over as a proxy
        local codes = {}
        local inlineList = {}
        local keys = {"reset", "fg", "bg", "bold", "italic", "underline", "blink", "reset2"}
        if type(visual) == 'table' then
            for _, key in ipairs(keys) do
                local v = visual[key]
                if v ~= nil and not stringy(v) then return nil, "visualCodes entries must be strings or nil" end
            end
            local inline = visual.inlineCodes
            if inline ~= nil then
                if type(inline) ~= 'table' then return nil, "visualCodes.inlineCodes must be a table or nil" end
                for i = 1, #inline do
                    if not stringy(inline[i]) then return nil, "visualCodes.inlineCodes entries must be strings" end
                    inlineList[i] = __mudlet_armor(tostring(inline[i]))
                end
            end
        end
        for i, key in ipairs(keys) do
            local v = type(visual) == 'table' and visual[key] or nil
            codes[i] = __mudlet_armor(v ~= nil and tostring(v) or "")
        end
        openSeq, closeSeq = tostring(openSeq), tostring(closeSeq)
        if openSeq == "" or closeSeq == "" then return nil, "openSeq and closeSeq must not be empty" end
        for _, code in ipairs(inlineList) do codes[#codes + 1] = code end
        __setCustomEscapeDelimiters(__mudlet_armor(openSeq), __mudlet_armor(closeSeq),
            __mudlet_armor(argSep ~= nil and tostring(argSep) or ""), unpack(codes))
    end

    -- The perm* trigger constructors take a TABLE of patterns; an empty table is
    -- the documented way to make a group, but a bare string is a type error.
    -- The body then goes through reportInvalidLuaCodeParam at #4, in that order
    -- (TLuaInterpreterMudletObjects.cpp) — so a trigger whose body is not a
    -- chunk is refused rather than filed under a pattern it can never answer.
    -- `what` is Mudlet's own noun for the list, and it is NOT uniform: three of
    -- these say "sub-strings list" and permExactMatchTrigger says "exact match
    -- patterns list" (TLuaInterpreterMudletObjects.cpp:1199-1331). Carried
    -- through verbatim rather than tidied into one phrase, since the message is
    -- what a script author matches on.
    --
    -- Before any of that the name and parent are read with checkStringArg, so
    -- a table for either raises rather than being tostring()-ed into the tree.
    local function permPatternGuard(fn, funcName, what)
        return function(name, parent, patterns, code)
            name = __mudlet_check_string(name, funcName, 1, "trigger name", true)
            parent = __mudlet_check_string(parent, funcName, 2, "trigger parent", true)
            if type(patterns) ~= 'table' then
                error(funcName .. ": bad argument #3 type (" .. what .. " as table expected, got "
                    .. type(patterns) .. "!)", 2)
            end
            return fn(name, parent, patterns, __mudlet_check_lua_code(code, funcName, 4))
        end
    end
    permRegexTrigger             = permPatternGuard(permRegexTrigger, "permRegexTrigger", "sub-strings list")
    permSubstringTrigger         = permPatternGuard(permSubstringTrigger, "permSubstringTrigger", "sub-strings list")
    permBeginOfLineStringTrigger = permPatternGuard(permBeginOfLineStringTrigger, "permBeginOfLineStringTrigger", "sub-strings list")
    permExactMatchTrigger        = permPatternGuard(permExactMatchTrigger, "permExactMatchTrigger", "exact match patterns list")

    -- Same check one argument earlier: permPromptTrigger has no pattern list, so
    -- Mudlet validates its body at #3.
    do
        local _raw = permPromptTrigger
        permPromptTrigger = function(name, parent, code)
            name = __mudlet_check_string(name, "permPromptTrigger", 1, "trigger name", true)
            parent = __mudlet_check_string(parent, "permPromptTrigger", 2, "parent trigger name", true)
            return _raw(name, parent, __mudlet_check_lua_code(code, "permPromptTrigger", 3))
        end
    end
end

do
    -- tempLineTrigger(from, howMany, code) — the window bounds are line numbers.
    local _rawTempLineTrigger = tempLineTrigger
    tempLineTrigger = function(from, howMany, ...)
        local first = __mudlet_int(from)
        if first == nil then
            error("tempLineTrigger: bad argument #1 type (line number as number expected, got "
                .. type(from) .. "!)", 2)
        end
        local count = __mudlet_int(howMany)
        if count == nil then
            error("tempLineTrigger: bad argument #2 type (line count as number expected, got "
                .. type(howMany) .. "!)", 2)
        end
        return _rawTempLineTrigger(first, count, ...)
    end

    -- tempComplexRegexTrigger(name, pattern, code, multiline, fg, bg, filter,
    -- matchAll, highlightFg, highlightBg, playSound, fireLength, lineDelta,
    -- expireAfter) — the flags are numbers, and a value of the wrong type is a
    -- type error rather than a silent 0. Omitted ones stay optional.
    --
    -- NOT every argument from #4 on, though, which is what this used to demand:
    -- the two colour patterns, the two highlight colours and the sound file are
    -- all strings when they are anything at all (a number there means "not
    -- set", which is how Mudlet tells them apart). Refusing those made the
    -- highlight and sound arguments unreachable — the code that reads them
    -- tests for a string, and no call carrying one ever got this far.
    local COMPLEX_TRIGGER_FLAGS = {[4] = true, [7] = true, [8] = true, [12] = true, [13] = true}
    local _rawTempComplexRegexTrigger = tempComplexRegexTrigger
    --
    -- The name and the pattern go through checkStringArg first, and the expiry
    -- (#14) is refused like every other creator's — all before anything is
    -- built, so a refusal does not use up a trigger ID.
    tempComplexRegexTrigger = function(...)
        local n = select('#', ...)
        local args = {...}
        __mudlet_check_string(args[1], "tempComplexRegexTrigger", 1, "trigger name create or add to", n >= 1)
        __mudlet_check_string(args[2], "tempComplexRegexTrigger", 2, "regex pattern to match", n >= 2)
        for i = 4, n do
            local v = args[i]
            if v ~= nil and COMPLEX_TRIGGER_FLAGS[i] then
                local num = __mudlet_num(v)
                if num == nil then
                    error("tempComplexRegexTrigger: bad argument #" .. i .. " type (flag as number"
                        .. " expected, got " .. type(v) .. "!)", 2)
                end
                args[i] = num
            end
        end
        if args[14] ~= nil then
            local err, count = __mudlet_check_expiry(args[14], "tempComplexRegexTrigger", 14)
            if err then return nil, err end
            args[14] = count
        end
        -- A perl pattern that will not compile is refused before the trigger of
        -- that name is touched, so it keeps the patterns it had. Desktop judges
        -- only a trigger that is no colour trigger: one whose foreground or
        -- background argument (#5, #6) is a number.
        if __mudlet_num(args[5]) ~= nil or __mudlet_num(args[6]) ~= nil then
            local bad = __mudlet_regex_compile_error(args[2], true)
            if bad then return nil, bad end
        end
        return _rawTempComplexRegexTrigger(unpack(args, 1, n))
    end

    -- Colour triggers use -1 to mean "ignore this channel". Ignoring both would
    -- match every line, so Mudlet refuses instead of creating a catch-all.
    -- tempColorTrigger predates Mudlet using ANSI numbering, and its colour
    -- arguments are a legacy 1-16 scale that has to be remapped (the comment in
    -- TLuaInterpreterMudletObjects.cpp: "fixing that would break existing
    -- scripts so it has to be tweaked here"). 0 means the default colour, -1
    -- ignores the channel, and anything above 16 is already an ANSI-256 index.
    local LEGACY_COLOR = {
        [0] = -2,   -- default colour: no explicit palette index on the segment
        [1]  =  8, [2]  =  0, [3]  =  9, [4]  =  1,
        [5]  = 10, [6]  =  2, [7]  = 11, [8]  =  3,
        [9]  = 12, [10] =  4, [11] = 13, [12] =  5,
        [13] = 14, [14] =  6, [15] = 15, [16] =  7,
    }
    local function remapLegacyColor(v)
        local n = tonumber(v)
        if n == nil then return v end
        local mapped = LEGACY_COLOR[n]
        return mapped ~= nil and mapped or n
    end

    -- The two sentinels TTrigger declares (TTrigger.h): -1 leaves a channel out
    -- of the match, -2 asks for the console's own default colour — which is a
    -- colour to match, not an "any".
    local IGNORED, DEFAULT = -1, -2

    -- The body is read but never compiled here: an uncompilable string is a
    -- trigger that errors when it fires, not a refusal (see __mudlet_to_fn).
    local function checkTriggerBody(who, index, value, present)
        local t = type(value)
        if t ~= 'string' and t ~= 'function' then
            error(who .. ": bad argument #" .. index
                .. " type (code to run as a string or a function expected, got "
                .. __mudlet_typename(value, present) .. "!)", 3)
        end
    end

    -- Both constructors take the expiry last and validate it the same way, but
    -- word the refusal differently — tempAnsiColorTrigger says "nil or greater
    -- than zero" where tempColorTrigger says "greater than zero", and they swap
    -- the phrasing again on the raising path. Kept as parameters rather than
    -- unified: UI_spec and LuaApiContracts_spec both assert them verbatim.
    local function checkExpiry(who, index, value, present, refusal, wanted)
        if not present or value == nil then return nil end
        local n = __mudlet_int(value)
        if n == nil then
            error(who .. ": bad argument #" .. index .. " value (trigger expiration count must be "
                .. wanted .. ", got " .. type(value) .. "!)", 3)
        end
        if n < 1 then
            return nil, who .. ": trigger expiration count " .. refusal .. ", got " .. n
        end
        return n
    end

    -- tempColorTrigger(fg, bg, code [, expiry]). Mudlet validates in stack
    -- order but takes the expiry (#4) before the body (#3), and nothing is
    -- built until all four have passed — LuaApiContracts_spec proves that by
    -- watching the trigger ID counter across a run of refusals.
    local _rawTempColorTrigger = tempColorTrigger
    tempColorTrigger = function(...)
        local top = select('#', ...)
        local fg, bg, body, expiry = ...
        fg = __mudlet_check_int(fg, "tempColorTrigger", 1, "foreground color")
        bg = __mudlet_check_int(bg, "tempColorTrigger", 2, "background color")
        fg, bg = remapLegacyColor(fg), remapLegacyColor(bg)
        if fg == IGNORED and bg == IGNORED then
            return nil, "tempColorTrigger: only one of foreground and background colors can be -1 (ignored)"
        end
        local count, refused = checkExpiry("tempColorTrigger", 4, expiry, top >= 4,
            "must be greater than zero", "nil or a number")
        if refused then return nil, refused end
        checkTriggerBody("tempColorTrigger", 3, body, top >= 3)
        return _rawTempColorTrigger(fg, bg, body, count)
    end

    -- tempAnsiColorTrigger(fg [, bg], code [, expiry]) — the one function here
    -- whose *second* argument may be omitted, so which argument is which can
    -- only be settled from the argument count. Mudlet reads the background when
    -- there are four arguments (it must be one then) or when argument #2 is a
    -- number; otherwise it slides the body and expiry down a place.
    --
    -- That count is also what tells the two ways of ignoring everything apart.
    -- A -1 foreground with the background *given* as -1 is one mistake; a -1
    -- foreground with the background left out is a different one, and each gets
    -- its own wording so a script author can tell which they made.
    local _rawTempAnsiColorTrigger = tempAnsiColorTrigger
    tempAnsiColorTrigger = function(...)
        local top = select('#', ...)
        local a1, a2, a3, a4 = ...
        local who = "tempAnsiColorTrigger"
        local function inRange(v) return v == IGNORED or v == DEFAULT or (v >= 0 and v <= 255) end

        local fg = __mudlet_check_int(a1, who, 1,
            "foreground color as ANSI Color number {-1 = ignore foreground color, -2 = default color, 0 to 255 ANSI color}",
            top >= 1)
        if fg == IGNORED and top < 2 then
            return nil, who .. ": invalid ANSI color number " .. fg
                .. ", it cannot be used (to ignore the foreground color) if the background color is omitted"
        end
        if not inRange(fg) then
            return nil, who .. ": invalid ANSI color number " .. fg
                .. ", only -1 (ignore foreground color), -2 (default foregroud color) or 0 to 255 recognised"
        end
        -- "(omitted)" is the whole point of this branch: it fires only when the
        -- background really was left out, which is why it tests the argument
        -- count and the type of #2 rather than the value of the background.
        if fg == IGNORED and top < 4 and __mudlet_num(a2) == nil then
            return nil, who .. ": invalid ANSI color number " .. fg
                .. ", you cannot ignore both foreground and background color (omitted)"
        end

        local bg, bodyIndex = IGNORED, 2
        if top < 4 and __mudlet_num(a2) == nil then
            -- background omitted: the body is argument #2 and the expiry #3
            a3, a4 = a2, a3
        else
            bg = __mudlet_check_int(a2, who, 2,
                "background color as ANSI Color number {-1 = ignore foreground color, -2 = default color, 0 to 255 ANSI color}")
            if not inRange(bg) then
                return nil, who .. ": invalid ANSI color number " .. bg
                    .. ", only -1 (ignore background color), -2 (default background color) or 0 to 255 recognised"
            end
            if bg == IGNORED and fg == IGNORED then
                return nil, who .. ": invalid ANSI color number " .. bg
                    .. ", you cannot ignore both foreground and background color"
            end
            bodyIndex = 3
        end

        checkTriggerBody(who, bodyIndex, a3, top >= bodyIndex)
        local count, refused = checkExpiry(who, bodyIndex + 1, a4, top > bodyIndex,
            "must be nil or greater than zero", "a number")
        if refused then return nil, refused end
        return _rawTempAnsiColorTrigger(fg, bg, a3, count)
    end
end

-- ── Mapper argument contracts ──────────────────────────────────────────────
-- Mudlet's mapper API reports a bad *value* — a roomID or areaID that doesn't
-- exist, an empty name, a component outside 0-255 — as `(nil, errMsg)` through
-- warnArgumentValue, and a bad *type* by raising. Mudlet Web's JS bindings mostly
-- answered with a bare boolean, so the shaping lives here: a binding hands back
-- either the refusal message or its normal value, and these wrappers turn the
-- former into Mudlet's pair. Appended at the end of the file so every wrapper
-- closes over the final definition of the function it guards.
do
    -- Wraps a binding that returns the refusal message (or nil on success).
    local function shaped(raw)
        return function(...)
            local err = raw(...)
            if err == nil then return true end
            return nil, err
        end
    end

    -- Guards for the bindings that only needed an existence check.
    local function roomGuard(fn, funcName)
        return function(id, ...)
            if not roomExists(id) then
                return nil, funcName .. ": number " .. tostring(id) .. " is not a valid roomID"
            end
            return fn(id, ...)
        end
    end
    local function areaGuard(fn, funcName, pos)
        return function(...)
            local areaId = select(pos or 1, ...)
            if not __areaExists(areaId) then
                return nil, funcName .. ": number " .. tostring(areaId) .. " is not a valid areaID"
            end
            return fn(...)
        end
    end

    -- addRoom keeps its boolean "was it created" answer; only the created-but-
    -- misplaced case is a (nil, errMsg) pair.
    function addRoom(id, areaID)
        local r = __addRoom(id, areaID)
        if type(r) == 'string' then return nil, r end
        return r
    end

    -- createRoomID answers with a number, or the refusal message when the
    -- optional minimum is below one or no id is free at or above it.
    do
        local _raw = createRoomID
        function createRoomID(minimum)
            local r = _raw(minimum)
            if type(r) == 'string' then return nil, r end
            return r
        end
    end

    deleteArea        = shaped(__deleteArea)
    -- setDoor answers TRoom::setDoor's boolean (false: the door already had
    -- that status) or the refusal message. The door command is read with
    -- checkStringArg once the room is known, so a number is its Lua string
    -- form — "4" names a special exit, not east — and any other type raises.
    function setDoor(id, cmd, status)
        if roomExists(id) then
            local t = type(cmd)
            if t == 'number' then
                cmd = tostring(cmd)
            elseif t ~= 'string' then
                error("setDoor: bad argument #2 type (door command as string expected, got "
                    .. t .. "!)", 2)
            end
        end
        local r = __setDoor(id, cmd, status)
        if type(r) == 'string' then return nil, r end
        return r
    end
    setExitWeight     = shaped(__setExitWeight)
    addSpecialExit    = shaped(__addSpecialExit)
    removeSpecialExit = shaped(__removeSpecialExit)
    setCustomEnvColor = shaped(__setCustomEnvColor)
    setMapZoom        = shaped(__setMapZoom)
    removeMapMenu     = shaped(__removeMapMenu)
    removeMapEvent    = shaped(__removeMapEvent)
    deleteMapLabel    = shaped(__deleteMapLabel)
    setRoomIDbyHash   = shaped(__setRoomIDbyHash)
    hideMapMenuItem   = shaped(__hideMapMenuItem)
    showMapMenuItem   = shaped(__showMapMenuItem)

    -- The readers and clearSpecialExits answer csmInvalidRoomID bare, with no
    -- function name in front, as warnArgumentValue does.
    local function invalidRoom(id)
        local n = __mudlet_int(id)
        return ("number %s is not a valid roomID"):format(n and string.format("%d", n) or tostring(id))
    end
    local function validRoomGuard(fn)
        return function(id, ...)
            if not roomExists(id) then return nil, invalidRoom(id) end
            return fn(id, ...)
        end
    end
    getRoomExits       = validRoomGuard(getRoomExits)
    getRoomEnv         = validRoomGuard(getRoomEnv)
    clearSpecialExits  = validRoomGuard(clearSpecialExits)
    -- getRoomWeight/getRoomHidden read the player's room when given none.
    local function playerRoomGuard(fn)
        local guarded = validRoomGuard(fn)
        return function(...)
            if select('#', ...) == 0 then
                local id = getPlayerRoom()
                if not id or id <= 0 or not roomExists(id) then
                    return nil, "no roomID provided and the player does not have a valid roomID set"
                end
                return guarded(id)
            end
            return guarded(...)
        end
    end
    getRoomWeight      = playerRoomGuard(getRoomWeight)
    getRoomHidden      = playerRoomGuard(getRoomHidden)

    setRoomEnv         = roomGuard(setRoomEnv, "setRoomEnv")
    setRoomWeight      = roomGuard(setRoomWeight, "setRoomWeight")
    setRoomHidden      = roomGuard(setRoomHidden, "setRoomHidden")
    setRoomUserData    = roomGuard(setRoomUserData, "setRoomUserData")
    -- A save writes the room's border under these keys and a load takes them
    -- back out, so a script's own value would not survive; the missing room is
    -- named first.
    do
        local guarded = setRoomUserData
        function setRoomUserData(id, key, ...)
            if roomExists(id) and (key == "room.ui_borderColor" or key == "room.ui_borderThickness") then
                return nil, "key '" .. key .. "' is reserved for the room's border,"
                    .. " use setRoomBorderColor() or setRoomBorderThickness()"
            end
            return guarded(id, key, ...)
        end
    end
    unsetRoomCharColor = roomGuard(unsetRoomCharColor, "unsetRoomCharColor")
    -- hasExitLock checks its direction before the room (#10670): a direction
    -- that is neither a number nor a string, or a number that is not one of the
    -- twelve stock directions, is an error naming the type it was handed —
    -- Mudlet's dirToNumber refuses both on the one path. A string direction is
    -- left to Other.lua's wrapper, which maps the names and answers false for
    -- any other.
    do
        local guarded = validRoomGuard(hasExitLock)
        function hasExitLock(id, dir)
            local t = type(dir)
            if (t ~= 'number' and t ~= 'string')
                or (t == 'number' and (dir < 1 or dir > 12 or dir ~= math.floor(dir))) then
                error("hasExitLock: bad argument #2 type (direction as number or string expected, got "
                    .. t .. "!)", 2)
            end
            return guarded(id, dir)
        end
    end
    setAreaUserData    = areaGuard(setAreaUserData, "setAreaUserData")

    -- setAreaUserData/setMapUserData additionally refuse an empty key.
    local function keyGuard(fn, funcName, pos)
        return function(...)
            local n = select('#', ...)
            local args = { ... }
            local key = __mudlet_str(args[pos])
            if key == nil or key == '' then
                return nil, funcName .. ": the key cannot be an empty string"
            end
            args[pos] = key
            return fn(unpack(args, 1, n))
        end
    end
    setAreaUserData = keyGuard(setAreaUserData, "setAreaUserData", 2)
    setMapUserData  = keyGuard(setMapUserData, "setMapUserData", 1)

    -- Mudlet setRoomArea(roomID|{roomIDs}, areaID|areaName). wasmoon's table
    -- proxy can't be walked from JS, so the id list is flattened here.
    function setRoomArea(rooms, area)
        local ids
        if type(rooms) ~= 'table' and __mudlet_num(rooms) == nil then
            error('setRoomArea: bad argument #1 type (roomID as number or table of roomIDs '
                .. 'expected, got ' .. type(rooms) .. '!)', 2)
        end
        -- The area is an id or a name, and anything else raises before any
        -- room is moved (TLuaInterpreter::setRoomArea).
        if type(area) ~= 'string' and __mudlet_num(area) == nil then
            error('setRoomArea: bad argument #2 type (areaID as number or area name as string '
                .. 'expected, got ' .. type(area) .. '!)', 2)
        end
        if type(rooms) == 'table' then
            local parts = {}
            for _, id in ipairs(rooms) do parts[#parts + 1] = tostring(id) end
            ids = table.concat(parts, ',')
        else
            ids = tostring(rooms)
        end
        local err = __setRoomArea(ids, area)
        if err == nil then return true end
        return nil, err
    end

    -- Mudlet getMapZoom([areaID]) → the area's zoom, or (nil, errMsg) for an
    -- areaID that doesn't exist.
    function getMapZoom(areaID, viewID)
        local z = __getMapZoom(areaID, viewID)
        if type(z) == 'string' then return nil, z end
        if z == nil then
            return nil, "getMapZoom: number " .. tostring(areaID) .. " is not a valid areaID"
        end
        return z
    end

    -- Getters whose miss is a bare nil from JS but a documented (nil, errMsg)
    -- pair in Mudlet.
    function getExitStubs(id)
        local raw = __getExitStubs(id)
        if raw == nil then
            return nil, "getExitStubs: number " .. tostring(id) .. " is not a valid roomID"
        end
        return raw
    end

    function getDoors(id)
        local raw = __getDoors(id)
        if raw == nil then
            return nil, "getDoors: number " .. tostring(id) .. " is not a valid roomID"
        end
        return raw
    end

    -- getRoomsByPosition/getAreaRooms report an unknown area as a bare nil in
    -- Mudlet (no message), so this only forwards to the renamed binding.
    function getRoomsByPosition(areaID, x, y, z)
        return __getRoomsByPosition(areaID, x, y, z)
    end

    -- getSpecialExits keeps its re-keying wrapper but now reports the miss.
    local _rawGetSpecialExits = getSpecialExits
    function getSpecialExits(roomId, listAllExits)
        if not roomExists(roomId) then
            return nil, "getSpecialExits: number " .. tostring(roomId) .. " is not a valid roomID"
        end
        return _rawGetSpecialExits(roomId, listAllExits)
    end

    -- searchRoom(roomID) → the room name, or (nil, errMsg) when no room has
    -- that id. The name-search form still returns a (possibly empty) table.
    local _rawSearchRoom = searchRoom
    function searchRoom(arg, caseSensitive, exactMatch)
        local r = _rawSearchRoom(arg, caseSensitive, exactMatch)
        if r == nil or r == false then
            return nil, "searchRoom: number " .. tostring(arg) .. " is not a valid roomID"
        end
        return r
    end

    -- getRoomAreaName(areaID|areaName) resolves either way and reports a miss
    -- as (-1, errMsg) — not nil — while a non-number, non-string argument is a
    -- type error.
    local _rawGetRoomAreaName = getRoomAreaName
    function getRoomAreaName(idOrName)
        local t = type(idOrName)
        if t ~= 'number' and t ~= 'string' then
            error("getRoomAreaName: bad argument #1 type (area id as number or area name as string"
                .. " expected, got " .. t .. "!)", 2)
        end
        -- Mudlet checks lua_isnumber first, so a numeric string is an area id.
        if t == 'string' and tonumber(idOrName) then
            idOrName, t = tonumber(idOrName), 'number'
        end
        local r = _rawGetRoomAreaName(idOrName)
        if r == nil or r == false then
            if t == 'string' then
                return -1, "getRoomAreaName: string '" .. idOrName .. "' is not a valid area name"
            end
            return -1, "getRoomAreaName: number " .. tostring(idOrName) .. " is not a valid area id"
        end
        return r
    end

    -- Type errors: Mudlet raises on an unparseable direction or an out-of-range
    -- colour component rather than reporting a value failure.
    local DIRS = {
        n = true, north = true, ne = true, northeast = true, nw = true, northwest = true,
        e = true, east = true, w = true, west = true, s = true, south = true,
        se = true, southeast = true, sw = true, southwest = true,
        u = true, up = true, d = true, down = true,
        i = true, ['in'] = true, o = true, out = true,
    }
    local function checkDirection(dir, funcName, pos)
        local n = tonumber(dir)
        if n ~= nil then
            if n >= 1 and n <= 12 then return end
        elseif type(dir) == 'string' and DIRS[dir:lower()] then
            return
        end
        error(funcName .. ": bad argument #" .. pos .. " type (direction as string or number"
            .. " {between 1 and 12 inclusive} expected, got " .. tostring(dir) .. "!)", 3)
    end

    local _rawSetExit = setExit
    function setExit(from, to, dir)
        checkDirection(dir, "setExit", 3)
        return _rawSetExit(from, to, dir)
    end

    -- setExitStub raises for both an unknown room and an unparseable direction.
    local _rawSetExitStub = setExitStub
    function setExitStub(id, dir, set)
        if not roomExists(id) then
            error("setExitStub: number " .. tostring(id) .. " is not a valid roomID", 2)
        end
        checkDirection(dir, "setExitStub", 2)
        -- Desktop pushes nothing back.
        _rawSetExitStub(id, dir, set)
    end

    -- lockExit answers true once the room is found, whether or not the lock
    -- changed, and csmInvalidRoomID bare for a missing room. Wrapped here,
    -- before Other.lua's direction-name wrapper captures it.
    local _rawLockExit = lockExit
    function lockExit(id, dir, lock)
        if not roomExists(id) then
            local n = __mudlet_int(id)
            return nil, ("number %s is not a valid roomID"):format(n and string.format("%d", n) or tostring(id))
        end
        _rawLockExit(id, dir, lock)
        return true
    end

    -- connectExitStub(fromID, direction) | (fromID, toID[, direction]) — the
    -- second argument is required.
    local _rawConnectExitStub = connectExitStub
    function connectExitStub(fromID, a2, a3)
        if a2 == nil then
            error("connectExitStub: bad argument #2 type (toID as number or direction as string"
                .. " expected, got nil!)", 2)
        end
        return _rawConnectExitStub(fromID, a2, a3)
    end

    -- setRoomCharColor(roomID, r, g, b [, a]) — components are 0-255.
    local _rawSetRoomCharColor = setRoomCharColor
    local CHANNEL_NAMES = { "red", "green", "blue", "alpha" }
    function setRoomCharColor(roomId, ...)
        local n = select('#', ...)
        for i = 1, n do
            local raw = (select(i, ...))
            local v = tonumber(raw)
            if v == nil or v < 0 or v > 255 then
                error("setRoomCharColor: bad argument #" .. (i + 1) .. " value ("
                    .. (CHANNEL_NAMES[i] or "colour") .. " component " .. tostring(raw)
                    .. " out of range {0 to 255})", 2)
            end
        end
        return _rawSetRoomCharColor(roomId, ...)
    end

    -- createMapper([windowName,] x, y, width, height) — every coordinate is
    -- required; Mudlet raises rather than defaulting them to zero.
    local _rawCreateMapper = createMapper
    function createMapper(...)
        local n = select('#', ...)
        local first = type((select(1, ...))) == 'string' and 1 or 0
        if n < first + 4 then
            error("createMapper: bad argument #" .. (n + 1) .. " type (mapper"
                .. " coordinates/dimensions as numbers expected, got nil!)", 2)
        end
        -- Refused with false (not nil) and the reason, as desktop's
        -- TMainConsole::createMapper answers.
        local r = _rawCreateMapper(...)
        if type(r) == 'string' then return false, r end
        return r
    end
end

-- A parent window name that matches nothing is refused by every create...()
-- call, before the element's own name is even looked at: resolving it to the
-- main console instead painted the element over the game text under the name
-- the caller passed second, while answering true (Host::parentWindowMissing).
-- Only "main" (any case), a user window or a scroll box can hold an element;
-- an embedded map needs a user window. Every one of them refuses with false.
--
-- A label shares its name space with these: none of them takes a name a label
-- already wears, as the label would go on answering to it.
do
    local function isMain(parent)
        return parent == '' or parent:lower() == 'main'
    end
    local function parentWindowMissing(parent)
        if isMain(parent) then return false end
        local kind = __windowType(parent)
        return kind ~= 'userwindow' and kind ~= 'scrollbox'
    end

    -- `argc` is the argument count of the parented form: fewer means no parent.
    -- `names`, when given, carries the creator's refusals for its own name —
    -- the empty one (checked before the parent, as TMainConsole does) and one
    -- already in use by another of its kind (after it, and reported when the
    -- binding answers false).
    local function parentGuard(raw, argc, userWindowOnly, names)
        return function(...)
            local parent = ...
            local parented = select('#', ...) >= argc
            local name = parent
            if parented then name = select(2, ...) end
            if names and name == '' then return false, names.empty end
            if parented and type(parent) == 'string' then
                local missing
                if userWindowOnly then
                    missing = not isMain(parent) and __windowType(parent) ~= 'userwindow'
                else
                    missing = parentWindowMissing(parent)
                end
                if missing then
                    return false, "window '" .. parent .. "' not found"
                end
            end
            -- (an embedded map has no name of its own to collide)
            if not userWindowOnly then
                if type(name) == 'string' and name ~= '' and __windowType(name) == 'label' then
                    return false, "label with the name '" .. name .. "' already exists"
                end
            end
            if not names then return raw(...) end
            local r = raw(...)
            if r == false then return false, names.taken end
            return r
        end
    end
    createScrollBox   = parentGuard(createScrollBox,   6)
    createMiniConsole = parentGuard(createMiniConsole, 6)
    createCommandLine = parentGuard(createCommandLine, 6, false, {
        empty = "a commandLine cannot have an empty string as its name",
        taken = "couldn't create commandLine",
    })
    createTextEdit    = parentGuard(createTextEdit,    6, false, {
        empty = "a text edit cannot have an empty string as its name",
        taken = "couldn't create text edit",
    })
    createMapper      = parentGuard(createMapper,      5, true)

    -- createBuffer(name) answers nothing once the buffer is there, and is
    -- refused a label's name as the console creators are.
    local _rawCreateBuffer = createBuffer
    function createBuffer(name, ...)
        if type(name) == 'string' and name ~= '' and __windowType(name) == 'label' then
            return false, "label with the name '" .. name .. "' already exists"
        end
        _rawCreateBuffer(name, ...)
    end
end

-- ── Stopwatch argument contracts ───────────────────────────────────────────
-- Every stopwatch function takes its subject as `stopwatchID as number or name
-- as string`, raises when given anything else, and reports a refusal as
-- (nil, errMsg) in Mudlet's own words, with no function name in front — they
-- go out through warnArgumentValue, which puts the name only in the debug
-- console. The JS bindings answer a refusal with its message string (none of
-- the family succeeds with a string), so the shaping into (nil, message) lives
-- here.
do
    local function checkSubject(v, funcName, what)
        if type(v) ~= 'number' and type(v) ~= 'string' then
            error(funcName .. ": bad argument #1 type (" .. what
                .. ", got " .. type(v) .. "!)", 3)
        end
    end

    local function watchGuard(fn, funcName, what)
        return function(subject, ...)
            checkSubject(subject, funcName, what)
            local r = fn(subject, ...)
            if type(r) == 'string' then return nil, r end
            return r
        end
    end

    local ID_OR_NAME = "stopwatchID as number or name as string expected"
    getStopWatchTime           = watchGuard(getStopWatchTime, "getStopWatchTime", ID_OR_NAME)
    startStopWatch             = watchGuard(startStopWatch, "startStopWatch", ID_OR_NAME)
    stopStopWatch              = watchGuard(stopStopWatch, "stopStopWatch", ID_OR_NAME)
    resetStopWatch             = watchGuard(resetStopWatch, "resetStopWatch", ID_OR_NAME)
    -- adjustStopWatch / setStopWatchPersistence check their second argument
    -- the way TLuaInterpreter does, with getVerifiedDouble / getVerifiedBool,
    -- which raise — but only after getWatchId. That resolves a NAME there and
    -- then, answering (nil, errMsg) for one that is not found before the second
    -- argument is looked at; a numeric ID it passes through unchecked, so a bad
    -- second argument raises even for an ID no watch has.
    local function secondArgGuard(fn, funcName, verify)
        return function(...)
            local subject, value = ...
            checkSubject(subject, funcName, ID_OR_NAME)
            if type(subject) == 'string' then
                local missing = __stopWatchMissing(subject)
                if missing then return nil, missing end
            end
            value = verify(value, select('#', ...) >= 2)
            local r = fn(subject, value)
            if type(r) == 'string' then return nil, r end
            return r
        end
    end
    local _rawAdjustStopWatch = adjustStopWatch
    adjustStopWatch = secondArgGuard(_rawAdjustStopWatch, "adjustStopWatch", function(v, present)
        if __mudlet_num(v) == nil then
            error("adjustStopWatch: bad argument #2 type (modification in seconds as number expected, got "
                .. __mudlet_typename(v, present) .. "!)", 3)
        end
        return __mudlet_num(v)
    end)
    local _rawSetStopWatchPersistence = setStopWatchPersistence
    setStopWatchPersistence = secondArgGuard(_rawSetStopWatchPersistence, "setStopWatchPersistence", function(v, present)
        if type(v) ~= 'boolean' then
            error("setStopWatchPersistence: bad argument #2 type (persistence as boolean expected, got "
                .. __mudlet_typename(v, present) .. "!)", 3)
        end
        return v
    end)
    getStopWatchBrokenDownTime = watchGuard(getStopWatchBrokenDownTime, "getStopWatchBrokenDownTime", ID_OR_NAME)
    deleteStopWatch            = watchGuard(deleteStopWatch, "deleteStopWatch",
        "stopwatchID as number or stopwatch name as string expected")
    -- setStopWatchName also reads the new name with checkStringArg, before
    -- any watch is looked up, so a table raises rather than being tostring()-ed.
    do
        local guarded = watchGuard(setStopWatchName, "setStopWatchName",
            "stopwatchID as number or current name as string expected")
        setStopWatchName = function(...)
            local subject, newName = ...
            checkSubject(subject, "setStopWatchName", "stopwatchID as number or current name as string expected")
            __mudlet_check_string(newName, "setStopWatchName", 2, "stopwatch new name", select('#', ...) >= 2)
            return guarded(...)
        end
    end

    -- createStopWatch([name] | [autostart] [, autostart]) — the first argument is
    -- optional, but anything other than a name, an autostart flag or nil is a
    -- type error. A name already in use is refused with (nil, errMsg).
    local _rawCreateStopWatch = createStopWatch
    function createStopWatch(...)
        local n = select('#', ...)
        local first = ...
        if n > 0 and first ~= nil and type(first) ~= 'string' and type(first) ~= 'boolean' then
            error("createStopWatch: bad argument #1 type (name as string or autostart as"
                .. " boolean are optional, got " .. type(first) .. "!)", 2)
        end
        -- A second argument, when there is one at all (a trailing nil counts,
        -- as lua_gettop does), goes through getVerifiedBool(..., "autostart",
        -- true): optional in the wording only — anything but a boolean raises.
        if n > 1 then
            local second = select(2, ...)
            if type(second) ~= 'boolean' then
                error("createStopWatch: bad argument #2 type (autostart as boolean is optional, got "
                    .. type(second) .. "!)", 2)
            end
        end
        local id = _rawCreateStopWatch(...)
        if type(id) == 'string' then return nil, id end
        return id
    end
end

-- ── Command-line staging contract ──────────────────────────────────────────
-- Mudlet sendCmdLine(text) reads the command with getVerifiedString (so a
-- missing or non-string argument raises) and always answers true.
do
    local _rawSendCmdLine = sendCmdLine
    function sendCmdLine(a, b)
        -- Mudlet Web accepts Mudlet's newer ([cmdLineName,] text) shape too; the name
        -- is ignored (there is a single command bar), but both parts still have
        -- to be strings.
        if b ~= nil then
            a = __mudlet_check_string(a, "sendCmdLine", 1, "command line name")
            b = __mudlet_check_string(b, "sendCmdLine", 2, "command")
        else
            a = __mudlet_check_string(a, "sendCmdLine", 1, "command")
        end
        _rawSendCmdLine(a, b)
        return true
    end
end

-- ── expandAlias argument contract ──────────────────────────────────────────
-- Mudlet expandAlias(text [, echo]) checks the text with checkStringArg, so a
-- table (or nothing at all) raises rather than being run as its tostring().
do
    local _rawExpandAlias = expandAlias
    function expandAlias(...)
        local text = ...
        text = __mudlet_check_string(text, "expandAlias", 1, "text to parse", select('#', ...) >= 1)
        -- A nil echo is the same as none, but anything else has to be a
        -- boolean (getVerifiedBool): "yes" or 1 raises rather than echoing.
        local echo = select(2, ...)
        if echo ~= nil and type(echo) ~= 'boolean' then
            error("expandAlias: bad argument #2 type (echo as boolean is optional, got " .. type(echo) .. "!)", 2)
        end
        return _rawExpandAlias(text, select(2, ...))
    end
end

-- ── setLabelCustomCursor ───────────────────────────────────────────────────
-- Mudlet setLabelCustomCursor(name, location [, hotX, hotY]): both names are
-- checked with checkStringArg, and a refusal (empty name or location, a label
-- that is not there, an image that cannot be loaded) is (nil, message). The
-- binding answers a refusal with its message string.
do
    local _raw = setLabelCustomCursor
    function setLabelCustomCursor(name, location, ...)
        name = __mudlet_check_string(name, "setLabelCustomCursor", 1, "label name")
        location = __mudlet_check_string(location, "setLabelCustomCursor", 2, "custom cursor location")
        local r = _raw(name, location, ...)
        if type(r) == 'string' then return nil, r end
        return r
    end
end

-- ── Window primitive argument contracts ────────────────────────────────────
-- Mudlet reads each of these with getVerifiedString/getVerifiedInt, so a
-- missing or wrongly-typed name or coordinate raises rather than defaulting.
-- Mudlet Web's JS bindings coerce (an absent name became ""), so the checks live
-- here. Both the five-argument (name, x, y, w, h) and six-argument
-- (parent, name, x, y, w, h) shapes are accepted, as in Mudlet.
do
    local function windowCtorGuard(fn, funcName)
        return function(...)
            local n = select('#', ...)
            local args = {...}
            local nameIndex = (n >= 6) and 2 or 1
            if n >= 6 then
                args[1] = __mudlet_check_string(args[1], funcName, 1, "window name")
            end
            args[nameIndex] = __mudlet_check_string(args[nameIndex], funcName, nameIndex,
                funcName:sub(7):lower() .. " name")
            for i = nameIndex + 1, nameIndex + 4 do
                local v = __mudlet_num(args[i])
                if v == nil then
                    error(funcName .. ": bad argument #" .. i .. " type (coordinate/dimension as"
                        .. " number expected, got " .. type(args[i]) .. "!)", 2)
                end
                args[i] = v
            end
            -- Forward the *coerced* values, not the originals: a name given as a
            -- number reaches the JS binding as a string, a coordinate given as
            -- "0" reaches it as 0. unpack's explicit range keeps trailing nils.
            return fn(unpack(args, 1, n))
        end
    end
    createMiniConsole = windowCtorGuard(createMiniConsole, "createMiniConsole")
    createScrollBox   = windowCtorGuard(createScrollBox, "createScrollBox")
    createCommandLine = windowCtorGuard(createCommandLine, "createCommandLine")
end

-- feedTriggers(text [, isUtf8]) injects imitation server output. Mudlet reads
-- the text with lua_isstring, so a table (or anything else non-coercible)
-- raises rather than being tostring()-ed into the buffer, and the optional
-- second argument is read with getVerifiedBool — a non-boolean raises too
-- rather than being taken for its truthiness, since getting it backwards is
-- exactly the mistake that shows up as double-encoded text.
--
-- Armored across the bridge (see __mudlet_armor): with isUtf8 false the caller
-- is handing over bytes already in the game's encoding, which by definition are
-- not UTF-8 and would not survive the crossing as text.
do
    local _rawFeedTriggers = feedTriggers
    function feedTriggers(...)
        local top = select('#', ...)
        local data, isUtf8 = ...
        data = __mudlet_check_string(data, "feedTriggers", 1, "imitation game server text", top >= 1)
        if top > 1 then
            if type(isUtf8) ~= 'boolean' then
                error("feedTriggers: bad argument #2 type (Utf8Encoded as boolean is optional, got "
                    .. type(isUtf8) .. "!)", 2)
            end
        else
            isUtf8 = true
        end
        local err = _rawFeedTriggers(__mudlet_armor(data), isUtf8)
        if err ~= nil then
            -- the nesting cap is raised, as Mudlet's lua_error does; a feed
            -- refused under a chain already stopped is answered with nil
            if err:find("^feedTriggers stopped to prevent a crash") then error(err, 0) end
            return nil, err
        end
        return true
    end
end

-- announce(text [, processing]) hands text to a screen reader. The processing
-- style is the queueing policy the reader applies, and the list of them only
-- exists in this refusal — there is no getter for it — so dropping the names
-- from the message removes the documentation with them. Mudlet raises on all
-- three mistakes (unreadable text, unreadable style, unknown style) rather than
-- refusing quietly: a script that mis-announces is a script whose author cannot
-- hear that it did.
do
    local PROCESSING_KINDS = {"importantall", "importantmostrecent", "all", "mostrecent", "currentthenmostrecent"}
    local _raw = announce
    function announce(...)
        local top = select('#', ...)
        local text, processing = ...
        text = __mudlet_check_string(text, "announce", 1, "text to announce", top >= 1)
        if top > 1 then
            processing = __mudlet_check_string(processing, "announce", 2, "processing style")
            local known = false
            for _, kind in ipairs(PROCESSING_KINDS) do
                if processing == kind then known = true break end
            end
            if not known then
                error("announce: bad argument #2 type (processing should be one of "
                    .. table.concat(PROCESSING_KINDS, ", ") .. ", got " .. processing .. "!)", 2)
            end
            return _raw(text, processing)
        end
        return _raw(text)
    end
end

-- silenceLine([mode]) keeps game text from the screen reader: with no mode, the
-- line whose triggers are running; "on" every line until "off". nil is the same
-- as leaving the mode out only in that it changes nothing about continuous
-- silencing - it returns nothing either way. An unknown mode is refused softly
-- (nil, reason) and leaves the state alone; a mode that is not a string at all,
-- or a second argument, is a bug in the script and raises.
do
    local _raw = __silenceLine
    __silenceLine = nil
    function silenceLine(...)
        local top = select('#', ...)
        if top > 1 then
            error("silenceLine: at most one argument expected, got " .. top .. "!", 2)
        end
        local mode = ...
        if top == 0 then
            _raw()
            return
        end
        if mode == nil then
            return
        end
        if type(mode) ~= "string" then
            error("silenceLine: bad argument #1 type (mode as string expected, got " .. type(mode) .. "!)", 2)
        end
        if mode ~= "on" and mode ~= "off" then
            return nil, "silenceLine: bad argument #1 value (expected 'on' or 'off', got '" .. mode .. "')"
        end
        _raw(mode)
    end

    local _rawText = __silenceText
    __silenceText = nil
    -- silenceText(text) leaves text out of what is spoken of the current line
    function silenceText(...)
        local top = select('#', ...)
        if top ~= 1 then
            error("silenceText: exactly one argument expected, got " .. top .. "!", 2)
        end
        local text = ...
        if type(text) ~= "string" then
            error("silenceText: bad argument #1 type (text as string expected, got " .. type(text) .. "!)", 2)
        end
        _rawText(text)
    end
end

-- alert([seconds]) flashes for attention. The duration is optional, and zero is
-- a duration rather than a mistake — the boundary is where the refusal starts,
-- not "anything falsy". Mudlet raises on a negative one instead of clamping,
-- since a script asking for a negative flash has a bug either way and a silent
-- clamp hides it.
do
    local _raw = alert
    function alert(...)
        if select('#', ...) == 0 then return _raw() end
        local seconds = __mudlet_check_number((...), "alert", 1, "alert duration in seconds", true)
        -- NaN (0/0) is no duration either: it compares false with everything
        if seconds ~= seconds or seconds < 0 then
            error("alert: duration, in seconds, is optional but if given must be zero or greater.", 2)
        end
        return _raw(seconds)
    end
end

-- Mudlet sendGMCP(message [, what]) — same shape as sendATCP above: both
-- arguments are read with getVerifiedString (so a wrong type raises), and a
-- send with no live socket is a (nil, errMsg) refusal rather than a silent
-- no-op. GMCP_spec asserts these messages in full. So is a send before the
-- server has offered GMCP (cTelnet::isGMCPEnabled): nothing goes out, where it
-- used to frame the message for a server that never agreed to read one.
do
    local _raw = sendGMCP
    function sendGMCP(message, what)
        message = __mudlet_check_string(message, "sendGMCP", 1, "message")
        if what ~= nil and __mudlet_str(what) == nil then
            error("sendGMCP: bad argument #2 type (what as string is optional, got "
                .. type(what) .. "!)", 2)
        end
        if not __mudlet_is_connected() then
            return nil, "sendGMCP: not connected to game server - connect first before sending GMCP"
        end
        if not __mudlet_is_gmcp_enabled() then
            return nil, "sendGMCP: GMCP is not currently enabled"
        end
        _raw(message, what)
        return true
    end
end

-- Mudlet remainingTime(timerID|name) → seconds left, or (nil, errMsg): a live
-- timer that has been stopped reports "timer is inactive or expired", one that
-- never existed names the id/name it was asked for. Mudlet Web's engine answers -1
-- for every miss, which a script could not tell from a real remaining time.
do
    local _raw = remainingTime
    function remainingTime(idOrName)
        if type(idOrName) ~= 'number' and type(idOrName) ~= 'string' then
            error("remainingTime: bad argument #1 (timerID as number or timer name as"
                .. " string expected, got " .. type(idOrName) .. "!", 2)
        end
        local v = _raw(idOrName)
        -- Mudlet's two sentinels, kept apart because the messages differ and
        -- scripts match on them: -1 means the timer is there but not running,
        -- -2 means nothing of that id/name exists.
        if v == -1 then
            return nil, "remainingTime: timer is inactive or expired"
        end
        if v == nil or v == -2 then
            if type(idOrName) == 'number' then
                return nil, "remainingTime: number " .. idOrName .. " is not a valid timerID"
            end
            return nil, "remainingTime: timer named '" .. idOrName .. "' not found"
        end
        return v
    end
end

-- ── Secondary map views ────────────────────────────────────────────────────
-- Mudlet createMapView([areaID]) / closeMapView(viewID) / closeAllMapViews() /
-- getMapViewIds() / getMapViewInfo(viewID). Extra map windows so several areas
-- can be watched while the primary mapper follows the player.
do
    function createMapView(areaId)
        local r = __createMapView(areaId)
        if type(r) == 'string' then return nil, "createMapView: " .. r end
        return r
    end

    local _rawCloseMapView = closeMapView
    function closeMapView(viewId)
        if _rawCloseMapView(viewId) then return true end
        return nil, "closeMapView: view " .. tostring(viewId) .. " not found"
    end

    -- JS hands the id list over 0-indexed (wasmoon convention).
    function getMapViewIds()
        local raw = __getMapViewIds()
        local out, i = {}, 0
        if type(raw) == 'table' then
            while raw[i] ~= nil do out[i + 1] = raw[i]; i = i + 1 end
        end
        return out
    end

    function getMapViewInfo(viewId)
        local info = __getMapViewInfo(viewId)
        if info == nil then
            return nil, "getMapViewInfo: view " .. tostring(viewId) .. " not found"
        end
        -- Rebuilt off the wasmoon proxy so callers hold a plain Lua table.
        return {
            areaId = info.areaId,
            centeredRoomId = info.centeredRoomId,
            zoom = info.zoom,
            zLevel = info.zLevel,
        }
    end
end

-- ── Stylesheet and main-window argument contracts ──────────────────────────
do
    local _rawSetAppStyleSheet = setAppStyleSheet
    function setAppStyleSheet(css, tag)
        css = __mudlet_check_string(css, "setAppStyleSheet", 1, "style sheet")
        if tag ~= nil and __mudlet_str(tag) == nil then
            error("setAppStyleSheet: bad argument #2 type (tag as string is optional, got "
                .. type(tag) .. "!)", 2)
        end
        return _rawSetAppStyleSheet(css, tag)
    end

    local _rawSetProfileStyleSheet = setProfileStyleSheet
    function setProfileStyleSheet(css)
        css = __mudlet_check_string(css, "setProfileStyleSheet", 1, "style sheet")
        return _rawSetProfileStyleSheet(css)
    end

    local _rawSetMainWindowSize = setMainWindowSize
    function setMainWindowSize(width, height)
        width = __mudlet_check_number(width, "setMainWindowSize", 1, "width")
        height = __mudlet_check_number(height, "setMainWindowSize", 2, "height")
        -- TLuaInterpreter::setMainWindowSize: true, or the refusal when the
        -- profile has no main window to size.
        if _rawSetMainWindowSize(width, height) then return true end
        return nil, "the profile has no main window"
    end

    -- saveWindowLayout answers true/false, or the refusal it gives while a
    -- load is running (a handler the load raised asked for it).
    local _rawSaveWindowLayout = saveWindowLayout
    function saveWindowLayout()
        local r = _rawSaveWindowLayout()
        if type(r) == 'string' then return nil, r end
        return r
    end
end

-- ── saveMap / loadMap ──────────────────────────────────────────────────────
-- Both take an optional path. Lua coerces a number to a string, so saveMap(42)
-- writes a map named "42" — but a table is a mistake and raises, and so does a
-- format version that is not a number. A save that simply could not be written
-- answers false rather than raising: it reports success, not an error flag.
do
    local function mapPath(who, location, argno)
        if location == nil then return nil end
        local t = type(location)
        if t ~= 'string' and t ~= 'number' then
            error(who .. ": bad argument #" .. argno .. " type (location as string expected, got "
                .. t .. "!)", 3)
        end
        return tostring(location)
    end

    function saveMap(location, formatVersion)
        local path = mapPath("saveMap", location, 1)
        local version = formatVersion ~= nil and __mudlet_int(formatVersion) or nil
        if formatVersion ~= nil and version == nil then
            error("saveMap: bad argument #2 type (format version as number expected, got "
                .. type(formatVersion) .. "!)", 2)
        end
        return __saveMap(path, formatVersion) and true or false
    end

    -- The XML importer says why it failed; the binary reader only says whether
    -- it worked, which is the distinction Mudlet draws too.
    function loadMap(location)
        local path = mapPath("loadMap", location, 1)
        -- The XML text is read here rather than on the JS side: an XML map may
        -- live outside the profile filesystem (the busted corpus keeps its
        -- fixture in the read-only /lua/ namespace), and io.open sees both.
        local xml
        if path and path:lower():sub(-4) == ".xml" then
            -- A bare name is resolved against the profile directory, as saveMap
            -- and loadMap resolve theirs, and the refusal names where it looked.
            if path:sub(1, 1) ~= "/" then path = getMudletHomeDir() .. "/" .. path end
            local f = io.open(path, "r")
            if not f then
                -- Host::importMapFile's wording, on one line like every refusal
                return nil, 'loadMap: bad argument #1 value (filename used: "' .. path .. '" was not found).'
            end
            xml = f:read("*a")
            f:close()
        end
        local r = __loadMap(path, xml)
        if type(r) == 'string' then return nil, r end
        return r and true or false
    end
end

-- Desktop's exit weight filter runs while the routing graph is built, and a map
-- info contributor while the map is painted, both holding raw room and area
-- pointers across the script (TMap::ScriptCallbackScope). So from inside either
-- one these refuse with csmMapInUseByCallback (TLuaInterpreterMapper.cpp), after
-- their own argument checks and before touching anything. Mudlet Web frees
-- nothing under the script, but a script that deletes the map from a filter
-- works on one client and not the other otherwise.
do
    local MAP_IN_USE = "rooms and areas cannot be deleted, nor the map replaced,"
        .. " from inside an exit weight filter or map info callback"

    local _deleteRoom = deleteRoom
    function deleteRoom(id, ...)
        -- getVerifiedInt raises first; an id below one is refused before the
        -- guard is reached, a missing room after it
        local n = __mudlet_int(id)
        local invalid = n and ("number %d is not a valid roomID"):format(n)
        if n ~= nil and n <= 0 then return nil, invalid end
        if n ~= nil and __mudlet_map_callback_busy() then return nil, MAP_IN_USE end
        if n ~= nil and not roomExists(n) then return nil, invalid end
        return _deleteRoom(id, ...)
    end

    local _deleteArea = deleteArea
    function deleteArea(...)
        if __mudlet_map_callback_busy() then return nil, MAP_IN_USE end
        return _deleteArea(...)
    end

    local _deleteMap = deleteMap
    function deleteMap(...)
        if __mudlet_map_callback_busy() then return nil, MAP_IN_USE end
        return _deleteMap(...)
    end

    -- the path is read (and a wrong type raised) before the guard
    local _loadMap = loadMap
    function loadMap(location, ...)
        if (location == nil or __mudlet_str(location) ~= nil) and __mudlet_map_callback_busy() then
            return nil, MAP_IN_USE
        end
        return _loadMap(location, ...)
    end

    local _loadJsonMap = loadJsonMap
    function loadJsonMap(...)
        if __mudlet_map_callback_busy() then return nil, MAP_IN_USE end
        return _loadJsonMap(...)
    end
end

-- ── Nested areas, and the map's load/delete events ─────────────────────────
-- setAreaParent / getAreaParent / getAreaChildren (TLuaInterpreterMapper.cpp),
-- with sysAreaParentChanged(areaID, oldParent, newParent) for every change —
-- nil for the top level — including the children a deleteArea moves up to the
-- deleted area's own parent. sysMapLoaded follows a map that loaded (binary,
-- XML or JSON) and sysMapDeleted a deleteMap(), as TMap raises them. Wrapped
-- here, after the callback guards above, so that a refused call raises nothing.
do
    local function verifiedInt(fn, argno, what, value)
        local n = __mudlet_int(value)
        if n == nil then
            error(("%s: bad argument #%d type (%s as number expected, got %s!)"):format(
                fn, argno, what, type(value)), 3)
        end
        return n
    end

    local function fromArray(raw)
        local out = {}
        if type(raw) ~= 'table' then return out end
        if raw[0] ~= nil then
            local i = 0
            while raw[i] ~= nil do out[#out + 1] = raw[i]; i = i + 1 end
        else
            for _, v in ipairs(raw) do out[#out + 1] = v end
        end
        return out
    end

    local function invalidArea(id) return ("number %d is not a valid areaID"):format(id) end

    function setAreaParent(areaId, parentId)
        areaId = verifiedInt("setAreaParent", 1, "areaID", areaId)
        if parentId ~= nil then
            parentId = verifiedInt("setAreaParent", 2, "parent areaID {nil for the top level}", parentId)
        end
        local r = __setAreaParent(areaId, parentId)
        local result = r.result
        if result == 'changed' then
            raiseEvent("sysAreaParentChanged", areaId, r.oldParent, parentId)
            return true
        elseif result == 'unchanged' then
            return true
        elseif result == 'noSuchArea' then
            return nil, invalidArea(areaId)
        elseif result == 'noSuchParent' then
            return nil, "parent " .. invalidArea(parentId)
        elseif result == 'ownParent' then
            return nil, "an area cannot be its own parent"
        elseif result == 'defaultAreaAsParent' then
            return nil, "the default area cannot have other areas nested in it"
        elseif result == 'defaultAreaNested' then
            return nil, "the default area cannot be nested in another area"
        end
        return nil, ("area %d is inside area %d, so it cannot be its parent"):format(parentId, areaId)
    end

    function getAreaParent(areaId)
        areaId = verifiedInt("getAreaParent", 1, "areaID", areaId)
        local parent = __getAreaParent(areaId)
        if parent == false then return nil, invalidArea(areaId) end
        return parent
    end

    function getAreaChildren(areaId, recursive)
        if areaId ~= nil then
            areaId = verifiedInt("getAreaChildren", 1, "areaID {nil for the top level}", areaId)
        end
        if recursive ~= nil and type(recursive) ~= 'boolean' then
            error(("getAreaChildren: bad argument #2 type (recursive as boolean expected, got %s!)"):format(
                type(recursive)), 2)
        end
        if areaId ~= nil and not __areaExists(areaId) then return nil, invalidArea(areaId) end
        return fromArray(__getAreaChildren(areaId, recursive == true))
    end

    -- TRoomDB::afterAreaRemoved: each child moved up is reported once the area
    -- is gone, unless a handler has since replaced or cleared the map, or moved
    -- that child on itself (which reported its own move).
    local _deleteArea = deleteArea
    function deleteArea(...)
        __takeAreaReparent()
        local ok, err = _deleteArea(...)
        local moved = __takeAreaReparent()
        if ok and moved then
            for _, child in ipairs(fromArray(moved.children)) do
                if __mapGeneration() ~= moved.generation then break end
                if __getAreaParent(child) == moved.parentId then
                    raiseEvent("sysAreaParentChanged", child, moved.areaId, moved.parentId)
                end
            end
        end
        if ok then return ok end
        return ok, err
    end

    local _deleteMap = deleteMap
    function deleteMap(...)
        local ok, err = _deleteMap(...)
        if ok then
            raiseEvent("sysMapDeleted")
            return ok
        end
        return ok, err
    end

    local _loadMap = loadMap
    function loadMap(...)
        local ok, err = _loadMap(...)
        if ok then
            raiseEvent("sysMapLoaded")
            return ok
        end
        return ok, err
    end

    local _loadJsonMap = loadJsonMap
    function loadJsonMap(...)
        local ok, err = _loadJsonMap(...)
        if ok then
            raiseEvent("sysMapLoaded")
            return ok
        end
        return ok, err
    end
end

-- ── IRC configuration ──────────────────────────────────────────────────────
-- get/setIrcNick, get/setIrcServer, get/setIrcChannels. Mudlet Web has no IRC
-- client — that is a separate service a browser tab cannot reach — but the
-- settings are ordinary profile data, and Mudlet stores them whether or not
-- its client has ever been opened. So these round-trip for real, through the
-- same config bag getConfig("ircPassword") reads. A script that configures IRC
-- and reads it back gets its answers; only connecting is unavailable.
do
    local function channelList()
        local out = {}
        for name in tostring(getConfig("ircChannels") or ""):gmatch("%S+") do
            out[#out + 1] = name
        end
        return out
    end

    -- ── What may go on an IRC wire ─────────────────────────────────────────
    -- A CR or an LF ends an IRC command and a NUL may not appear in one at
    -- all, so text holding any of them cannot be sent as it stands: the server
    -- reads a second, caller-chosen command out of a single send. The realistic
    -- caller here is a script relaying what a game server said to a channel,
    -- which would hand the game the choice of command (upstream #10770).
    --
    -- Refused rather than stripped: a stripped message is not the one the
    -- caller asked to send and nothing would say so, whereas a refusal leaves
    -- the caller holding the text to split itself, which is what the protocol
    -- wants anyway. The formatting codes an IRC message may legitimately carry
    -- (bold, colour, the CTCP delimiter) are left alone — only what the line
    -- protocol itself forbids is refused.
    local function breaksIrcLine(text)
        return text:find("[\r\n%z]") ~= nil
    end

    -- A nick and a channel name are each a single IRC parameter, and a
    -- parameter ends at the first space.
    local function hasSpace(text)
        return text:find("%s") ~= nil
    end

    -- A refusal that quotes the text it is refusing must not break its own line
    -- doing it, and a game server can make that text arbitrarily long.
    local function escapedForError(text)
        local escaped = (text:gsub("%z", "\\0"):gsub("\r", "\\r"):gsub("\n", "\\n"))
        if #escaped > 40 then escaped = escaped:sub(1, 40) .. "..." end
        return escaped
    end

    -- TIrcClient::validIrcChannelName: an RFC 2811 prefix, and nothing that
    -- would split the name in the space-joined store or the comma-joined JOIN.
    local function validChannelName(name)
        return name:find("^[#&+!]") ~= nil and not hasSpace(name) and not breaksIrcLine(name)
            and not name:find(",", 1, true)
    end

    -- Why TIrcClient's writer for `key` refuses `value`, or nil when it takes
    -- it — or when `key` is not an IRC setting at all. A value its reader would
    -- replace or skip is refused rather than reported as saved.
    function __mudlet_irc_config_problem(key, value)
        local text = __mudlet_str(value)
        if key == "ircHostName" then
            if text == "" then return "hostname must not be empty" end
            if hasSpace(text) or breaksIrcLine(text) then
                return 'hostname "' .. escapedForError(text) .. '" must not hold a space or a line break'
            end
        elseif key == "ircNickName" then
            if text == "" then return "nick must not be empty" end
            if hasSpace(text) or breaksIrcLine(text) then
                return 'nick name "' .. escapedForError(text)
                    .. '" must be a single word, without a line break or a null character'
            end
        elseif key == "ircPassword" then
            if breaksIrcLine(text) then return "password must not contain a line break or a null character" end
        elseif key == "ircChannels" then
            local names = {}
            for name in text:gmatch("[^ ]+") do names[#names + 1] = name end
            if #names == 0 then return "no (valid) channel names provided" end
            for _, name in ipairs(names) do
                if not validChannelName(name) then
                    return 'channel name "' .. escapedForError(name)
                        .. '" must start with #, &, + or ! and hold no space or comma'
                end
            end
        end
        return nil
    end

    -- dlgIRC::validateMsgArguments: what goes out is one command whose
    -- parameters are separated by spaces and ended by a CR LF, so either
    -- argument carrying one of those separators makes the server read more than
    -- was meant. Answers (true) or (false, reason).
    local function validateMsgArguments(target, message)
        if target == "" then
            return false, "no target given, name the channel or the nick to send the message to"
        end
        if breaksIrcLine(target) then
            return false, 'target "' .. escapedForError(target)
                .. '" must not contain a line break or a null character'
        end
        -- a comma-separated list of targets is still one PRIVMSG in the
        -- protocol, so it is allowed — but every name in that list has to be a
        -- name
        for name in (target .. ","):gmatch("([^,]*),") do
            if name == "" then
                return false, 'target "' .. escapedForError(target) .. '" has an empty name in its list'
            end
            if hasSpace(name) then
                return false, 'target "' .. escapedForError(name)
                    .. '" must be a channel or a nick name, which holds no spaces'
            end
            if name:sub(1, 1) == ":" then
                return false, 'target "' .. escapedForError(name) .. '" must not start with a colon'
            end
        end
        if message == "" then
            return false, "no message given to send"
        end
        if breaksIrcLine(message) then
            return false, 'message "' .. escapedForError(message)
                .. '" must not contain a line break or a null character'
        end
        return true
    end

    -- dlgIRC::validateIrcPassword: this goes out as the trailing parameter of
    -- "PASS :<password>", so an injected line could hold spaces too. The
    -- password itself is never quoted back.
    local function validateIrcPassword(password)
        if breaksIrcLine(password) then
            return false, "password must not contain a line break or a null character"
        end
        return true
    end

    -- The one genuinely unavailable half: there is no client, so nothing is
    -- connected and nothing can be restarted or sent. Each says so the way
    -- Mudlet does when its own client isn't up.
    function getIrcConnectedHost()
        return false, "no client active"
    end

    local _rawRestartIrc = restartIrc
    function restartIrc()
        _rawRestartIrc()
        return false
    end

    local _rawSendIrc = sendIrc
    function sendIrc(target, message)
        target = __mudlet_check_string(target, "sendIrc", 1, "target")
        message = __mudlet_check_string(message, "sendIrc", 2, "message")
        -- Judged before anything else happens, as Mudlet judges it before the
        -- call can bring an IRC client into being: a send that cannot go out
        -- is refused rather than half-made.
        local ok, why = validateMsgArguments(target, message)
        if not ok then return nil, "sendIrc: " .. why end
        _rawSendIrc(target, message)
        return false, "no client active"
    end

    function getIrcNick()
        return getConfig("ircNick")
    end

    function getIrcServer()
        return getConfig("ircHost"), getConfig("ircPort"), getConfig("ircSecure") and true or false
    end

    function getIrcChannels()
        return channelList()
    end

    function setIrcNick(nick)
        nick = __mudlet_check_string(nick, "setIrcNick", 1, "nick")
        if nick == "" then return nil, "nick must not be empty" end
        -- What is stored here goes on the wire as "NICK <nick>" when the client
        -- registers, and only the first space-separated word of it is taken —
        -- which leaves a line break inside that word free to end the NICK and
        -- start a command of the storer's choosing.
        if breaksIrcLine(nick) or hasSpace(nick) then
            return nil, 'unable to save nick name, reason: nick name "' .. escapedForError(nick)
                .. '" must be a single word, without a line break or a null character'
        end
        setConfig("ircNick", nick)
        return true
    end

    function setIrcServer(...)
        local n = select('#', ...)
        local hostName, port, secure, password = ...
        hostName = __mudlet_check_string(hostName, "setIrcServer", 1, "hostname")
        if hostName == "" then return nil, "hostname must not be empty" end
        if port ~= nil then
            local num = __mudlet_int(port)
            if num == nil then
                error("setIrcServer: bad argument #2 type (port number {default = 6667} as number"
                    .. " is optional, got " .. type(port) .. "!)", 2)
            end
            port = num
            if port < 1 or port > 65535 then
                return nil, "invalid port number " .. tostring(port)
                    .. " given, if supplied it must be in range 1 to 65535"
            end
        else
            port = 6667
        end
        if secure ~= nil and type(secure) ~= 'boolean' then
            error("setIrcServer: bad argument #3 type (secure {default = false} as boolean is"
                .. " optional, got " .. type(secure) .. "!)", 2)
        end
        -- An omitted password — and a nil one, which every optional argument
        -- here treats the same way — leaves the stored password alone: a call
        -- that only changes the host or the port must not drop a credential it
        -- was never given. Clearing one is asking for it, with "".
        local passwordGiven = n > 3 and password ~= nil
        if passwordGiven then
            local secret = __mudlet_str(password)
            if secret == nil then
                error("setIrcServer: bad argument #4 type (server password as string is optional, got "
                    .. type(password) .. "!)", 2)
            end
            password = secret
        end
        -- Everything that can be judged without touching the profile is judged
        -- here, before the first write: setIrcServer stores either all of what
        -- it was given or none of it, and a password refused after the host and
        -- port had been written would leave the new server address paired with
        -- the old credential.
        local hostProblem = __mudlet_irc_config_problem("ircHostName", hostName)
        if hostProblem then return nil, "unable to save hostname, reason: " .. hostProblem end
        if passwordGiven then
            local ok, why = validateIrcPassword(password)
            if not ok then return nil, "unable to save password, reason: " .. why end
        end
        setConfig("ircHost", hostName)
        setConfig("ircPort", port)
        setConfig("ircSecure", secure and true or false)
        if passwordGiven then setConfig("ircPassword", password) end
        return true
    end

    -- A channel name starts with #, &, + or !, and can hold neither a space nor a
    -- comma: the stored list is space-joined and the JOIN command comma-joined,
    -- so a name carrying either came back as two channels (upstream #9789).
    -- Anything unusable is dropped, and a list with nothing left is refused.
    function setIrcChannels(channels)
        if type(channels) ~= 'table' then
            error("setIrcChannels: bad argument #1 type (channels as table expected, got "
                .. (channels == nil and 'no value' or type(channels)) .. "!)", 2)
        end
        local kept = {}
        for _, name in pairs(channels) do
            if type(name) == 'string' and validChannelName(name) then
                kept[#kept + 1] = name
            end
        end
        if #kept == 0 then return nil, "no (valid) channel names provided" end
        setConfig("ircChannels", table.concat(kept, " "))
        return true
    end
end

-- Mudlet resetBackgroundImage([window] [, fullWindow]) → true, or (nil, errMsg)
-- for a console nothing answers to and for asking a miniconsole to reset a full
-- window background it does not have. The JS side hands the message back.
do
    local _raw = resetBackgroundImage
    function resetBackgroundImage(...)
        local r = _raw(...)
        if type(r) == 'string' then return nil, r end
        return r
    end
end

-- Mudlet closeUserWindow(name). Despite the name it closes any CONSOLE — the
-- lookup is Host::closeWindow's mSubConsoleMap, which holds miniconsoles and
-- buffers alongside user windows. A label is the one thing it leaves alone,
-- those living in a map of their own; only hideWindow reaches one.
-- It answers true, or (nil, why) for a name nothing wears or a window of a
-- kind it cannot close (Host::closeWindow, windowNotFoundOrUnsupported).
function closeUserWindow(name)
    name = __mudlet_check_string(name, "closeUserWindow", 1, "name")
    local err = __mudlet_console_refusal(name, true)
    if err then return nil, err end
    hideWindow(name)
    return true
end

-- Mudlet setBackgroundImage([window,] path [, mode [, fullWindow]]). GUIUtils'
-- wrapper translates a mode NAME through mudlet.BgImageMode and passes anything
-- it doesn't recognise straight through, so a bad name arrives here as a string
-- and has to be refused. The mode's range and the full-window rules are
-- ScriptingAPI.setBackgroundImage's, in desktop's order.
do
    local _rawSetBackgroundImage = setBackgroundImage
    function setBackgroundImage(...)
        local n = select('#', ...)
        local args = { ... }
        local modePos = n
        if type(args[n]) == 'boolean' then modePos = n - 1 end
        local mode = args[modePos]
        -- Only the (window, path, mode[, fullWindow]) form definitely carries a
        -- mode. Two arguments are ambiguous — (path, mode) and (window, path)
        -- look alike — and a label's setBackgroundImage(name, path) must not
        -- have its path read as a mode name.
        if modePos >= 3 and mode ~= nil then
            local modeNum = __mudlet_int(mode)
            if modeNum == nil then
                error("setBackgroundImage: bad argument #" .. modePos
                    .. " type (mode as number expected, got " .. type(mode) .. "!)", 2)
            end
            args[modePos] = modeNum
        end
        local r = _rawSetBackgroundImage(unpack(args, 1, n))
        if type(r) == 'string' then return nil, r end
        return r
    end
end

-- ── Whose windows these are ────────────────────────────────────────────────
-- Desktop records the packages whose code made each window, or set a border,
-- the main background image or a style sheet (TWindowRegistry), and the phone
-- layout leaves out what only packages not made for a phone drew. The stack
-- goes to JS as it is; ScriptingEngine.packagesOfCaller reads it as desktop's
-- packagesOfCaller reads its own.
do
    local rawGetinfo = __mudlet_rawGetinfo

    -- The stack from the caller of the function calling this, as source, what pairs
    local function callerFrames()
        local out, n, level = {}, 0, 3
        while true do
            local info = rawGetinfo(level, "S")
            if info == nil then break end
            out[n + 1], out[n + 2] = info.source or "", info.what or ""
            n, level = n + 2, level + 1
        end
        return unpack(out, 1, n)
    end

    local function packed(...) return { n = select('#', ...), ... } end

    -- Two leading strings are the parented form, which names the widget second
    local function createdName(a, b)
        if type(a) == 'string' and type(b) == 'string' then return b end
        return a
    end
    local function firstArgument(a) return a end

    -- A window there before the call keeps the makers it had
    local function notingMaker(raw, kind, nameOf)
        return function(...)
            local name = nameOf(...)
            local existed = type(name) ~= 'string' or __mudlet_madeExists(kind, name)
            local r = packed(raw(...))
            if not existed and __mudlet_madeExists(kind, name) then
                __mudlet_madeBy(kind, name, callerFrames())
            end
            return unpack(r, 1, r.n)
        end
    end
    createLabel       = notingMaker(createLabel,       'label',       createdName)
    createMiniConsole = notingMaker(createMiniConsole, 'window',      createdName)
    openUserWindow    = notingMaker(openUserWindow,    'window',      firstArgument)
    createScrollBox   = notingMaker(createScrollBox,   'scrollBox',   createdName)
    createCommandLine = notingMaker(createCommandLine, 'commandLine', createdName)

    local function notingLook(raw, looks, onMain)
        return function(...)
            local r = packed(raw(...))
            if r[1] and (onMain == nil or onMain(...)) then
                __mudlet_lookSetBy(looks, callerFrames())
            end
            return unpack(r, 1, r.n)
        end
    end
    local function isMain(name) return name == nil or name == '' or name == 'main' end
    setBorderTop    = notingLook(setBorderTop,    'borderTop')
    setBorderRight  = notingLook(setBorderRight,  'borderRight')
    setBorderBottom = notingLook(setBorderBottom, 'borderBottom')
    setBorderLeft   = notingLook(setBorderLeft,   'borderLeft')
    setBorderSizes  = notingLook(setBorderSizes,  'borderTop,borderRight,borderBottom,borderLeft')
    setAppStyleSheet     = notingLook(setAppStyleSheet,     'appStyleSheet')
    setProfileStyleSheet = notingLook(setProfileStyleSheet, 'profileStyleSheet')
    setBackgroundImage = notingLook(setBackgroundImage, 'backgroundImage', function(a, b)
        return type(b) ~= 'string' or isMain(a)
    end)
    resetBackgroundImage = notingLook(resetBackgroundImage, 'backgroundImage', function(a)
        return type(a) ~= 'string' or isMain(a)
    end)
end

-- ── Widget state getters ───────────────────────────────────────────────────
-- The read-back half of setCmdLineStyleSheet / enableScrollBar /
-- setMapWindowTitle / resizeMapWidget: a script that wants to put a widget back
-- the way it found it has to be able to find out how it was.
do
    function getCmdLineStyleSheet(cmdLineName)
        -- Any command line found by name: a createCommandLine one, or a
        -- console's own once enableCommandLine has given it one.
        if __mudlet_cmdline_missing(cmdLineName) then
            return nil, "command-line name '" .. tostring(cmdLineName) .. "' not found"
        end
        return __getCmdLineStyleSheet(cmdLineName)
    end

    -- The map widget is a single window, so these take no name; both refuse
    -- when it isn't open rather than answering for a widget that isn't there.
    function getMapWindowTitle()
        local title = __getMapWindowTitle()
        if title == nil then return nil, "no floating/dockable type map window found" end
        return title
    end

    -- Mudlet takes the dock position as one of "f" (floating) or "l"/"r"/"t"/
    -- "b", or the full word for any of them in any case (Host::openMapWidget
    -- lowercases it first), and "" just shows the widget. Anything else is
    -- refused rather than quietly picking a side — Geyser.Mapper:setDockPosition
    -- passes whatever it was handed straight through, so this is where a typo
    -- has to be caught.
    local DOCK_POSITIONS = {
        [''] = true,
        f = true, floating = true, l = true, left = true, r = true, right = true,
        t = true, top = true, b = true, bottom = true,
    }
    local _rawOpenMapWidget = openMapWidget
    function openMapWidget(...)
        local n = select('#', ...)
        local a = ...
        if n == 1 and type(a) == 'string' then
            if not DOCK_POSITIONS[a:lower()] then
                -- Host::openMapWidget's wording, naming the area lowercased
                -- as it is by the time Mudlet looks at it
                return nil, 'docking option "' .. a:lower() .. '" not available. available docking options are'
                    .. ' "t" top, "b" bottom, "r" right, "l" left and "f" floating'
            end
        end
        return _rawOpenMapWidget(...)
    end

    -- Both refuse a widget that isn't open, in the same words as the getters:
    -- retitling a map window that was closed used to report success on a
    -- change nobody could see.
    local _rawSetMapWindowTitle = setMapWindowTitle
    function setMapWindowTitle(title)
        if __getMapWindowTitle() == nil then
            return nil, "no floating/dockable type map window found"
        end
        return _rawSetMapWindowTitle(title) and true or false
    end

    function resetMapWindowTitle()
        return setMapWindowTitle("")
    end

    -- Closing a widget that is already closed is a distinct answer from
    -- closing one that was open: a script that toggles the map needs to be
    -- able to tell "I closed it" from "there was nothing to close".
    local _rawCloseMapWidget = closeMapWidget
    function closeMapWidget()
        if _rawCloseMapWidget() then return true end
        return nil, "map widget already closed"
    end

    function getMapWidgetGeometry()
        local g = __getMapWidgetGeometry()
        if g == nil then return nil, "no floating/dockable type map window found" end
        return g[0], g[1], g[2], g[3]
    end
end

-- ── Label movies ───────────────────────────────────────────────────────────
-- Mudlet's QMovie family: setMovie / startMovie / pauseMovie / scaleMovie /
-- setMovieSpeed / setMovieFrame. All six name a label first and refuse the
-- same three ways, and every refusal used to come back as a bare false — which
-- a caller cannot tell from "the frame you asked for isn't there", the one
-- legitimate false (setMovieFrame's). setMovie words its own label lookup
-- differently from the other five, and upstream's spec pins both.
do
    local function checkLabel(who, name)
        if __mudlet_str(name) == nil then
            error(who .. ": bad argument #1 type (label name as string expected, got "
                .. type(name) .. "!)", 3)
        end
        if name == '' then
            return "label name cannot be an empty string"
        end
        return nil
    end

    local _rawSetMovie = setMovie
    function setMovie(labelName, path)
        local err = checkLabel("setMovie", labelName)
        if err then return nil, err end
        labelName = __mudlet_str(labelName)
        local moviePath = __mudlet_str(path)
        if moviePath == nil then
            error("setMovie: bad argument #2 type (movie path as string expected, got "
                .. type(path) .. "!)", 2)
        end
        path = moviePath
        if __windowType(labelName) ~= 'label' then
            return nil, "label '" .. tostring(labelName) .. "' does not exist"
        end
        if _rawSetMovie(labelName, path) then return true end
        return nil, "no valid movie found at '" .. path .. "'"
    end

    -- The other five share a label lookup, so they share its wording too, and
    -- each reports "there is no movie here" separately from "there is no label".
    local function movieGuard(fn, who, checkArg)
        return function(labelName, ...)
            local err = checkLabel(who, labelName)
            if err then return nil, err end
            labelName = __mudlet_str(labelName)
            local n = select('#', ...)
            local args = { ... }
            if __windowType(labelName) ~= 'label' then
                return nil, 'label "' .. tostring(labelName) .. '" not found'
            end
            -- The movie is looked up with the label, before the rest of the
            -- arguments are checked: a missing one is reported rather than a
            -- bad argument raised.
            if not __hasMovie(labelName) then
                return nil, "no movie found at label '" .. tostring(labelName) .. "'"
            end
            if checkArg then
                -- The checker hands back the converted value, and the coerced
                -- list is what the binding is called with.
                local bad, coerced = checkArg(who, args[1])
                if bad then error(bad, 2) end
                if coerced ~= nil then args[1] = coerced end
            end
            local r = fn(labelName, unpack(args, 1, n))
            -- setMovieFrame's false is a real answer (no such frame); the rest
            -- only fail for reasons already ruled out above.
            if r == false then return false end
            return true
        end
    end

    local function numberArg(what)
        return function(who, v)
            local num = __mudlet_int(v)
            if num == nil then
                return who .. ": bad argument #2 type (" .. what .. " as number expected, got "
                    .. type(v) .. "!)"
            end
            return nil, num
        end
    end

    startMovie    = movieGuard(startMovie, "startMovie")
    pauseMovie    = movieGuard(pauseMovie, "pauseMovie")
    setMovieSpeed = movieGuard(setMovieSpeed, "setMovieSpeed", numberArg("speed percentage"))
    setMovieFrame = movieGuard(setMovieFrame, "setMovieFrame", numberArg("frame number"))
    scaleMovie    = movieGuard(scaleMovie, "scaleMovie", function(who, v)
        if v ~= nil and type(v) ~= 'boolean' then
            return who .. ": bad argument #2 type (autoscale as boolean is optional, got "
                .. type(v) .. "!)"
        end
    end)
end

-- Mudlet getMudletInfo() prints its diagnostic block and returns nothing at
-- all; the binding's own `nil` would make select('#', getMudletInfo()) == 1.
do
    local _rawGetMudletInfo = getMudletInfo
    function getMudletInfo()
        _rawGetMudletInfo()
    end
end

-- Mudlet insertHTML(text) — a thin alias for insertText(). The name (and the
-- wiki) promise the markup is rendered, but upstream hands the text straight
-- through, so it lands as literal characters; upstream's own spec marks that
-- pending rather than pinning it as the contract, and Mudlet Web matches the
-- behaviour rather than the name.
function insertHTML(text)
    text = __mudlet_check_string(text, "insertHTML", 1, "text")
    insertText(text)
end

-- Mudlet getProcessID() — the OS process id, used by scripts that shell out or
-- name a temp file after the running client. A browser tab has no pid, so this
-- answers a stable per-tab number instead: unique among the tabs this browser
-- has open, constant for the life of this one, and positive, which is every
-- property a script can actually rely on.
do
    local id = __mudlet_processId()
    function getProcessID()
        return id
    end
end

-- ── send / raiseGlobalEvent argument contracts ─────────────────────────────
do
    -- Mudlet registers send() from its C++ sendRaw(), but its complaints are
    -- named "send" (not __func__), so they name the function a script called.
    -- The second argument, once given, has to be a boolean; an explicit nil
    -- counts as leaving it out, so a wrapper can pass its own optional
    -- argument straight on.
    local _rawSend = send
    function send(...)
        local n = select('#', ...)
        local text, echo = ...
        if type(text) ~= 'string' and type(text) ~= 'number' then
            error("send: bad argument #1 type (command as string expected, got "
                .. (n < 1 and 'no value' or type(text)) .. "!)", 2)
        end
        if echo == nil then
            return _rawSend(text)
        end
        if type(echo) ~= 'boolean' then
            error("send: bad argument #2 type (showOnScreen as boolean is optional, got "
                .. type(echo) .. "!)", 2)
        end
        return _rawSend(...)
    end

    -- Denies the command a sysDataSendRequest handler is vetting and returns
    -- nothing. Outside such a handler there is no command to deny: desktop
    -- answers nil and a message, and the next send goes out as normal.
    local _rawDeny = __mudlet_denyCurrentSend
    function denyCurrentSend()
        if not _rawDeny() then
            return nil, "denyCurrentSend: no command to deny, call it from a sysDataSendRequest event handler"
        end
    end

    -- The event name is checked before anything is packed, so a refusal cannot
    -- strand a half-built event.
    local _rawRaiseGlobalEvent = raiseGlobalEvent
    function raiseGlobalEvent(...)
        if select('#', ...) < 1 then
            error("raiseGlobalEvent: missing argument #1 (eventName as, probably, a string expected!)", 2)
        end
        local n = select('#', ...)
        local args = { ... }
        for i = 1, n do
            local v = args[i]
            local t = type(v)
            if t ~= 'string' and t ~= 'number' and t ~= 'boolean' and t ~= 'nil' then
                error("raiseGlobalEvent: bad argument #" .. i
                    .. " type (boolean, number, string or nil expected, got a " .. t .. "!)", 2)
            end
            if i == 1 then
                if t == 'number' then
                    args[1] = string.format('%.17g', v)
                elseif t == 'boolean' then
                    args[1] = v and '1' or '0'
                end
            end
        end
        return _rawRaiseGlobalEvent(unpack(args, 1, n))
    end
end

-- ── Button state ───────────────────────────────────────────────────────────
-- setButtonState/getButtonState take a button by name OR by item ID, and Mudlet
-- has a different answer for each way of getting it wrong. They are all here
-- rather than in JS because the wordings are the contract — a script branches on
-- "is not a push-down button" quite differently from "no button ... found" — and
-- because only Lua can return the (nil, msg) pair they use to say so.
--
-- An item ID is the one findItems() hands out (getTActionFromIdOrName rounds it).
do
    local function buttonTarget(who, ref, argIndex)
        local t = type(ref)
        if t == 'number' then
            -- qRound into an int: NaN, or a number that rounds past int's
            -- range, matches no item, and is reported as it was given
            if ref ~= ref or ref >= 2147483647.5 or ref <= -2147483648.5 then
                local text = ref ~= ref and "nan" or ref == math.huge and "inf"
                    or ref == -math.huge and "-inf" or tostring(ref)
                return nil, "no button item with ID " .. text .. " found"
            end
            local id = ref >= 0 and math.floor(ref + 0.5) or math.ceil(ref - 0.5)
            if id < 0 then
                return nil, "item ID (" .. id .. ") invalid, it must be equal or greater than zero"
            end
            local kind = __mudlet_button_kind(id)
            if kind == 'missing' then
                return nil, "no button item with ID " .. id .. " found"
            end
            if kind ~= 'pushdown' then
                return nil, "item ID with " .. id .. " is not a push-down button"
            end
            return id
        end
        if t ~= 'string' then
            error(who .. ": bad argument #" .. argIndex .. " type (button name as string or item ID as"
                .. " number expected, got " .. t .. "!)", 3)
        end
        if ref == '' then
            return nil, "item name must not be an empty string"
        end
        local kind = __mudlet_button_kind(ref)
        if kind == 'missing' then
            return nil, "no button item with name '" .. ref .. "' found"
        end
        if kind ~= 'pushdown' then
            return nil, "item with name '" .. ref .. "' is not a push-down button"
        end
        return ref
    end

    function getButtonState(...)
        -- With no argument at all this is a different question: Mudlet answers
        -- the console's own mButtonState, which is 1 or 2 rather than a boolean
        -- and which only a real click writes — 2 when the clicked button went
        -- down, 1 when it came up or was a plain button.
        if select('#', ...) == 0 then return __mudlet_clicked_button_state() end
        local name, err = buttonTarget("getButtonState", ..., 1)
        if not name then return nil, err end
        return __getButtonState(name) and true or false
    end

    function setButtonState(ref, state, ...)
        if select('#', ...) > 0 or (state ~= nil and type(state) ~= 'boolean') then
            error("setButtonState: bad argument #2 type (state as boolean expected, got "
                .. type(state) .. "!)", 2)
        end
        local name, err = buttonTarget("setButtonState", ref, 1)
        if not name then return nil, err end
        -- false means "it was already like that", not "that did not work" — the
        -- caller has already been told the name is good by getting this far.
        return __setButtonState(name, state and true or false)
    end
end

-- ── Button style sheet and toolbar visibility ──────────────────────────────
-- Same split as the button state above: the type is a raise, the miss is a
-- reported value, and the wording is the contract.
do
    local _rawSetButtonStyleSheet = setButtonStyleSheet
    function setButtonStyleSheet(name, css)
        name = __mudlet_check_string(name, "setButtonStyleSheet", 1, "button name")
        css = __mudlet_check_string(css, "setButtonStyleSheet", 2, "style sheet")
        if _rawSetButtonStyleSheet(name, css) then return true end
        return nil, "no button named '" .. name .. "' found"
    end

    -- Both answer `true` when they moved a toolbar and (nil, errMsg) when they
    -- did not: a name that is no toolbar, or one that names a floating toolbar,
    -- which these do not move. (They used to answer nothing at all, so a typo
    -- was silent — see ActionUnit::setToolBarActive.)
    local _rawShowToolBar, _rawHideToolBar = showToolBar, hideToolBar
    function showToolBar(name)
        name = __mudlet_check_string(name, "showToolBar", 1, "toolbar name")
        local err = _rawShowToolBar(name)
        if err ~= nil then return nil, err end
        return true
    end

    function hideToolBar(name)
        name = __mudlet_check_string(name, "hideToolBar", 1, "toolbar name")
        local err = _rawHideToolBar(name)
        if err ~= nil then return nil, err end
        return true
    end
end

-- ── Package/module argument contracts ──────────────────────────────────────
-- Every one of these takes a name or a path, and each used to answer a wrong
-- type the same way it answers a name that simply is not installed — so a script
-- that passed a table by mistake was told "no such module" and went looking for
-- the module. Mudlet raises on the type and reports the miss separately, which
-- is the difference between a typo in your code and a typo in your data.
--
-- Applied here, at the end, so each wraps the function's final definition
-- whatever else in this file has already re-wrapped it.
do
    local function guardName(fn, who, what)
        return function(name, ...)
            name = __mudlet_check_string(name, who, 1, what)
            return fn(name, ...)
        end
    end
    -- name plus an optional field: the field is only checked when given, since
    -- calling with just the name asks for the whole table.
    local function guardNameAndKey(fn, who, what)
        return function(name, key, ...)
            name = __mudlet_check_string(name, who, 1, what)
            if key ~= nil then key = __mudlet_check_string(key, who, 2, "field name") end
            return fn(name, key, ...)
        end
    end
    local function guardNameKeyValue(fn, who, what)
        return function(name, key, value, ...)
            name = __mudlet_check_string(name, who, 1, what)
            key = __mudlet_check_string(key, who, 2, "field name")
            value = __mudlet_check_string(value, who, 3, "value")
            return fn(name, key, value, ...)
        end
    end

    -- Other.lua's URL-aware installPackage() hands anything that is not a
    -- string straight to this one, for the C++ getVerifiedString to name.
    installPackage    = guardName(installPackage,    "installPackage",    "package location path and file name")
    uninstallPackage  = guardName(uninstallPackage,  "uninstallPackage",  "package name")
    installModule     = guardName(installModule,     "installModule",     "module location")
    uninstallModule   = guardName(uninstallModule,   "uninstallModule",   "module name")
    reloadModule      = guardName(reloadModule,      "reloadModule",      "module name")
    enableModuleSync  = guardName(enableModuleSync,  "enableModuleSync",  "module name")
    disableModuleSync = guardName(disableModuleSync, "disableModuleSync", "module name")
    getModuleSync     = guardName(getModuleSync,     "getModuleSync",     "module name")
    getModulePath     = guardName(getModulePath,     "getModulePath",     "module name")
    getModulePriority = guardName(getModulePriority, "getModulePriority", "module name")

    getPackageInfo = guardNameAndKey(getPackageInfo, "getPackageInfo", "package name")
    getModuleInfo  = guardNameAndKey(getModuleInfo,  "getModuleInfo",  "module name")

    setPackageInfo = guardNameKeyValue(setPackageInfo, "setPackageInfo", "package name")
    setModuleInfo  = guardNameKeyValue(setModuleInfo,  "setModuleInfo",  "module name")

    do
        local _raw = setModulePriority
        function setModulePriority(name, priority, ...)
            name = __mudlet_check_string(name, "setModulePriority", 1, "module name")
            priority = __mudlet_check_number(priority, "setModulePriority", 2, "priority")
            return _raw(name, priority, ...)
        end
    end
end

-- ── Filesystem-facing argument contracts ───────────────────────────────────
-- Each of these takes a path and used to shrug a wrong one off as a plain
-- false, which reads as "the file wasn't there" rather than "you passed a
-- table". Mudlet raises on the type and reports the miss separately, so a
-- script can tell the two apart.
do
    local _rawAddFileWatch = addFileWatch
    function addFileWatch(path)
        path = __mudlet_check_string(path, "addFileWatch", 1, "path")
        local added = _rawAddFileWatch(path)
        if added == true then return true end
        -- QFileSystemWatcher::addPath's false for a path it already watches
        if added == 'watched' then return false end
        return nil, "path '" .. tostring(path) .. "' does not exist"
    end

    -- Plain false for a path nobody is watching: unlike addFileWatch there is
    -- nothing to explain, and "it wasn't watched" is the answer, not an error.
    local _rawRemoveFileWatch = removeFileWatch
    function removeFileWatch(path)
        path = __mudlet_check_string(path, "removeFileWatch", 1, "path")
        return _rawRemoveFileWatch(path) and true or false
    end

    local _rawUnzipAsync = unzipAsync
    function unzipAsync(zipPath, destination)
        zipPath = __mudlet_check_string(zipPath, "unzipAsync", 1, "zip file path")
        destination = __mudlet_check_string(destination, "unzipAsync", 2, "extraction path")
        -- true once started; otherwise the raw call hands back the reason the
        -- extract directory could not be made, Mudlet's `nil, message`.
        local started = _rawUnzipAsync(zipPath, destination)
        if started == true then return true end
        return nil, started
    end

    -- loadRawFile is desktop's older name for the same code, which refuses
    -- under whichever name it was called by.
    local _rawLoadReplay = loadReplay
    local function replayLoader(funcName)
        return function(fileName)
            fileName = __mudlet_check_string(fileName, funcName, 1, "replay file name")
            if fileName == "" then
                return nil, "a blank string is not a valid replay file name"
            end
            return _rawLoadReplay(fileName)
        end
    end
    loadReplay = replayLoader("loadReplay")
    loadRawFile = replayLoader("loadRawFile")

    local _rawSetProfileIcon = setProfileIcon
    function setProfileIcon(path)
        path = __mudlet_check_string(path, "setProfileIcon", 1, "icon file path")
        if path == "" then
            return nil, "a blank string is not a valid icon file path"
        end
        return _rawSetProfileIcon(path)
    end
end

-- Mudlet setMergeTables(...) takes any number of GMCP module names, and names
-- each bad one by the position it was passed in.
do
    local _rawSetMergeTables = setMergeTables
    function setMergeTables(...)
        local n = select('#', ...)
        local args = { ... }
        for i = 1, n do
            local v = __mudlet_str(args[i])
            if v == nil then
                error("setMergeTables: bad argument #" .. i .. " type (module name as string expected, got "
                    .. type(args[i]) .. "!)", 2)
            end
            args[i] = v
        end
        return _rawSetMergeTables(unpack(args, 1, n))
    end
end

-- ── Session logging ────────────────────────────────────────────────────────
-- Mudlet startLogging(on) → (ok, message, path, state) / appendLog(text).
-- The state code is what tells a change from a no-op — 1 started, 0 stopped,
-- -1 already on, -2 already off — and the two "already" cases answer nil, so a
-- caller can tell "I turned it on" from "it was already on".
function startLogging(state)
    if type(state) ~= 'boolean' then
        error("startLogging: bad argument #1 type (turn logging on/off as boolean expected, got "
            .. type(state) .. "!)", 2)
    end
    local r = __startLogging(state)
    return (r.ok and true or nil), r.message, r.path, r.state
end

-- Returns nothing at all, as Mudlet does: whether the text reached a log is not
-- something the caller is told, only whether logging was on when it asked.
function appendLog(text)
    text = __mudlet_check_string(text, "appendLog", 1, "text")
    __appendLog(text)
end

-- ── Desktop-facing argument contracts ──────────────────────────────────────
-- These reach a browser tab, a notification, the physical keyboard or the error
-- console, so what they do can't be asserted from a script — but what they
-- refuse can, and Mudlet checks its arguments before it reaches any of them.
-- A silent no-op on a mistyped argument is the failure mode worth closing here:
-- it looks like the desktop simply ignored the call.
do
    local function typeGuard(fn, who, argno, want, describe)
        return function(...)
            local v = select(argno, ...)
            local t = type(v)
            -- Lua coerces both ways: a number is accepted wherever Mudlet uses
            -- luaL_checkstring/lua_isstring, and a numeric string wherever it
            -- uses lua_isnumber.
            local ok = (t == want)
                or (want == 'string' and t == 'number')
                or (want == 'number' and t == 'string' and tonumber(v) ~= nil)
            if not ok then
                error(who .. ": bad argument #" .. argno .. " type (" .. describe
                    .. " expected, got " .. (select('#', ...) < argno and 'no value' or t) .. "!)", 2)
            end
            return fn(...)
        end
    end

    openWebPage = typeGuard(openWebPage, "openWebPage", 1, 'string', 'url as string')
    showNotification = typeGuard(showNotification, "showNotification", 1, 'string', 'title as string')
    holdingModifiers = typeGuard(holdingModifiers, "holdingModifiers", 1, 'number', 'modifier as number')
    -- Innermost guard checks last, so the later argument is wrapped first and a
    -- call with nothing at all is told about #1 rather than #2.
    showHandlerError = typeGuard(showHandlerError, "showHandlerError", 2, 'string', 'error message as string')
    showHandlerError = typeGuard(showHandlerError, "showHandlerError", 1, 'string', 'event name as string')

    -- showNotification's third argument is optional, so it is only type-checked
    -- when it was actually passed.
    local _rawShowNotification = showNotification
    function showNotification(...)
        local n = select('#', ...)
        local args = { ... }
        if n > 2 then
            local expiry = __mudlet_num(args[3])
            if expiry == nil then
                error("showNotification: bad argument #3 type (expiry time as number expected, got "
                    .. type(args[3]) .. "!)", 2)
            end
            args[3] = expiry
        end
        return _rawShowNotification(unpack(args, 1, n))
    end
end

-- ── Command-line tab-completion blacklist ──────────────────────────────────
-- Mudlet addCmdLineBlacklist([cmdLineName,] word) / removeCmdLineBlacklist(...) /
-- clearCmdLineBlacklist([cmdLineName]). The optional leading name works the way
-- the rest of the command-line family's does; naming one that isn't there is a
-- refusal, not a silent write to the main bar.
--
-- The mandatory word is located at the END of the argument list, which is why
-- the zero-argument call needs its own check: Mudlet used to read it at
-- lua_gettop(L), and with no arguments that index is the first free stack slot,
-- so the type check ran against whatever the previous call had left behind and a
-- leftover string blacklisted itself (upstream #9683, covered by UI_spec).
do
    -- Any command line: a createCommandLine one, or a miniconsole's / user
    -- window's own once enabled — each keeps lists of its own (#342).
    local cmdLineMissing = __mudlet_cmdline_missing

    -- Splits the whole family's [cmdLineName,] word argument list. One argument
    -- is the word for the main command line; two make the first one a name, and
    -- a name that is not a string is the caller's mistake rather than a command
    -- line that happens not to exist — so it raises here instead of being
    -- stringified into a "not found" refusal further down.
    local function blacklistWord(who, n, a, b)
        if n < 1 then
            error(who .. ": bad argument #1 type (suggestion text as string expected, got no value!)", 3)
        end
        local word = (n > 1) and b or a
        local t = type(word)
        if t ~= 'string' and t ~= 'number' then
            error(who .. ": bad argument #" .. n .. " type (suggestion text as string expected, got "
                .. t .. "!)", 3)
        end
        -- Note the ")!" — this message closes its bracket before the bang,
        -- unlike the "!)" every other argument check in this file uses. That is
        -- how Mudlet spells this one, and CommandLine_spec matches it verbatim.
        if n > 1 and type(a) ~= 'string' then
            error(who .. ": bad argument #1 type (command line name as string expected, got "
                .. type(a) .. ")!", 3)
        end
        -- "" is the main command line, as "main" is
        return tostring(word), (n > 1 and not __mudlet_main_name(a)) and a or nil
    end

    function addCmdLineBlacklist(...)
        local n = select('#', ...)
        local a, b = ...
        local word, name = blacklistWord("addCmdLineBlacklist", n, a, b)
        local err = cmdLineMissing(name)
        if err then return nil, err end
        __addCmdLineBlacklist(name, word)
    end

    function removeCmdLineBlacklist(...)
        local n = select('#', ...)
        local a, b = ...
        local word, name = blacklistWord("removeCmdLineBlacklist", n, a, b)
        local err = cmdLineMissing(name)
        if err then return nil, err end
        __removeCmdLineBlacklist(name, word)
    end

    function clearCmdLineBlacklist(cmdLineName)
        local err = cmdLineMissing(cmdLineName)
        if err then return nil, err end
        if cmdLineName ~= nil and __mudlet_main_name(cmdLineName) then cmdLineName = nil end
        __clearCmdLineBlacklist(cmdLineName)
    end

    -- The suggestion pair is the same call shape as the blacklist pair above and
    -- Mudlet holds it to the same contract, but it only ever got the "the word
    -- is the last argument" check (requireTail, further up). So it neither
    -- refused a command line that is not there — it wrote the suggestion to the
    -- main bar instead — nor reported anything at all for one, and it answered a
    -- plain success with the binding's undefined where Mudlet returns nothing.
    -- Re-wrapped here, on the same helpers, so the four functions cannot drift
    -- apart again. requireTail's own check still runs underneath and is simply
    -- redundant: these arguments have already passed a stricter version of it.
    do
        local wrapped = {
            addCmdLineSuggestion    = addCmdLineSuggestion,
            removeCmdLineSuggestion = removeCmdLineSuggestion,
        }
        for who, raw in pairs(wrapped) do
            _G[who] = function(...)
                local n = select('#', ...)
                local a, b = ...
                local word, name = blacklistWord(who, n, a, b)
                local err = cmdLineMissing(name)
                if err then return nil, err end
                -- Deliberately not `return raw(...)`: on success Mudlet reports
                -- nothing, and the binding's undefined would arrive as one nil.
                if name == nil then raw(word) else raw(name, word) end
            end
        end
    end

    -- Mudlet get/setSaveCommandHistory([cmdLineName][, save]) — whether THIS
    -- command line's history is written out. The profile-wide
    -- `commandLineHistorySaveSize` is checked first and short-circuits both:
    -- at zero nothing is saved anywhere, so the per-line switch is neither read
    -- nor writable, and both say so in the same words.
    local GLOBAL_OFF = "disabled by profile global preference"

    local function historyLines()
        local n = getConfig("commandLineHistorySaveSize")
        return type(n) == 'number' and n or 0
    end

    function getSaveCommandHistory(cmdLineName)
        if historyLines() == 0 then return false, GLOBAL_OFF end
        local err = cmdLineMissing(cmdLineName)
        if err then return nil, err end
        local saving = __getSaveCommandHistory(cmdLineName) and true or false
        if not saving then return false, "disabled" end
        return true, "enabled (" .. tostring(historyLines()) .. " lines will be saved)"
    end

    -- Both defaults sit outside the argument handling: setSaveCommandHistory()
    -- and setSaveCommandHistory(name) each turn saving ON, so neither belongs
    -- inside a branch on how many arguments there were.
    function setSaveCommandHistory(...)
        if historyLines() == 0 then return nil, GLOBAL_OFF end
        local n = select('#', ...)
        local a, b = ...
        local name, save = nil, true
        if n > 0 then
            if type(a) == 'string' then
                name = a
                if n > 1 then
                    if type(b) ~= 'boolean' then
                        error("setSaveCommandHistory: bad argument #2 type (save command history as"
                            .. " boolean is optional, got " .. type(b) .. "!)", 2)
                    end
                    save = b
                end
            elseif type(a) == 'boolean' then
                save = a
            else
                error("setSaveCommandHistory: bad argument #1 type (command line name as string or"
                    .. " save history as boolean is optional, got " .. type(a) .. "!)", 2)
            end
        end
        local err = cmdLineMissing(name)
        if err then return nil, err end
        __setSaveCommandHistory(name, save)
        return true
    end
end

-- Mudlet showUnzipProgress() — an internal hook the package installer used to
-- call. Upstream emptied it out and kept the name bound so an old package that
-- still calls it gets told, rather than dying on a nil global.
function showUnzipProgress()
    return nil, "removed command, this function is now inactive and does nothing"
end

-- ── Profile description accessors ──────────────────────────────────────────
-- Mudlet getProfileInformation([profileName]) / setProfileInformation([profileName,]
-- text) / clearProfileInformation([profileName]). Each names a profile, defaulting
-- to this one. The JS side answers nil/false for a name no profile has; the
-- refusal matters as much as the write, because in Mudlet the setter's write path
-- creates whatever folder it is handed and a stray folder there reads as a
-- profile in the connection dialog.
do
    local function checkName(who, name, argno)
        local t = type(name)
        if t ~= 'nil' and __mudlet_str(name) == nil then
            error(who .. ": bad argument #" .. argno .. " type (profile name as string expected, got "
                .. t .. "!)", 3)
        end
        if name == "" then
            return nil, who .. ": profile name cannot be empty"
        end
        return name, nil
    end

    local function missing(name)
        return "profile '" .. tostring(name) .. "' does not exist"
    end

    function getProfileInformation(profileName)
        local name, err = checkName("getProfileInformation", profileName, 1)
        if err then return nil, err end
        local info = __getProfileInformation(name)
        if info == nil then return nil, missing(profileName) end
        return info
    end

    -- One argument is the text for this profile; two name the profile first.
    -- Mudlet checks the text with getVerifiedString either way, so which
    -- argument number the complaint cites depends on the form used.
    function setProfileInformation(...)
        local n = select('#', ...)
        local a, b = ...
        if n < 2 then
            if type(a) ~= 'string' and type(a) ~= 'number' then
                error("setProfileInformation: bad argument #1 type (text as string expected, got "
                    .. type(a) .. "!)", 2)
            end
            if __setProfileInformation(tostring(a)) then return true end
            return nil, missing(getProfileName())
        end
        local name, err = checkName("setProfileInformation", a, 1)
        if err then return nil, err end
        if type(b) ~= 'string' and type(b) ~= 'number' then
            error("setProfileInformation: bad argument #2 type (text as string expected, got "
                .. type(b) .. "!)", 2)
        end
        if __setProfileInformation(tostring(b), name) then return true end
        return nil, missing(a)
    end

    function clearProfileInformation(profileName)
        local name, err = checkName("clearProfileInformation", profileName, 1)
        if err then return nil, err end
        if __clearProfileInformation(name) then return true end
        return nil, missing(profileName)
    end
end

-- ── User spell-check dictionary ────────────────────────────────────────────
-- Mudlet keeps two dictionaries: a *system* one (Hunspell plus the downloaded
-- language files) and a per-profile *user* one the player adds words to. There
-- is no Hunspell in a browser tab, so the system half stays unavailable and says
-- so in Mudlet's own words — every caller already has to handle that, since a
-- desktop Mudlet with no language files installed answers the same way.
--
-- The user half is just a word list, so it is real here: stored in the profile
-- at `profile.dic` in Hunspell's own format (a count line, then one word per
-- line, sorted) — the same path and format desktop Mudlet uses, so a linked
-- profile folder round-trips between the two.
do
    local SYSTEM_UNAVAILABLE_CHECK = "no main dictionaries found: Mudlet has not been able to find"
        .. " any dictionary files to use so is unable to check your word"
    local SYSTEM_UNAVAILABLE_SUGGEST = "no main dictionaries found: Mudlet has not been able to find"
        .. " any dictionary files to use so is unable to make suggestions for your word"

    local function dictPath()
        return getMudletHomeDir() .. "/profile.dic"
    end

    -- → sorted array of words, plus a set for membership. A missing file is an
    -- empty dictionary, not an error: Mudlet creates it on first use too.
    local function readDict()
        local words, set = {}, {}
        local f = io.open(dictPath(), "r")
        if not f then return words, set end
        local first = true
        for line in f:lines() do
            -- Hunspell's leading count line is metadata, not a word.
            if first then
                first = false
            else
                local word = line:gsub("%s+$", "")
                if word ~= "" and not set[word] then
                    set[word] = true
                    words[#words + 1] = word
                end
            end
        end
        f:close()
        table.sort(words)
        return words, set
    end

    local function writeDict(words)
        local f = io.open(dictPath(), "w")
        if not f then return false end
        f:write(tostring(#words))
        if #words > 0 then
            f:write("\n", table.concat(words, "\n"))
        end
        f:close()
        return true
    end

    -- Mudlet raises on a missing/!string word and on a non-boolean dictionary
    -- choice, before it looks at either dictionary.
    local function checkWord(who, word)
        local t = type(word)
        if t ~= 'string' and t ~= 'number' then
            error(who .. ": bad argument #1 type (word as string expected, got " .. t .. "!)", 3)
        end
        return tostring(word)
    end

    local function checkUseUser(who, given, v)
        if given < 2 then return false end
        if type(v) ~= 'boolean' then
            error(who .. ": bad argument #2 type (check profile dictionary as boolean expected, got "
                .. type(v) .. "!)", 3)
        end
        return v
    end

    -- Mudlet (#10809) refuses a word the ".dic" file cannot give back as itself:
    -- a blank word, a line break, a tab or "/" (hunspell reads those as the
    -- start of the morphological description and the affix flags), or leading
    -- whitespace. A trailing space does survive, but is refused for not being a
    -- word.
    local function storableWord(w)
        return w ~= "" and not w:find("^%s") and not w:find("%s$")
            and not w:find("[\n\r\t/]")
    end

    local function unstorableWordMessage(w)
        return 'the word "' .. w .. '" cannot be stored in the user dictionary, it must have some text in it, '
            .. 'fit on a single line, not start or end with whitespace, and contain no tab or "/" character'
    end

    function addWordToDictionary(word)
        local w = checkWord("addWordToDictionary", word)
        if not storableWord(w) then
            return nil, unstorableWordMessage(w)
        end
        local words, set = readDict()
        if set[w] then
            return nil, 'the word "' .. w .. '" already seems to be in the user dictionary'
        end
        words[#words + 1] = w
        table.sort(words)
        writeDict(words)
        return true
    end

    function removeWordFromDictionary(word)
        local w = checkWord("removeWordFromDictionary", word)
        local words, set = readDict()
        if not set[w] then
            -- Removal itself stays permissive, so a word an older build stored
            -- can still be taken out; only the reason it is missing changes.
            if not storableWord(w) then
                return nil, unstorableWordMessage(w)
            end
            return nil, 'the word "' .. w .. '" does not seem to be in the user dictionary'
        end
        local kept = {}
        for _, entry in ipairs(words) do
            if entry ~= w then kept[#kept + 1] = entry end
        end
        writeDict(kept)
        return true
    end

    -- Desktop sorts the list with a case-insensitive QCollator, so "apple"
    -- comes before "Banana"; readDict's byte order puts every capital first.
    function getDictionaryWordList()
        local words = readDict()
        if #words < 2 then return words end
        local out = {}
        for w in (__mudlet_dict_sort(table.concat(words, "\n")) .. "\n"):gmatch("(.-)\n") do
            out[#out + 1] = w
        end
        return out
    end

    -- Hunspell's capitalisation classes (get_captype), which decide which
    -- spellings of a dictionary word it accepts: an all-lowercase word only as
    -- itself; a capitalised one ("Apple") as itself or lowercased; an all-caps
    -- one ("APPLE", "ZORKMID") whenever some dictionary word uppercases to it
    -- (the lowercase and capitalised forms, plus the hidden all-caps homonym it
    -- adds for mixed-case words); and a mixed one ("aPPle") only as itself.
    local function capType(w)
        if w == __mudlet_lower(w) then return "none" end
        local first, rest = w:match("^([%z\1-\127\194-\244][\128-\191]*)(.*)$")
        if first and first ~= __mudlet_lower(first) and rest == __mudlet_lower(rest) then
            return "init"
        end
        if w == __mudlet_upper(w) then return "all" end
        return "mixed"
    end

    local function userDictAccepts(w, set)
        if set[w] then return true end
        local ct = capType(w)
        if ct == "init" then return set[__mudlet_lower(w)] == true end
        if ct == "all" then
            for entry in pairs(set) do
                if __mudlet_upper(entry) == w then return true end
            end
        end
        return false
    end

    -- Varargs, not named parameters: Mudlet only type-checks argument #2 when it
    -- was actually passed (`lua_gettop(L) > 1`), so an explicit nil has to read
    -- as "given" while omitting it reads as "system dictionary".
    function spellCheckWord(...)
        local word, useUserDictionary = ...
        local w = checkWord("spellCheckWord", word)
        local useUser = checkUseUser("spellCheckWord", select('#', ...), useUserDictionary)
        if not useUser then
            return nil, SYSTEM_UNAVAILABLE_CHECK
        end
        local _, set = readDict()
        return userDictAccepts(w, set)
    end

    -- Hunspell ranks its suggestions by how far they are from the word given;
    -- over a word list this small, plain Levenshtein does the same job. Anything
    -- more than two edits away is a different word, not a typo.
    local function distance(a, b)
        local la, lb = #a, #b
        if math.abs(la - lb) > 2 then return 3 end
        local prev, cur = {}, {}
        for j = 0, lb do prev[j] = j end
        for i = 1, la do
            cur[0] = i
            local ai = a:sub(i, i)
            for j = 1, lb do
                local cost = (ai == b:sub(j, j)) and 0 or 1
                local min = prev[j] + 1
                if cur[j - 1] + 1 < min then min = cur[j - 1] + 1 end
                if prev[j - 1] + cost < min then min = prev[j - 1] + cost end
                cur[j] = min
            end
            prev, cur = cur, prev
        end
        return prev[lb]
    end

    function spellSuggestWord(...)
        local word, useUserDictionary = ...
        local w = checkWord("spellSuggestWord", word)
        local useUser = checkUseUser("spellSuggestWord", select('#', ...), useUserDictionary)
        if not useUser then
            return nil, SYSTEM_UNAVAILABLE_SUGGEST
        end
        local words, set = readDict()
        -- A word the dictionary accepts is hunspell's one and only suggestion,
        -- in the case it was asked in: "APPLE" → {"APPLE"} for a stored
        -- "apple", "McGuffin" → {"McGuffin"} (mudlet-web#331).
        if userDictAccepts(w, set) then return { w } end
        local scored = {}
        -- A word that differs only in case is hunspell's first suggestion
        -- ("zorkmid" → "Zorkmid"), so distance 0 counts unless it is the very
        -- word given.
        local lw = __mudlet_lower(w)
        for _, entry in ipairs(words) do
            local d = distance(lw, __mudlet_lower(entry))
            if entry ~= w and d <= 2 then scored[#scored + 1] = { word = entry, d = d } end
        end
        table.sort(scored, function(x, y)
            if x.d ~= y.d then return x.d < y.d end
            return x.word < y.word
        end)
        local out = {}
        for i = 1, math.min(#scored, 10) do out[i] = scored[i].word end
        return out
    end
end

-- Mudlet spawn(readFunction, processName [, arguments...]) — TForkedProcess.cpp's
-- startProcess. A browser tab has no subprocesses, so the start step always
-- fails; the argument checking ahead of it is real and mirrors Mudlet's order
-- exactly, so the failure a script sees is the one it would see for any binary
-- that won't launch. This used to be a silent no-op stub returning false, which
-- told a caller its process had started when nothing had.
function spawn(...)
    local n = select('#', ...)
    local argv = {...}
    -- Every message carries a "spawn: " prefix, and is raised bare (no
    -- position), as TForkedProcess::startProcess pushes its own string.
    if n < 2 then
        error("spawn: need read function and process name as parameters.", 0)
    end
    if type(argv[1]) ~= 'function' then
        error("spawn: need read function as first parameter.", 0)
    end
    -- lua_isstring on every argument from the program name onwards, which is
    -- why a number is accepted here: Lua coerces it, so Mudlet does too.
    for i = 2, n do
        local t = type(argv[i])
        if t ~= 'string' and t ~= 'number' then
            error("spawn: bad argument #" .. i .. " type (" .. (i == 2 and "process name" or "process argument")
                .. " as string expected, got " .. t .. "!)", 0)
        end
    end
    local cwd = (type(getMudletHomeDir) == 'function' and getMudletHomeDir()) or "/"
    error("spawn: Failed to start process '" .. tostring(argv[2]) .. "': the web client cannot start"
        .. " processes. Working directory: '" .. tostring(cwd) .. "'. PATH: ''", 0)
end

-- Mudlet addSupportedTelnetOption(option) reads its argument with
-- getVerifiedInt and returns nothing at all. The binding underneath answers a
-- boolean ("newly registered"), which is Mudlet Web's own and not part of the
-- contract, so it is swallowed here — a script that saw `true` would be reading
-- something desktop Mudlet never tells it.
do
    local _raw = addSupportedTelnetOption
    function addSupportedTelnetOption(option, ...)
        __mudlet_check_int(option, "addSupportedTelnetOption", 1, "option")
        _raw(option, ...)
    end
end

-- ── Map colour accessors ───────────────────────────────────────────────────
-- Mudlet reads every component with getVerifiedInt (so a wrong type raises and
-- one too large for an int over/under-flows), then refuses a value outside
-- 0-255 with warnArgumentValue's (nil, errMsg) pair. The JS binding does the
-- range check and hands back the message; the type and int-range checks live
-- here, ahead of it, in Mudlet's order.
do
    local CHANNELS = { "red", "green", "blue", "alpha" }
    local function components(funcName, count, ...)
        local out = {}
        for i = 1, count do
            out[i] = __mudlet_check_int((select(i, ...)), funcName, i, CHANNELS[i])
        end
        return out
    end

    local _rawSetMapBackgroundColor = setMapBackgroundColor
    function setMapBackgroundColor(r, g, b, a)
        local n = a == nil and 3 or 4
        local c = components("setMapBackgroundColor", n, r, g, b, a)
        local err = _rawSetMapBackgroundColor(c[1], c[2], c[3], c[4])
        if err then return nil, err end
        return true
    end

    function getMapBackgroundColor()
        local t = __getMapBackgroundColor()
        return t[0], t[1], t[2], t[3]
    end

    local _rawSetMapRoomExitsColor = setMapRoomExitsColor
    function setMapRoomExitsColor(r, g, b)
        local c = components("setMapRoomExitsColor", 3, r, g, b)
        local err = _rawSetMapRoomExitsColor(c[1], c[2], c[3])
        if err then return nil, err end
        return true
    end

    function getMapRoomExitsColor()
        local t = __getMapRoomExitsColor()
        return t[0], t[1], t[2]
    end

    -- setDefaultAreaVisible(visible) takes a bool and nothing else: Mudlet reads
    -- it with getVerifiedBool, which raises for a missing or non-boolean value.
    local _rawSetDefaultAreaVisible = setDefaultAreaVisible
    function setDefaultAreaVisible(visible)
        if type(visible) ~= 'boolean' then
            error("setDefaultAreaVisible: bad argument #1 type (default area visibility as boolean"
                .. " expected, got " .. type(visible) .. "!)", 2)
        end
        return _rawSetDefaultAreaVisible(visible)
    end
end

-- ── Console-by-name contracts ──────────────────────────────────────────────
-- The console functions that take an optional leading console name, each
-- finding its console through __mudlet_console_guard / __mudlet_console_missing:
-- none, "" or "main" is the main console, any other name a mini console, user
-- window or buffer, and a name that is nothing — or a label, scroll box, text
-- edit or command line — is refused with exactly (nil, 'window "<name>" not
-- found'). Each answers what desktop's does on success, which for several is
-- nothing at all (not even nil: select('#', ...) tells the two apart). The
-- argument types are checked first, by argContracts.ts, which wraps these once
-- this file has run.
--
-- At the very end of this file, so that each wraps its binding's FINAL
-- definition here.
do
    local guard = __mudlet_console_guard

    -- ── The cursor and the lines under it ──
    moveCursor      = guard(moveCursor, 3)          -- (win, x, y) vs (x, y)
    moveCursorEnd   = guard(moveCursorEnd, nil, 'none')
    getLineNumber   = guard(getLineNumber)
    getLineCount    = guard(getLineCount)
    getColumnNumber = guard(getColumnNumber)
    getColumnCount  = guard(getColumnCount)
    getRowCount     = guard(getRowCount)
    deleteLine      = guard(deleteLine, nil, 'true')

    -- These two have always answered something other than nil for a console
    -- they cannot find: -1 for the line, and — kept by desktop for bug
    -- compatibility — an error string where the line would be.
    do
        local lastLine = guard(getLastLineNumber)
        function getLastLineNumber(...)
            if not __mudlet_is_console((...)) then return -1 end
            return lastLine(...)
        end
        -- getCurrentLine([window] [, enableFullErrorReporting]): a boolean
        -- first argument is the flag, for the main console. With the flag set
        -- a missing console answers the usual (nil, message) pair.
        local currentLine = guard(getCurrentLine)
        function getCurrentLine(name, fullErrors)
            if type(name) == 'boolean' then name, fullErrors = nil, name end
            local err = __mudlet_console_missing(name)
            if err then
                if fullErrors then return nil, err end
                return "ERROR: mini console does not exist", err
            end
            return currentLine(name)
        end
    end

    -- ── Selection and format ──
    deselect          = guard(deselect, nil, 'true')
    selectCurrentLine = guard(selectCurrentLine, nil, 'none')
    selectSection     = guard(selectSection, 3)   -- (win, from, length) vs (from, length)
    selectString      = guard(selectString, 3)    -- (win, text, nth) vs (text, nth)
    getSelection      = guard(getSelection)
    setBold           = guard(setBold, 2, 'true') -- (win, bool) vs (bool)
    setItalics        = guard(setItalics, 2, 'true')
    setOverline       = guard(setOverline, 2, 'true')
    setReverse        = guard(setReverse, 2, 'true')
    setStrikeOut      = guard(setStrikeOut, 2, 'true')
    setUnderline      = guard(setUnderline, 2, 'true')
    resetFormat       = guard(resetFormat, nil, 'true')

    -- getTextFormat words its refusal differently from the rest.
    do
        local raw = getTextFormat
        function getTextFormat(...)
            local name = (...)
            if not __mudlet_is_console(name) then
                return nil, "window '" .. tostring(name) .. "' not found"
            end
            if name ~= nil then return raw(__mudlet_console_key(name)) end
            return raw(...)
        end
    end

    -- setFgColor / setBgColor([window,] r, g, b [, alpha]). Each channel is
    -- 0-255, and one out of range is refused before the console is looked for,
    -- naming the channel. Both answer true.
    -- setFgColor names a window when there are more than three arguments,
    -- setBgColor when its first is a string that is not a number — the same
    -- forms argContracts.ts checks the types of.
    local CHANNELS = { "red", "green", "blue", "alpha" }
    local function colourSetter(raw, answer, named)
        local guarded = guard(raw, nil, answer)
        return function(...)
            local n = select('#', ...)
            local hasName = named(n, (...))
            local first = hasName and 2 or 1
            for i = first, math.min(n, first + 3) do
                local given = (select(i, ...))
                local v = tonumber(given)
                if v ~= nil and (v < 0 or v > 255) then
                    return nil, CHANNELS[i - first + 1] .. " value " .. tostring(given)
                        .. " needs to be between 0-255"
                end
            end
            if hasName then return guarded(...) end
            return __mudlet_console_answer(answer, raw(...))
        end
    end
    setFgColor = colourSetter(setFgColor, 'true', function(n) return n > 3 end)
    setBgColor = colourSetter(setBgColor, 'true', function(_, first)
        return type(first) == 'string' and tonumber(first) == nil
    end)

    -- ── The clipboard ──
    copy         = guard(copy, nil, 'none')
    paste        = guard(paste, nil, 'none')
    appendBuffer = guard(appendBuffer, nil, 'none')

    -- ── Scroll bars and scrolling ──
    enableScrollBar            = guard(enableScrollBar, nil, 'none')
    disableScrollBar           = guard(disableScrollBar, nil, 'none')
    enableHorizontalScrollBar  = guard(enableHorizontalScrollBar, nil, 'none')
    disableHorizontalScrollBar = guard(disableHorizontalScrollBar, nil, 'none')
    getScrollBarVisible        = guard(__getScrollBarVisible)
    scrollingActive            = guard(scrollingActive)
    getScroll                  = guard(getScroll)
    -- scrollTo returns nothing on success, as desktop's does — a disabled
    -- console included, where desktop's scroll simply doesn't happen. A lone
    -- argument that lua_isnumber accepts ("40" as much as 40) is a line on
    -- main, not a window name (TLuaInterpreter::scrollTo).
    do
        local guarded = guard(scrollTo, nil, 'none')
        scrollTo = function(...)
            if select('#', ...) == 1 and tonumber((...)) then
                return guarded("main", tonumber((...)))
            end
            return guarded(...)
        end
    end
    -- scrollUp / scrollDown([window,] [lines]) — desktop's are C++
    -- (TLuaInterpreter::scrollConsoleBy) and go through scrollTo for its range
    -- check. A first argument that is a string names the window; a count
    -- lua_isnumber refuses is one line. An unknown window answers
    -- (nil, "window does not exist"); a scroll answers nothing. A console at
    -- its end counts from the end it has now: getScroll still answers the end
    -- as it was before the packet while the triggers on it run.
    local function scrollConsoleBy(up, ...)
        local window, lines = "main", (...)
        if type((...)) == "string" then window, lines = (...), (select(2, ...)) end
        lines = tonumber(lines) or 1
        local scroll = getScroll(window)
        if not scroll then return nil, "window does not exist" end
        local lastLine = getLastLineNumber(window)
        local from = __windowFollowsNewLines(window) and lastLine or scroll
        scrollTo(window, up and math.max(from - lines, 0) or math.min(from + lines, lastLine))
    end
    function scrollUp(...) return scrollConsoleBy(true, ...) end
    function scrollDown(...) return scrollConsoleBy(false, ...) end
    -- The main console always scrolls, and every name for it — "main", an
    -- empty name or none — is refused. So is a buffer, which is never drawn
    -- and so always left scrolling.
    local MAIN_SCROLLS = "scrolling cannot be enabled/disabled for the 'main' window"
    local function scrollingSetter(raw)
        return function(name)
            local err = __mudlet_console_missing(name)
            if err then return nil, err end
            if name == nil or tostring(name) == '' or name == 'main' then return nil, MAIN_SCROLLS end
            name = tostring(name)
            if __windowType(name) == 'buffer' then
                return nil, 'scrolling cannot be enabled/disabled for buffer "' .. name .. '"'
            end
            return raw(name)
        end
    end
    enableScrolling  = scrollingSetter(enableScrolling)
    disableScrolling = scrollingSetter(disableScrolling)

    -- ── Wrapping ──
    getWindowWrap = guard(getWindowWrap)
    -- setWindowWrap([window,] wrapAt). The console is looked for before the
    -- width is checked. A window zero columns wide can show nothing, and used
    -- to hang Mudlet as soon as the next line was displayed in it (upstream
    -- #9622), so it is refused, leaving the width that was there.
    do
        local raw = setWindowWrap
        function setWindowWrap(...)
            local n = select('#', ...)
            local name, width
            if n >= 2 then name, width = ... else width = ... end
            local err = __mudlet_console_missing(name)
            if err then return nil, err end
            local columns = __mudlet_int(width)
            if columns ~= nil and columns < 1 then
                return nil, "wrapAt must be greater than zero, got " .. columns
            end
            raw(__mudlet_console_key(name), columns)
            return true
        end
    end
    -- A negative indent is refused with a reason rather than clamped to 0: the
    -- indent already in force stays, so a caller can tell a refusal from a
    -- reset. The console is resolved first, as TLuaInterpreterUI does.
    local function indentSetter(raw)
        return function(name, indent)
            local err = __mudlet_console_missing(name)
            if err then return nil, err end
            local columns = __mudlet_int(indent)
            if columns ~= nil and columns < 0 then
                return nil, "indent " .. string.format("%d", columns) .. " is not valid, it must be 0 or more"
            end
            raw(__mudlet_console_key(name), columns)
            return true
        end
    end
    setWindowWrapIndent        = indentSetter(setWindowWrapIndent)
    setWindowWrapHangingIndent = indentSetter(setWindowWrapHangingIndent)

    -- ── Clearing ──
    -- clearWindow / clearUserWindow answer nothing at all when they clear:
    -- desktop leaves them silent so a `lua clearWindow()` typed at the command
    -- line doesn't print a result onto the console it just cleared. A name that
    -- finds no console clears nothing and is refused, another kind of window
    -- by its kind.
    local function clearer(raw)
        return function(...)
            local name = (...)
            local err = __mudlet_console_refusal(name)
            if err then return nil, err end
            -- the functions of the links cleared away go with their text
            local held = __consoleLinkCommands(__mudlet_console_key(name))
            if name ~= nil then raw(__mudlet_console_key(name)) else raw(...) end
            __mudlet_release_links(held)
        end
    end
    clearWindow     = clearer(clearWindow)
    clearUserWindow = clearer(clearUserWindow)
end
