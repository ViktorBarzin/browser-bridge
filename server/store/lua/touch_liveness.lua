-- L7 touchLiveness.
-- KEYS: live, browser, userBrowsers
-- ARGV: 1 streamNonce, 2 liveTtlMs, 3 now, 4 enrolTtlMs, 5 browserId,
--       6 extVersion
--
-- Deliberately not version checked. This is the heartbeat, it must always
-- land, and a settings merge racing it simply retries. It is also one of the
-- two places a relative expiry is correct: an enrolment that is used stays
-- alive, an enrolment that is not expires after 30 days.
local liveKey, brKey, userBrKey = KEYS[1], KEYS[2], KEYS[3]
local nonce, liveTtlMs, now = ARGV[1], ARGV[2], ARGV[3]
local enrolTtlMs, browserId, extVersion = ARGV[4], ARGV[5], ARGV[6]

if redis.call('EXISTS', brKey) == 0 then return {'missing', 'browser'} end
if revoked(brKey) then return {'revoked'} end

redis.call('SET', liveKey, nonce, 'PX', liveTtlMs)

redis.call('HSET', brKey, 'lastSeenAt', now)
if extVersion ~= '' then redis.call('HSET', brKey, 'extVersion', extVersion) end
local newVer = redis.call('HINCRBY', brKey, 'ver', 1)
redis.call('PEXPIRE', brKey, enrolTtlMs)

redis.call('ZADD', userBrKey, now, browserId)
redis.call('PEXPIRE', userBrKey, enrolTtlMs)

return {'ok', istr(newVer), istr(tonumber(now) + tonumber(enrolTtlMs))}
