-- KEYS: tokenUser
-- ARGV: 1 keyPrefix
local userKey, prefix = KEYS[1], ARGV[1]
local old = redis.call('GET', userKey)
if old == false or old == '' then return {'missing', 'token'} end
redis.call('DEL', prefix .. 'token:' .. old)
redis.call('DEL', userKey)
return {'ok'}
