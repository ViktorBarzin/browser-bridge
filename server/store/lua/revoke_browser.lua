-- Revocation. The key hash is blanked as well as the tombstone written, so a
-- credential presented a millisecond later cannot match anything. The record
-- itself stays so the extension gets 403 revoked rather than 404 no_browser.
-- KEYS: browser, userBrowsers, userDefault, live
-- ARGV: 1 now, 2 browserId, 3 owner
local brKey, userBrKey, defKey, liveKey = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local now, browserId, owner = ARGV[1], ARGV[2], ARGV[3]

if redis.call('EXISTS', brKey) == 0 then return {'missing', 'browser'} end
if redis.call('HGET', brKey, 'owner') ~= owner then return {'notowner'} end

redis.call('HSET', brKey, 'revokedAt', now, 'keyHash', '')
local newVer = redis.call('HINCRBY', brKey, 'ver', 1)

redis.call('ZREM', userBrKey, browserId)
if redis.call('GET', defKey) == browserId then redis.call('DEL', defKey) end
redis.call('DEL', liveKey)

return {'ok', istr(newVer)}
