-- L1 enqueueAction.
-- KEYS: session, action, index, browser
-- ARGV: 1 sessionVer, 2 actionId, 3 type, 4 paramsJson, 5 tab, 6 lane,
--       7 createdAt, 8 timeoutMs, 9 expiresAt, 10 deadlineAt, 11 maxQueue,
--       12 browserId, 13 owner, 14 now, 15 sessionId
local sessKey, actKey, idxKey, brKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local sessionVer = tonumber(ARGV[1])
local actionId, atype, params, tab, lane = ARGV[2], ARGV[3], ARGV[4], ARGV[5], ARGV[6]
local createdAt, timeoutMs = ARGV[7], ARGV[8]
local expiresAt, deadlineAt = tonumber(ARGV[9]), tonumber(ARGV[10])
local maxQueue = tonumber(ARGV[11])
local browserId, owner, now = ARGV[12], ARGV[13], tonumber(ARGV[14])
local sessionId = ARGV[15]

if redis.call('EXISTS', sessKey) == 0 then return {'missing', 'session'} end
local curSessVer = hnum(sessKey, 'ver', 0)
if curSessVer ~= sessionVer then return {'conflict', istr(curSessVer)} end

if redis.call('EXISTS', brKey) == 0 then return {'missing', 'browser'} end
if revoked(brKey) then return {'revoked'} end
if redis.call('HGET', brKey, 'owner') ~= owner then return {'notowner'} end

if redis.call('EXISTS', actKey) == 1 then return {'duplicate', actionId} end

local depth = redis.call('ZCARD', idxKey)
if depth >= maxQueue then return {'full', istr(depth)} end

redis.call('HSET', actKey,
  'ver', '1',
  'sessionId', sessionId,
  'browserId', browserId,
  'owner', owner,
  'type', atype,
  'paramsJson', params,
  'tab', tab,
  'lane', lane,
  'state', 'queued',
  'createdAt', createdAt,
  'timeoutMs', timeoutMs,
  'expiresAt', ARGV[9],
  'deadlineAt', ARGV[10],
  'startedAt', '0',
  'sentAt', '0')
redis.call('PEXPIREAT', actKey, istr(deadlineAt))

redis.call('ZADD', idxKey, createdAt, actionId)
expire_at_least(idxKey, now, deadlineAt)

if tab ~= '' then redis.call('HSET', sessKey, 'currentTab', tab) end
local newSessVer = redis.call('HINCRBY', sessKey, 'ver', 1)

return {'ok', istr(depth + 1), istr(newSessVer)}
