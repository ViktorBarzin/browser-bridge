-- KEYS: browser, userDefault
-- ARGV: 1 browserId, 2 owner, 3 enrolTtlMs
local brKey, defKey = KEYS[1], KEYS[2]
local browserId, owner, enrolTtlMs = ARGV[1], ARGV[2], ARGV[3]

if redis.call('EXISTS', brKey) == 0 then return {'missing', 'browser'} end
if revoked(brKey) then return {'revoked'} end
if redis.call('HGET', brKey, 'owner') ~= owner then return {'notowner'} end

redis.call('SET', defKey, browserId, 'PX', enrolTtlMs)
return {'ok'}
