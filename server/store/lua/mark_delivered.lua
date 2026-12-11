-- markDelivered.
-- KEYS: result
-- ARGV: 1 now
--
-- The first read of a finished action stamps it, which is what lets the
-- server drop it from the active index promptly. The field is written by
-- complete_action as '0', so this cannot be an HSETNX. No expiry call: HSET
-- on an existing key keeps its TTL, and creating the key here would leave a
-- record with no deadline at all.
local resKey = KEYS[1]

if redis.call('EXISTS', resKey) == 0 then return {'missing', 'result'} end

local cur = hnum(resKey, 'deliveredAt', 0)
if cur > 0 then return {'ok', istr(cur)} end

redis.call('HSET', resKey, 'deliveredAt', ARGV[1])
return {'ok', ARGV[1]}
