-- L4 sweepExpired.
-- KEYS: index
-- ARGV: 1 now, 2 graceMs, 3 defaultTimeoutMs, 4 maxScan, 5 keyPrefix
--
-- The action and result keys are derived from the member ids rather than
-- passed in KEYS, because the member list is what the script is scanning. On a
-- single Redis that is fine; under Redis Cluster this script needs hash tags.
-- Only PEXPIREAT is used, never PEXPIRE, so marking an action expired cannot
-- extend how long it is stored.
local idxKey = KEYS[1]
local now = tonumber(ARGV[1])
local graceMs, defaultTimeoutMs = tonumber(ARGV[2]), tonumber(ARGV[3])
local maxScan, prefix = tonumber(ARGV[4]), ARGV[5]

local members = redis.call('ZRANGE', idxKey, 0, maxScan - 1)
local expired = {}

for _, id in ipairs(members) do
  local actKey = prefix .. 'act:' .. id
  if redis.call('EXISTS', actKey) == 0 then
    redis.call('ZREM', idxKey, id)
  else
    local cutoff = 0
    local expiresAt = hnum(actKey, 'expiresAt', 0)
    local createdAt = hnum(actKey, 'createdAt', 0)
    if expiresAt > 0 then
      cutoff = expiresAt
    elseif createdAt > 0 then
      local t = hnum(actKey, 'timeoutMs', defaultTimeoutMs)
      if t <= 0 then t = defaultTimeoutMs end
      cutoff = createdAt + t + graceMs
    end
    -- An action with no createdAt has a cutoff of 0, which means it is already
    -- expired. Replaying it for its full storage life would re-execute a stale
    -- navigation hours later.
    if now > cutoff then
      local deadlineAt = hnum(actKey, 'deadlineAt', now)
      redis.call('HSET', actKey, 'state', 'expired')
      redis.call('HINCRBY', actKey, 'ver', 1)
      redis.call('PEXPIREAT', actKey, istr(deadlineAt))

      local resKey = prefix .. 'res:' .. id
      redis.call('HSET', resKey,
        'ver', '1',
        'ok', '0',
        'resultJson', '',
        'errCode', 'expired',
        'errMsg', 'the action passed its cutoff before a result arrived',
        'errHint', '',
        'blobId', '',
        'tabJson', '',
        'finishedAt', istr(now),
        'fingerprint', '',
        'deliveredAt', '0',
        'stoppedFirst', '0',
        'deadlineAt', istr(deadlineAt))
      redis.call('PEXPIREAT', resKey, istr(deadlineAt))

      redis.call('ZREM', idxKey, id)
      table.insert(expired, id)
    end
  end
end

return {'ok', expired}
