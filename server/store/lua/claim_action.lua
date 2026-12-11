-- L2 claimAction.
-- KEYS: action
-- ARGV: 1 expectedVer, 2 startedAt, 3 sentAt
local actKey = KEYS[1]
local expectedVer = tonumber(ARGV[1])

if redis.call('EXISTS', actKey) == 0 then return {'missing', 'action'} end
local cur = hnum(actKey, 'ver', 0)
if cur ~= expectedVer then return {'conflict', istr(cur)} end

redis.call('HSET', actKey, 'state', 'running', 'startedAt', ARGV[2], 'sentAt', ARGV[3])
local newVer = redis.call('HINCRBY', actKey, 'ver', 1)
redis.call('PEXPIREAT', actKey, istr(hnum(actKey, 'deadlineAt', 0)))
return {'ok', istr(newVer)}
