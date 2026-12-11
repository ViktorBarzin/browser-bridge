-- Fixed window counter. The first hit of a window sets the expiry, so the
-- window starts when traffic starts rather than on a wall clock boundary.
-- KEYS: rate
-- ARGV: 1 limit, 2 windowMs
local key = KEYS[1]
local limit, windowMs = tonumber(ARGV[1]), tonumber(ARGV[2])

local n = redis.call('INCR', key)
if n == 1 then redis.call('PEXPIRE', key, ARGV[2]) end
local pttl = redis.call('PTTL', key)
if pttl < 0 then
  redis.call('PEXPIRE', key, ARGV[2])
  pttl = windowMs
end
if n > limit then return {'limited', istr(pttl), istr(n)} end
return {'ok', istr(pttl), istr(n)}
