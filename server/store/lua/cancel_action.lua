-- cancelAction. One queued action becomes cancelled, under the version the
-- caller read.
--
-- KEYS: 1 action, 2 index
-- ARGV: 1 actionId, 2 expectedVer, 3 now
--
-- The version check is the whole point. Read-then-write in two round trips
-- lets claim_action turn the action running in between, and the write that
-- followed cancelled an action the extension had already started clicking:
-- the caller was told `cancelled`, the click happened, and the result that
-- came back was refused as already_complete, so nothing recorded what it did.
local actKey, idxKey = KEYS[1], KEYS[2]
local actionId, expected, now = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])

if redis.call('EXISTS', actKey) == 0 then return {'missing'} end

local ver = hnum(actKey, 'ver', 0)
if ver ~= expected then return {'conflict', istr(ver)} end

local state = redis.call('HGET', actKey, 'state')
if state == 'running' then return {'running'} end
if state == 'done' or state == 'cancelled' or state == 'stopped' or state == 'expired' then
  redis.call('ZREM', idxKey, actionId)
  return {'terminal', state}
end

local deadlineAt = hnum(actKey, 'deadlineAt', now)
redis.call('HSET', actKey, 'state', 'cancelled')
redis.call('HINCRBY', actKey, 'ver', 1)
redis.call('PEXPIREAT', actKey, istr(deadlineAt))
redis.call('ZREM', idxKey, actionId)
return {'ok'}
