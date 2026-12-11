-- L3 completeAction.
-- KEYS: action, result, index
-- ARGV: 1 expectedVer, 2 ok, 3 resultJson, 4 errCode, 5 errMsg, 6 errHint,
--       7 blobId, 8 tabJson, 9 finishedAt, 10 fingerprint, 11 actionId
--
-- The fingerprint tells an idempotent retry from a genuinely different second
-- result. It is never a compare-and-set value and no write is conditional on
-- it.
local actKey, resKey, idxKey = KEYS[1], KEYS[2], KEYS[3]
local expectedVer = tonumber(ARGV[1])
local fingerprint, actionId = ARGV[10], ARGV[11]

if redis.call('EXISTS', actKey) == 0 then return {'missing', 'action'} end

local state = redis.call('HGET', actKey, 'state')
local deadlineAt = hnum(actKey, 'deadlineAt', 0)

local function writeResult(extra)
  redis.call('HSET', resKey,
    'ver', '1',
    'ok', ARGV[2],
    'resultJson', ARGV[3],
    'errCode', ARGV[4],
    'errMsg', ARGV[5],
    'errHint', ARGV[6],
    'blobId', ARGV[7],
    'tabJson', ARGV[8],
    'finishedAt', ARGV[9],
    'fingerprint', fingerprint,
    'deliveredAt', '0',
    'stoppedFirst', extra,
    'deadlineAt', istr(deadlineAt))
  redis.call('PEXPIREAT', resKey, istr(deadlineAt))
end

if state == 'expired' then return {'expired'} end

if state == 'stopped' then
  -- The kill switch got there first. Record what actually ran, so the human
  -- can see it, and leave the state owned by the stop.
  local storedFp = redis.call('HGET', resKey, 'fingerprint')
  if storedFp ~= false and storedFp == fingerprint then return {'duplicate'} end
  writeResult('1')
  redis.call('ZREM', idxKey, actionId)
  return {'stopped', istr(hnum(actKey, 'ver', 0))}
end

if state == 'done' or state == 'cancelled' then
  local storedFp = redis.call('HGET', resKey, 'fingerprint')
  if storedFp ~= false and storedFp == fingerprint then return {'duplicate'} end
  return {'complete', istr(hnum(actKey, 'ver', 0))}
end

local cur = hnum(actKey, 'ver', 0)
if cur ~= expectedVer then return {'conflict', istr(cur)} end

writeResult('0')
redis.call('HSET', actKey, 'state', 'done')
local newVer = redis.call('HINCRBY', actKey, 'ver', 1)
redis.call('PEXPIREAT', actKey, istr(deadlineAt))
redis.call('ZREM', idxKey, actionId)
return {'ok', istr(newVer)}
