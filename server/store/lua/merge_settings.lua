-- L5 mergeSettings.
-- KEYS: browser
-- ARGV: 1 expectedVer, 2 patchJson, 3 label, 4 setLabel
--
-- Field by field, so two open settings tabs cannot revert each other's
-- unrelated fields. The re-encoded JSON is written and never compared.
local brKey = KEYS[1]
local expectedVer = tonumber(ARGV[1])

if redis.call('EXISTS', brKey) == 0 then return {'missing', 'browser'} end
local cur = hnum(brKey, 'ver', 0)
if cur ~= expectedVer then return {'conflict', istr(cur)} end

local storedRaw = redis.call('HGET', brKey, 'settingsJson')
local stored = {}
if storedRaw ~= false and storedRaw ~= '' then
  local ok, decoded = pcall(cjson.decode, storedRaw)
  if ok and type(decoded) == 'table' then stored = decoded end
end

local patch = {}
if ARGV[2] ~= '' then
  local ok, decoded = pcall(cjson.decode, ARGV[2])
  if not ok or type(decoded) ~= 'table' then return {'badpatch'} end
  patch = decoded
end

for k, v in pairs(patch) do stored[k] = v end

local merged = '{}'
if next(stored) ~= nil then merged = cjson.encode(stored) end

redis.call('HSET', brKey, 'settingsJson', merged)
if ARGV[4] == '1' then redis.call('HSET', brKey, 'label', ARGV[3]) end

-- settingsVer counts settings changes alone. The record's own ver moves on
-- every liveness heartbeat too, and the SSE settings frame needs a number
-- that climbs only when the settings a browser is running on actually
-- change. Missing reads as 1, so a record written before this field existed
-- lands on 2 here and the extension sees a genuine increase.
local settingsVer = hnum(brKey, 'settingsVer', 1) + 1
redis.call('HSET', brKey, 'settingsVer', istr(settingsVer))

local newVer = redis.call('HINCRBY', brKey, 'ver', 1)
return {'ok', istr(newVer), merged}
