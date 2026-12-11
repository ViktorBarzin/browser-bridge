-- L8 pullStop, and the queue-clearing half on its own.
-- KEYS: browser, index
-- ARGV: 1 now, 2 keyPrefix, 3 bumpEpoch ('1' or '0'), 4 errCode, 5 errMsg,
--       6 errHint
--
-- With bumpEpoch the browser counts as stopped until it reconnects, which is
-- the kill switch. Without it the index is emptied and nothing else changes,
-- which is what revocation needs: the browser is not stopped, it is gone, and
-- an agent waiting on one of these actions should be told now rather than
-- wait out the expiry sweep.
--
-- The epoch bumps whether or not the browser is live, so a stop issued while a
-- laptop is shut does not evaporate when the laptop wakes.
local brKey, idxKey = KEYS[1], KEYS[2]
local now, prefix = tonumber(ARGV[1]), ARGV[2]
local bumpEpoch = ARGV[3] == '1'
local errCode, errMsg, errHint = ARGV[4], ARGV[5], ARGV[6]

if redis.call('EXISTS', brKey) == 0 then return {'missing', 'browser'} end

local epoch = hnum(brKey, 'stopEpoch', 0)
if bumpEpoch then
  epoch = redis.call('HINCRBY', brKey, 'stopEpoch', 1)
  redis.call('HINCRBY', brKey, 'ver', 1)
end

local members = redis.call('ZRANGE', idxKey, 0, -1)
local cancelled = 0
for _, id in ipairs(members) do
  local actKey = prefix .. 'act:' .. id
  if redis.call('EXISTS', actKey) == 1 then
    local deadlineAt = hnum(actKey, 'deadlineAt', now)
    redis.call('HSET', actKey, 'state', 'stopped')
    redis.call('HINCRBY', actKey, 'ver', 1)
    redis.call('PEXPIREAT', actKey, istr(deadlineAt))

    local resKey = prefix .. 'res:' .. id
    if redis.call('EXISTS', resKey) == 0 then
      redis.call('HSET', resKey,
        'ver', '1',
        'ok', '0',
        'resultJson', '',
        'errCode', errCode,
        'errMsg', errMsg,
        'errHint', errHint,
        'blobId', '',
        'tabJson', '',
        'finishedAt', istr(now),
        'fingerprint', '',
        'deliveredAt', '0',
        'stoppedFirst', '1',
        'deadlineAt', istr(deadlineAt))
      redis.call('PEXPIREAT', resKey, istr(deadlineAt))
    end
    cancelled = cancelled + 1
  end
  redis.call('ZREM', idxKey, id)
end

return {'ok', istr(epoch), istr(cancelled)}
