-- Shared preamble, prepended to every script by lua.go.
--
-- Two rules hold everywhere in this directory.
--
-- 1. No script ever compares a serialised JSON string against a previous
--    serialised JSON string. Conditional writes check the integer `ver` field
--    and nothing else. Key order, omitted zero values and float formatting all
--    differ across a round trip, and a compare-and-set on serialised JSON turns
--    every write into a conflict once one of them does.
-- 2. Any number this script computes is turned into a string with `istr`
--    before it goes to redis.call. Passing a Lua number relies on the host's
--    float formatting, which is exact for the 13 digit millisecond timestamps
--    we use but is not a property worth depending on.

local function istr(n)
  return string.format('%d', n)
end

local function num(v, fallback)
  if v == false or v == nil then return fallback end
  local n = tonumber(v)
  if n == nil then return fallback end
  return n
end

local function hnum(key, field, fallback)
  return num(redis.call('HGET', key, field), fallback)
end

local function revoked(brKey)
  return hnum(brKey, 'revokedAt', 0) > 0
end

-- expire_at_least sets an absolute expiry on key, keeping whichever of the
-- current expiry and `at` is later. PTTL is used rather than PEXPIRETIME so the
-- script runs on Redis 6 as well as 7.
local function expire_at_least(key, now, at)
  local pttl = redis.call('PTTL', key)
  if pttl < 0 or (now + pttl) < at then
    redis.call('PEXPIREAT', key, istr(at))
  end
end
