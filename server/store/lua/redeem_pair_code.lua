-- L9 redeemPairCode. Identity flows from the authenticated side: the browser
-- never says who it belongs to, it inherits the owner of the CLI token that
-- minted the code.
-- KEYS: pair, browser, userBrowsers, userDefault
-- ARGV: 1 now, 2 keyHash, 3 label, 4 enrolTtlMs, 5 newBrowserId,
--       6 settingsJson
local pairKey, brKey, userBrKey, defKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local now, keyHash, label = ARGV[1], ARGV[2], ARGV[3]
local enrolTtlMs, browserId, settings = ARGV[4], ARGV[5], ARGV[6]

if redis.call('EXISTS', pairKey) == 0 then return {'missing', 'pair'} end
local owner = redis.call('HGET', pairKey, 'owner')
if owner == false or owner == '' then return {'missing', 'pair'} end

if label == '' then
  local stored = redis.call('HGET', pairKey, 'label')
  if stored ~= false then label = stored end
end

if redis.call('EXISTS', brKey) == 1 then return {'duplicate', browserId} end

redis.call('HSET', brKey,
  'ver', '1',
  'owner', owner,
  'keyHash', keyHash,
  'label', label,
  'settingsJson', settings,
  'extVersion', '',
  'enrolledAt', now,
  'lastSeenAt', now,
  'stopEpoch', '0',
  'revokedAt', '0')
redis.call('PEXPIRE', brKey, enrolTtlMs)

redis.call('ZADD', userBrKey, now, browserId)
redis.call('PEXPIRE', userBrKey, enrolTtlMs)

local isDefault = '0'
if redis.call('EXISTS', defKey) == 0 then
  redis.call('SET', defKey, browserId, 'PX', enrolTtlMs)
  isDefault = '1'
end

redis.call('DEL', pairKey)
return {'ok', owner, isDefault}
