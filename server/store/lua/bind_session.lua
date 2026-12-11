-- L6 bindSession. Creates a session when expectedVer is 0, rebinds one
-- otherwise.
-- KEYS: session, browser, userSessions
-- ARGV: 1 expectedVer, 2 browserId, 3 owner, 4 createdAt, 5 deadlineAt,
--       6 sessionId, 7 osUser, 8 groupColor, 9 now
local sessKey, brKey, userSessKey = KEYS[1], KEYS[2], KEYS[3]
local expectedVer = tonumber(ARGV[1])
local browserId, owner = ARGV[2], ARGV[3]
local createdAt, deadlineAt = ARGV[4], tonumber(ARGV[5])
local sessionId, osUser, groupColor, now = ARGV[6], ARGV[7], ARGV[8], tonumber(ARGV[9])

if redis.call('EXISTS', brKey) == 0 then return {'missing', 'browser'} end
if revoked(brKey) then return {'revoked'} end
if redis.call('HGET', brKey, 'owner') ~= owner then return {'notowner'} end

local exists = redis.call('EXISTS', sessKey)
local newVer
if expectedVer == 0 then
  if exists == 1 then return {'conflict', istr(hnum(sessKey, 'ver', 0))} end
  redis.call('HSET', sessKey,
    'ver', '1',
    'owner', owner,
    'browserId', browserId,
    'osUser', osUser,
    'currentTab', '',
    'groupColor', groupColor,
    'createdAt', createdAt,
    'deadlineAt', ARGV[5])
  newVer = 1
else
  if exists == 0 then return {'missing', 'session'} end
  local cur = hnum(sessKey, 'ver', 0)
  if cur ~= expectedVer then return {'conflict', istr(cur)} end
  redis.call('HSET', sessKey, 'browserId', browserId)
  newVer = redis.call('HINCRBY', sessKey, 'ver', 1)
end
redis.call('PEXPIREAT', sessKey, istr(deadlineAt))

redis.call('ZADD', userSessKey, createdAt, sessionId)
expire_at_least(userSessKey, now, deadlineAt)

return {'ok', istr(newVer)}
