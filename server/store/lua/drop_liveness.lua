-- dropLiveness. Clears the liveness key only while it still holds this
-- stream's nonce.
--
-- KEYS: 1 liveness
-- ARGV: 1 nonce
--
-- The read and the delete have to be one script. In two round trips a
-- worker that was idle-killed and reconnected within a second, which is the
-- routine case the six MV3 survival mechanisms exist for, had its old
-- stream read its own nonce, decide to delete, and land the DEL after the
-- NEW stream had already written its own. Live() is the only thing that
-- says whether a browser is connected, so every action for the next 30
-- seconds was refused no_browser_live for a Chrome that was open and
-- streaming.
local liveKey = KEYS[1]
local nonce = ARGV[1]

local held = redis.call('GET', liveKey)
if held == false then return {'gone'} end
if held ~= nonce then return {'superseded'} end
redis.call('DEL', liveKey)
return {'ok'}
