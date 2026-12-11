-- markResumed.
-- KEYS: browser
-- ARGV: none
--
-- Records that the extension connected and has therefore seen every stop up
-- to the current epoch. The read and the write are in one script so a stop
-- landing between them cannot be swallowed.
--
-- No expiry call at all: the enrolment's 30 day TTL is touch_liveness's to
-- refresh, and a stream open already does that.
local brKey = KEYS[1]

if redis.call('EXISTS', brKey) == 0 then return {'missing', 'browser'} end

local epoch = hnum(brKey, 'stopEpoch', 0)
redis.call('HSET', brKey, 'resumedEpoch', istr(epoch))
return {'ok', istr(epoch)}
