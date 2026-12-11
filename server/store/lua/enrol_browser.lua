-- Creates an enrolment for an already authenticated owner. The Authentik path
-- calls this directly; the pair-code path reaches the same writes through
-- redeem_pair_code.lua.
-- KEYS: browser, userBrowsers, userDefault
-- ARGV: 1 owner, 2 keyHash, 3 label, 4 settingsJson, 5 now, 6 enrolTtlMs,
--       7 browserId
local brKey, userBrKey, defKey = KEYS[1], KEYS[2], KEYS[3]
local owner, keyHash, label, settings = ARGV[1], ARGV[2], ARGV[3], ARGV[4]
local now, enrolTtlMs, browserId = ARGV[5], ARGV[6], ARGV[7]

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

-- The browser that just enrolled becomes the default, always. The rule is
-- last one wins: you enrol the Chrome you are sitting at, and that is the
-- one an agent should drive.
--
-- This used to set the default only when none existed, which made
-- reinstalling the extension a trap. Removing and re-adding it clears
-- chrome.storage, so the extension enrols afresh under a new id, while the
-- default still pointed at the old dead record. The CLI then reported
-- "not connected, open Chrome on that machine" at a browser that was open,
-- live and two rows down the list. Hit on 2026-09-21.
redis.call('SET', defKey, browserId, 'PX', enrolTtlMs)
local isDefault = '1'

return {'ok', isDefault}
